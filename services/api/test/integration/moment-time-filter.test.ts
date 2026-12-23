import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { authedInject, createUser, type TestUser } from "./helpers.js";

/**
 * Timeline (Horizonte 2, "browse/search/filter"): acotar por tiempo el
 * listado y la búsqueda, combinado con proyecto y cursor. Postgres real.
 */
const databaseUrl = process.env.DATABASE_URL;

type Page = {
  items: Array<{ id: string }>;
  next_before: string | null;
  next_before_id: string | null;
};

describe.skipIf(!databaseUrl)("moment time filter", () => {
  let app: FastifyInstance;
  let db: pg.Client;
  let alice: TestUser;
  let bob: TestUser;
  const stamp = Date.now();
  const CUT = "2026-03-10T12:00:00.000Z";
  let projectId: string;
  let oldId: string;
  let justBeforeId: string;
  let atCutId: string;
  let recentId: string;

  beforeAll(async () => {
    await migrate(databaseUrl!);
    app = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_RATE_LIMIT_PREFIX: `test-time-${stamp}`,
      }),
    });
    await app.ready();
    db = new pg.Client({ connectionString: databaseUrl });
    await db.connect();
    alice = await createUser(app, `time-alice-${stamp}@example.test`);
    bob = await createUser(app, `time-bob-${stamp}@example.test`);
    const created = await alice.inject({
      method: "POST",
      url: "/v1/projects",
      payload: { name: `Time ${stamp}` },
    });
    expect(created.statusCode).toBe(201);
    projectId = created.json().id as string;

    oldId = await capture(alice, "2026-01-01T00:00:00Z", projectId);
    // Un microsegundo antes del corte: queda fuera.
    justBeforeId = await capture(alice, "2026-03-10T11:59:59.999999Z");
    atCutId = await capture(alice, CUT);
    recentId = await capture(alice, "2026-03-15T00:00:00Z", projectId);
    await capture(bob, "2026-03-15T00:00:00Z");
  });

  afterAll(async () => {
    await db?.end();
    await app?.close();
  });

  async function capture(user: TestUser, at: string, project?: string): Promise<string> {
    const res = await user.inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: "https://example.com/pricing", title: "Pricing" },
        extracted_text: "capture about pricing limits",
        ...(project ? { project_id: project } : {}),
      },
    });
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    await db.query("UPDATE context_moments SET captured_at = $2::timestamptz WHERE id = $1", [
      id,
      at,
    ]);
    return id;
  }

  async function list(params: Record<string, string>): Promise<Page> {
    const res = await alice.inject({
      method: "GET",
      url: `/v1/context/moments?${new URLSearchParams(params).toString()}`,
    });
    expect(res.statusCode).toBe(200);
    return res.json() as Page;
  }

  async function search(payload: Record<string, unknown>): Promise<string[]> {
    const res = await alice.inject({ method: "POST", url: "/v1/memory/search", payload });
    expect(res.statusCode).toBe(200);
    return (res.json() as Page).items.map((i) => i.id);
  }

  const ids = (page: Page): string[] => page.items.map((i) => i.id);

  it("sin captured_after el listado no cambia", async () => {
    expect(ids(await list({}))).toEqual([recentId, atCutId, justBeforeId, oldId]);
  });

  it("el límite es inclusivo y no trae capturas de otro usuario", async () => {
    expect(ids(await list({ captured_after: CUT }))).toEqual([recentId, atCutId]);
  });

  it("respeta el offset horario del límite", async () => {
    expect(ids(await list({ captured_after: "2026-03-10T07:00:00-05:00" }))).toEqual([
      recentId,
      atCutId,
    ]);
  });

  it("se combina con proyecto y vínculo", async () => {
    expect(ids(await list({ captured_after: CUT, project_id: projectId }))).toEqual([recentId]);
    expect(ids(await list({ captured_after: CUT, link: "unlinked" }))).toEqual([atCutId]);
  });

  it("al paginar, la última página termina en el límite y no anuncia más", async () => {
    const first = await list({ captured_after: CUT, limit: "1" });
    expect(ids(first)).toEqual([recentId]);
    expect(first.next_before_id).toBe(recentId);
    const second = await list({
      captured_after: CUT,
      limit: "1",
      before: first.next_before!,
      before_id: first.next_before_id!,
    });
    expect(ids(second)).toEqual([atCutId]);
    expect(second.next_before).toBeNull();
    expect(second.next_before_id).toBeNull();
  });

  it("la búsqueda aplica el mismo corte, con texto, con prefijo y sin texto", async () => {
    const expected = [recentId, atCutId].sort();
    expect((await search({ query: "pricing limits", captured_after: CUT })).sort()).toEqual(
      expected,
    );
    // "pric" no casa por palabra completa: pasa por el fallback de prefijo.
    expect((await search({ query: "pric", captured_after: CUT })).sort()).toEqual(expected);
    expect(await search({ captured_after: CUT })).toEqual([recentId, atCutId]);
    expect(
      await search({ query: "pricing limits", captured_after: CUT, project_id: projectId }),
    ).toEqual([recentId]);
  });

  it("rechaza un límite que no es un instante", async () => {
    const listed = await alice.inject({
      method: "GET",
      url: "/v1/context/moments?captured_after=yesterday",
    });
    expect(listed.statusCode).toBe(400);
    const searched = await alice.inject({
      method: "POST",
      url: "/v1/memory/search",
      payload: { captured_after: "2026-03-10" },
    });
    expect(searched.statusCode).toBe(400);
  });

  it("un instante que Postgres no admite es un 400, no un 500", async () => {
    for (const bad of ["0000-01-01T00:00:00Z", "2026-03-10T12:00:00-16:00"]) {
      for (const param of ["captured_after", "before"]) {
        const listed = await alice.inject({
          method: "GET",
          url: `/v1/context/moments?${new URLSearchParams({ [param]: bad }).toString()}`,
        });
        expect(listed.statusCode, `${param}=${bad}`).toBe(400);
      }
      const searched = await alice.inject({
        method: "POST",
        url: "/v1/memory/search",
        payload: { captured_after: bad },
      });
      expect(searched.statusCode, bad).toBe(400);
    }
  });

  it("la rama vectorial de la búsqueda aplica el mismo corte", async () => {
    const vector = new Array<number>(1536).fill(0.01);
    for (const id of [justBeforeId, atCutId]) {
      await db.query(
        `INSERT INTO embeddings (user_id, owner_kind, owner_id, model, embedding)
         VALUES ($1, 'moment', $2, 'test', $3::vector)`,
        [alice.userId, id, `[${vector.join(",")}]`],
      );
    }
    // Proveedor de embeddings simulado: ninguna llamada sale a la red.
    vi.stubGlobal("fetch", async () => Response.json({ data: [{ embedding: vector }] }));
    const vectorApp = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_RATE_LIMIT_PREFIX: `test-time-vector-${stamp}`,
        OPENAI_API_KEY: "test-key-not-real",
      }),
    });
    try {
      // Sin coincidencia de texto: lo que vuelva solo puede ser vectorial.
      const run = async (extra: Record<string, unknown>): Promise<string[]> => {
        const res = await authedInject(vectorApp, alice.token)({
          method: "POST",
          url: "/v1/memory/search",
          payload: { query: "zzqxunmatched", ...extra },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().legs.vector).toBe(true);
        return (res.json() as Page).items.map((i) => i.id);
      };
      expect((await run({})).sort()).toEqual([justBeforeId, atCutId].sort());
      expect(await run({ captured_after: CUT })).toEqual([atCutId]);
    } finally {
      vi.unstubAllGlobals();
      await vectorApp.close();
    }
  });
});
