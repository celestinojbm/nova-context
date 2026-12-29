import { onboardingStatusResponseSchema, type OnboardingStatusResponse } from "@nova/schema";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { authedInject, createUser, type AuthedInject, type TestUser } from "./helpers.js";

/**
 * GET /v1/onboarding (ROADMAP Horizonte 2: «Onboarding that gets a stranger to
 * first capture in under 5 minutes»). Recorre el camino real de un usuario
 * nuevo contra Postgres: alta → emparejar la extensión → primera captura, y
 * los desvíos que cambian lo que la web debe enseñar (extensión revocada o
 * caducada, captura borrada).
 */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("onboarding status (first-capture checklist)", () => {
  let app: FastifyInstance;
  let db: pg.Pool;
  let alice: TestUser;
  let bob: TestUser;
  const stamp = Date.now();
  const SECRET = `onboarding secret page text ${stamp}`;

  async function status(inject: AuthedInject): Promise<OnboardingStatusResponse> {
    const res = await inject({ method: "GET", url: "/v1/onboarding" });
    expect(res.statusCode).toBe(200);
    // Lo que sale por la API es exactamente el contrato publicado.
    return onboardingStatusResponseSchema.parse(res.json());
  }

  const done = (s: OnboardingStatusResponse) => s.steps.map((step) => step.done);

  /** El camino real: la web pide un código y la extensión lo canjea. */
  async function pairExtension(user: TestUser): Promise<AuthedInject> {
    const minted = await user.inject({ method: "POST", url: "/v1/auth/pairing-codes" });
    expect(minted.statusCode).toBe(201);
    const claimed = await app.inject({
      method: "POST",
      url: "/v1/auth/pairing/claim",
      payload: { code: (minted.json() as { code: string }).code },
    });
    expect(claimed.statusCode).toBe(201);
    return authedInject(app, (claimed.json() as { token: string }).token);
  }

  async function extensionSessionIds(user: TestUser): Promise<string[]> {
    const res = await user.inject({ method: "GET", url: "/v1/auth/sessions" });
    return (res.json() as { items: Array<{ id: string; kind: string }> }).items
      .filter((s) => s.kind === "extension")
      .map((s) => s.id);
  }

  async function capture(inject: AuthedInject, source_mode = "instant_capture"): Promise<string> {
    const res = await inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode,
        source_meta: { url: "https://example.com/onboarding", title: "Onboarding" },
        extracted_text: SECRET,
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { id: string }).id;
  }

  beforeAll(async () => {
    await migrate(databaseUrl!);
    app = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_RATE_LIMIT_PREFIX: `test-onboarding-${stamp}`,
      }),
    });
    await app.ready();
    db = new pg.Pool({ connectionString: databaseUrl, max: 3 });
    alice = await createUser(app, `onboarding-alice-${stamp}@example.test`);
    bob = await createUser(app, `onboarding-bob-${stamp}@example.test`);
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
      [alice?.userId, bob?.userId].filter(Boolean),
    ]);
    await db?.end();
    await app?.close();
  });

  it("exige sesión", async () => {
    expect((await app.inject({ method: "GET", url: "/v1/onboarding" })).statusCode).toBe(401);
    const garbage = await app.inject({
      method: "GET",
      url: "/v1/onboarding",
      headers: { authorization: "Bearer nova_sess_not-a-real-token" },
    });
    expect(garbage.statusCode).toBe(401);
  });

  it("cuenta recién creada: solo la cuenta está hecha y toca conectar la extensión", async () => {
    const s = await status(alice.inject);
    expect(done(s)).toEqual([true, false, false]);
    expect(s.next_step).toBe("connect_extension");
    expect(s.completed).toBe(false);
    expect(s.target_seconds).toBe(300);

    const { rows } = await db.query<{ created_at: Date }>(
      `SELECT created_at FROM users WHERE id = $1`,
      [alice.userId],
    );
    expect(s.steps[0]!.completed_at).toBe(rows[0]!.created_at.toISOString());
  });

  it("pedir un código sin canjearlo no conecta nada", async () => {
    const minted = await alice.inject({ method: "POST", url: "/v1/auth/pairing-codes" });
    expect(minted.statusCode).toBe(201);
    expect((await status(alice.inject)).next_step).toBe("connect_extension");
  });

  it("al emparejar la extensión, toca la primera captura; la extensión ve lo mismo", async () => {
    const extension = await pairExtension(alice);
    const fromWeb = await status(alice.inject);
    expect(done(fromWeb)).toEqual([true, true, false]);
    expect(fromWeb.next_step).toBe("first_capture");
    expect(fromWeb.completed).toBe(false);
    expect(await status(extension)).toEqual(fromWeb);
  });

  it("el estado es por usuario: lo de Alice no mueve el de Bob", async () => {
    const s = await status(bob.inject);
    expect(done(s)).toEqual([true, false, false]);
    expect(s.next_step).toBe("connect_extension");
  });

  it("una extensión revocada antes de capturar vuelve a pedir el emparejamiento", async () => {
    const [sessionId] = await extensionSessionIds(alice);
    const revoked = await alice.inject({
      method: "DELETE",
      url: `/v1/auth/sessions/${sessionId}`,
    });
    expect(revoked.statusCode).toBe(200);

    const s = await status(alice.inject);
    expect(done(s)).toEqual([true, false, false]);
    expect(s.next_step).toBe("connect_extension");
  });

  it("una sesión de extensión caducada tampoco cuenta", async () => {
    await pairExtension(alice);
    expect((await status(alice.inject)).next_step).toBe("first_capture");

    await db.query(
      `UPDATE sessions SET expires_at = now() - interval '1 minute'
       WHERE user_id = $1 AND kind = 'extension' AND revoked_at IS NULL`,
      [alice.userId],
    );
    expect((await status(alice.inject)).next_step).toBe("connect_extension");
  });

  it("con dos extensiones vivas, la fecha del paso es la de la más antigua", async () => {
    await pairExtension(alice);
    await new Promise((r) => setTimeout(r, 20));
    await pairExtension(alice);
    const { rows } = await db.query<{ first: Date; n: string }>(
      `SELECT min(created_at) AS first, count(*) AS n FROM sessions
       WHERE user_id = $1 AND kind = 'extension'
         AND revoked_at IS NULL AND expires_at > now()`,
      [alice.userId],
    );
    expect(Number(rows[0]!.n)).toBe(2);
    const s = await status(alice.inject);
    expect(s.steps[1]!.completed_at).toBe(rows[0]!.first.toISOString());
  });

  it("la primera captura completa el onboarding", async () => {
    const extension = await pairExtension(alice);
    const momentId = await capture(extension);

    const s = await status(alice.inject);
    expect(done(s)).toEqual([true, true, true]);
    expect(s.next_step).toBeNull();
    expect(s.completed).toBe(true);

    const { rows } = await db.query<{ created_at: Date }>(
      `SELECT created_at FROM context_moments WHERE id = $1`,
      [momentId],
    );
    // La fecha es la de la captura (la auditoría se escribe un instante después).
    expect(s.steps[2]!.completed_at).toBe(rows[0]!.created_at.toISOString());

    // Una segunda captura no mueve la fecha de la primera.
    await capture(extension);
    expect((await status(alice.inject)).steps[2]!.completed_at).toBe(s.steps[2]!.completed_at);
  });

  it("no devuelve contenido capturado ni identificadores", async () => {
    const res = await alice.inject({ method: "GET", url: "/v1/onboarding" });
    expect(res.body).not.toContain(SECRET);
    expect(res.body).not.toContain("example.com");
    expect(res.body).not.toContain(alice.userId);
    expect(res.body).not.toContain(alice.email);
  });

  it("desconectar la extensión después de capturar no reabre el onboarding", async () => {
    for (const id of await extensionSessionIds(alice)) {
      await alice.inject({ method: "DELETE", url: `/v1/auth/sessions/${id}` });
    }
    const s = await status(alice.inject);
    expect(done(s)).toEqual([true, false, true]);
    expect(s.completed).toBe(true);
    expect(s.next_step).toBeNull();
  });

  it("borrar todas las capturas tampoco lo reabre: la auditoría recuerda la primera", async () => {
    const before = await status(alice.inject);
    const list = await alice.inject({ method: "GET", url: "/v1/context/moments?limit=50" });
    const ids = (list.json() as { items: Array<{ id: string }> }).items.map((m) => m.id);
    expect(ids.length).toBe(2);
    for (const id of ids) {
      const res = await alice.inject({ method: "DELETE", url: `/v1/context/moments/${id}` });
      expect(res.statusCode).toBeLessThan(300);
    }
    const { rows } = await db.query(`SELECT 1 FROM context_moments WHERE user_id = $1`, [
      alice.userId,
    ]);
    expect(rows).toHaveLength(0);

    const s = await status(alice.inject);
    expect(s.completed).toBe(true);
    expect(s.next_step).toBeNull();
    // La fecha sale ahora del evento de auditoría, escrito justo después de la
    // captura: mismo instante con un margen de milisegundos.
    const drift =
      new Date(s.steps[2]!.completed_at!).getTime() -
      new Date(before.steps[2]!.completed_at!).getTime();
    expect(drift).toBeGreaterThanOrEqual(0);
    expect(drift).toBeLessThan(5_000);
  });

  it("un momento guardado desde una sesión Live también cuenta como primera captura", async () => {
    const extension = await pairExtension(bob);
    expect((await status(bob.inject)).next_step).toBe("first_capture");
    await capture(extension, "live_context");
    const s = await status(bob.inject);
    expect(s.completed).toBe(true);
    expect(done(s)).toEqual([true, true, true]);
  });

  it("consultar el estado no escribe auditoría ni eventos", async () => {
    const counts = async () => {
      const { rows } = await db.query<{ audit: string; events: string }>(
        `SELECT (SELECT count(*) FROM audit_log WHERE user_id = $1) AS audit,
                (SELECT count(*) FROM product_events WHERE user_id = $1) AS events`,
        [bob.userId],
      );
      return rows[0]!;
    };
    // Deja asentarse los eventos fire-and-forget de la captura anterior.
    await new Promise((r) => setTimeout(r, 200));
    const before = await counts();
    for (let i = 0; i < 3; i++) await status(bob.inject);
    await new Promise((r) => setTimeout(r, 200));
    expect(await counts()).toEqual(before);
  });
});
