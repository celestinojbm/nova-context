import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { createUser, type TestUser } from "./helpers.js";

/**
 * Timeline (Horizonte 2, "browse"): recorrer TODO el historial página a
 * página sin perder ni repetir capturas.
 *
 * `captured_at` es timestamptz (microsegundos) con DEFAULT now(), que es la
 * hora de inicio de la TRANSACCIÓN: dos capturas pueden compartir instante
 * exacto, y varias caben en el mismo milisegundo. Un cursor solo por
 * `captured_at` serializado con toISOString (milisegundos) se salta esas
 * filas. Aquí se fuerzan ambos casos en Postgres real.
 */
const databaseUrl = process.env.DATABASE_URL;

type Page = {
  items: Array<{ id: string; project_id: string | null }>;
  next_before: string | null;
  next_before_id: string | null;
};

describe.skipIf(!databaseUrl)("moment list pagination", () => {
  let app: FastifyInstance;
  let alice: TestUser;
  let bob: TestUser;
  let db: pg.Client;
  const stamp = Date.now();
  let projectId: string;
  /** Todas las capturas de alice, en el orden que debe devolver el listado. */
  let expected: string[] = [];
  let bobId: string;

  beforeAll(async () => {
    await migrate(databaseUrl!);
    app = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_RATE_LIMIT_PREFIX: `test-page-${stamp}`,
      }),
    });
    await app.ready();
    db = new pg.Client({ connectionString: databaseUrl });
    await db.connect();
    alice = await createUser(app, `page-alice-${stamp}@example.test`);
    bob = await createUser(app, `page-bob-${stamp}@example.test`);

    const created = await alice.inject({
      method: "POST",
      url: "/v1/projects",
      payload: { name: `Paging ${stamp}` },
    });
    expect(created.statusCode).toBe(201);
    projectId = created.json().id as string;

    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push(await capture(alice, i % 2 === 0 ? projectId : null));
    bobId = await capture(bob, null);

    // 0-2: mismo instante exacto. 3-5: tres microsegundos distintos dentro
    // del MISMO milisegundo. 6: más antigua, sola.
    const at = [
      "2026-03-01T10:00:00.500000Z",
      "2026-03-01T10:00:00.500000Z",
      "2026-03-01T10:00:00.500000Z",
      "2026-03-01T10:00:00.123300Z",
      "2026-03-01T10:00:00.123200Z",
      "2026-03-01T10:00:00.123100Z",
      "2026-03-01T09:00:00.000000Z",
    ];
    for (let i = 0; i < ids.length; i++) {
      await db.query(`UPDATE context_moments SET captured_at = $1 WHERE id = $2`, [at[i], ids[i]]);
    }
    // Misma marca que las de alice: no debe colarse en sus páginas.
    await db.query(`UPDATE context_moments SET captured_at = $1 WHERE id = $2`, [at[0], bobId]);

    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM context_moments WHERE user_id = $1 ORDER BY captured_at DESC, id DESC`,
      [alice.userId],
    );
    expected = rows.map((r) => r.id);
    expect(expected).toHaveLength(7);
  });

  afterAll(async () => {
    await db?.end();
    await app?.close();
  });

  async function capture(user: TestUser, project: string | null): Promise<string> {
    const res = await user.inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: "https://example.com/paging", title: "Paging" },
        extracted_text: "paging capture",
        ...(project ? { project_id: project } : {}),
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  async function walk(limit: number, filter = ""): Promise<{ ids: string[]; pages: number }> {
    const ids: string[] = [];
    let pages = 0;
    let cursor: Page | null = null;
    do {
      const params = new URLSearchParams({ limit: String(limit) });
      if (filter) for (const [k, v] of new URLSearchParams(filter)) params.set(k, v);
      if (cursor) {
        params.set("before", cursor.next_before!);
        params.set("before_id", cursor.next_before_id!);
      }
      const res = await alice.inject({ method: "GET", url: `/v1/context/moments?${params}` });
      expect(res.statusCode).toBe(200);
      cursor = res.json() as Page;
      ids.push(...cursor.items.map((m) => m.id));
      pages += 1;
      expect(pages).toBeLessThan(20); // un cursor que no avanza no cuelga la suite
    } while (cursor.next_before !== null);
    return { ids, pages };
  }

  it("recorre todo sin huecos ni duplicados con empates exactos y microsegundos", async () => {
    for (const limit of [1, 2, 3, 50]) {
      const { ids } = await walk(limit);
      expect(ids).toEqual(expected);
    }
  });

  it("el cursor conserva microsegundos y nombra la última captura de la página", async () => {
    const res = await alice.inject({ method: "GET", url: "/v1/context/moments?limit=4" });
    const page = res.json() as Page;
    expect(page.items).toHaveLength(4);
    expect(page.next_before).toBe("2026-03-01T10:00:00.123300Z");
    expect(page.next_before_id).toBe(page.items[3]!.id);
  });

  it("la última página no trae cursor, aunque llene el límite justo", async () => {
    // Antes, una página llena siempre anunciaba cursor y el siguiente clic
    // en «anteriores» llevaba a una página vacía.
    for (const limit of [7, 8]) {
      const page = (
        await alice.inject({ method: "GET", url: `/v1/context/moments?limit=${limit}` })
      ).json() as Page;
      expect(page.items).toHaveLength(7);
      expect(page.next_before).toBeNull();
      expect(page.next_before_id).toBeNull();
    }
    const six = (await alice.inject({ method: "GET", url: "/v1/context/moments?limit=6" })).json() as Page;
    expect(six.next_before_id).toBe(six.items[5]!.id);
  });

  it("el cursor respeta los filtros de proyecto y vínculo", async () => {
    const linked = expected.filter((_, i) => i % 2 === 0);
    const byProject = await walk(1, `project_id=${projectId}`);
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM context_moments WHERE user_id = $1 AND project_id = $2
       ORDER BY captured_at DESC, id DESC`,
      [alice.userId, projectId],
    );
    expect(byProject.ids).toEqual(rows.map((r) => r.id));
    expect(byProject.ids).toHaveLength(linked.length);

    const unlinked = await walk(2, "link=unlinked");
    expect(unlinked.ids).toHaveLength(expected.length - linked.length);
    expect(new Set([...byProject.ids, ...unlinked.ids])).toEqual(new Set(expected));
  });

  it("nunca devuelve capturas de otro usuario aunque compartan instante", async () => {
    const { ids } = await walk(1);
    expect(ids).not.toContain(bobId);
  });

  it("before sin before_id sigue funcionando (compatibilidad) y before_id solo es 400", async () => {
    const legacy = await alice.inject({
      method: "GET",
      url: "/v1/context/moments?before=2026-03-01T10:00:00.124Z",
    });
    expect(legacy.statusCode).toBe(200);
    expect((legacy.json() as Page).items).toHaveLength(4);

    const orphan = await alice.inject({
      method: "GET",
      url: `/v1/context/moments?before_id=${expected[0]}`,
    });
    expect(orphan.statusCode).toBe(400);

    const badId = await alice.inject({
      method: "GET",
      url: "/v1/context/moments?before=2026-03-01T10:00:00Z&before_id=nope",
    });
    expect(badId.statusCode).toBe(400);
  });
});
