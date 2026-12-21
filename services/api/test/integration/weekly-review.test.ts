import type { WeeklyReviewResponse } from "@nova/schema";
import { weeklyReviewResponseSchema } from "@nova/schema";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { loadWeeklyReview } from "../../src/review/weekly.js";
import { createUser, type TestUser } from "./helpers.js";

/**
 * Revisión semanal (ROADMAP Horizonte 2, "weekly-review surface"): Postgres
 * real, capturas creadas por la API y fechas retrasadas con SQL para colocar
 * cada caso en su ventana. Cuentas nuevas para no mezclar otras suites.
 */
const databaseUrl = process.env.DATABASE_URL;
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!databaseUrl)("weekly review", () => {
  let app: FastifyInstance;
  let pool: pg.Pool;
  let alice: TestUser;
  let bob: TestUser;
  const stamp = Date.now();
  let pricingId: string;
  let inboxId: string;
  const m: Record<string, string> = {};

  beforeAll(async () => {
    await migrate(databaseUrl!);
    pool = new pg.Pool({ connectionString: databaseUrl });
    app = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_RATE_LIMIT_PREFIX: `test-review-${stamp}`,
      }),
    });
    await app.ready();
    alice = await createUser(app, `review-alice-${stamp}@example.test`);
    bob = await createUser(app, `review-bob-${stamp}@example.test`);

    const projects = await alice.inject({ method: "GET", url: "/v1/projects" });
    const inbox = (projects.json().items as Array<{ id: string; name: string }>).find(
      (p) => p.name === "Inbox",
    );
    expect(inbox, "la cuenta nueva tiene Inbox").toBeTruthy();
    inboxId = inbox!.id;
    const created = await alice.inject({
      method: "POST",
      url: "/v1/projects",
      payload: { name: `Pricing ${stamp}` },
    });
    expect(created.statusCode).toBe(201);
    pricingId = created.json().id as string;

    // Esta semana.
    m.linked = await capture(alice, { project: pricingId, title: "Linked pricing page" });
    m.inbox = await capture(alice, { project: inboxId, title: "Inbox page" });
    m.loose = await capture(alice, { title: "", url: "https://docs.loose.test/a" });
    // Semanas anteriores (se retrasan abajo).
    m.oldIntent = await capture(alice, { title: "Old with intent", intent: "compare later" });
    m.oldPlain = await capture(alice, { title: "Old without intent" });
    m.oldLowRank = await capture(alice, { title: "Old retrieved only at rank 40" });
    m.oldRetrieved = await capture(alice, { title: "Old retrieved in top 10" });
    m.tooOld = await capture(alice, { title: "Outside the resurface window" });
    m.bob = await capture(bob, { title: "Bob page" });

    const now = Date.now();
    await backdate(m.oldIntent, new Date(now - 20 * DAY));
    await backdate(m.oldPlain, new Date(now - 10 * DAY));
    await backdate(m.oldLowRank, new Date(now - 12 * DAY));
    await backdate(m.oldRetrieved, new Date(now - 9 * DAY));
    await backdate(m.tooOld, new Date(now - 40 * DAY));

    await pool.query(
      `INSERT INTO moment_retrievals (moment_id, user_id, best_rank) VALUES ($1, $3, 40), ($2, $3, 2)`,
      [m.oldLowRank, m.oldRetrieved, alice.userId],
    );

    // Tareas y acciones.
    await pool.query(
      `INSERT INTO tasks (user_id, project_id, moment_id, title, status, created_at, completed_at) VALUES
         ($1, $2, $3, 'Oldest open task', 'open', now() - interval '15 days', NULL),
         ($1, NULL, NULL, 'Newer open task', 'open', now() - interval '1 day', NULL),
         ($1, NULL, NULL, 'Done this week', 'done', now() - interval '3 days', now() - interval '1 day'),
         ($1, NULL, NULL, 'Done long ago', 'done', now() - interval '30 days', now() - interval '20 days')`,
      [alice.userId, pricingId, m.linked],
    );
    await pool.query(
      `INSERT INTO actions (user_id, moment_id, action_type, risk_tier, status, payload) VALUES
         ($1, $2, 'notion_page', 1, 'proposed', '{}'),
         ($1, $2, 'nova_task', 0, 'done', '{}')`,
      [alice.userId, m.linked],
    );
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  async function capture(
    user: TestUser,
    opts: { project?: string; title: string; url?: string; intent?: string },
  ): Promise<string> {
    const res = await user.inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: opts.url ?? "https://example.com/page", title: opts.title },
        extracted_text: `${opts.title} body text`,
        ...(opts.intent ? { intent_text: opts.intent } : {}),
        ...(opts.project ? { project_id: opts.project } : {}),
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  async function backdate(id: string, at: Date): Promise<void> {
    await pool.query(`UPDATE context_moments SET captured_at = $2, created_at = $2 WHERE id = $1`, [
      id,
      at,
    ]);
  }

  async function review(user: TestUser): Promise<WeeklyReviewResponse> {
    const res = await user.inject({ method: "GET", url: "/v1/review/weekly" });
    expect(res.statusCode).toBe(200);
    const parsed = weeklyReviewResponseSchema.safeParse(res.json());
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    return parsed.data!;
  }

  async function eventually(check: () => Promise<void>, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        return await check();
      } catch (err) {
        if (Date.now() > deadline) throw err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  it("exige sesión", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/review/weekly" });
    expect(res.statusCode).toBe(401);
  });

  it("resume la semana: vinculadas sin contar Inbox, y reparto por proyecto", async () => {
    const r = await review(alice);
    expect(r.window.days).toBe(7);
    expect(r.stats.captures).toBe(3);
    expect(r.stats.linked_captures).toBe(1);
    expect(r.stats.needs_project).toBe(2);
    expect(r.by_project).toEqual([
      { project_id: inboxId, name: "Inbox", is_inbox: true, captures: 1 },
      { project_id: pricingId, name: `Pricing ${stamp}`, is_inbox: false, captures: 1 },
    ]);
  });

  it("needs_project lista las de la semana sin proyecto o en Inbox, las más nuevas primero", async () => {
    const r = await review(alice);
    expect(r.needs_project.map((x) => x.id)).toEqual([m.loose, m.inbox]);
    const loose = r.needs_project[0]!;
    expect(loose.title).toBe("docs.loose.test");
    expect(loose.url).toBe("https://docs.loose.test/a");
    expect(loose.project_id).toBeNull();
    expect(r.needs_project[1]!.project_name).toBe("Inbox");
  });

  it("resurface: olvidadas de las 4 semanas previas, las más recientes primero", async () => {
    const r = await review(alice);
    // oldRetrieved sale en el top 10 de una búsqueda → no está olvidada.
    // oldLowRank solo salió en el puesto 40 → sí (misma regla que el alpha bar).
    // tooOld queda fuera de la ventana; las de esta semana no entran.
    // oldIntent (20 días) va la última aunque tenga intención: el orden no
    // favorece al grupo "con intención" (sesgaría la falsación, THEORY §6).
    expect(r.resurface_available).toBe(true);
    expect(r.resurface.map((x) => x.id)).toEqual([m.oldPlain, m.oldLowRank, m.oldIntent]);
    expect(r.resurface[2]!.intent_text).toBe("compare later");
    expect(r.stats.forgotten_captures).toBe(3);
  });

  it("una búsqueda real que la devuelve la saca de resurface", async () => {
    const res = await alice.inject({
      method: "POST",
      url: "/v1/memory/search",
      payload: { query: "Old without intent" },
    });
    expect(res.statusCode).toBe(200);
    // El registro de recuperación es fire-and-forget: se espera a que aparezca.
    await eventually(async () => {
      const r = await review(alice);
      expect(r.resurface.map((x) => x.id)).not.toContain(m.oldPlain);
    });
  });

  it("tareas abiertas (las más antiguas primero), completadas en la semana y aprobaciones pendientes", async () => {
    const r = await review(alice);
    expect(r.stats.open_tasks).toBe(2);
    expect(r.open_tasks.map((t) => t.title)).toEqual(["Oldest open task", "Newer open task"]);
    expect(r.open_tasks[0]!.project_name).toBe(`Pricing ${stamp}`);
    expect(r.open_tasks[0]!.moment_id).toBe(m.linked);
    expect(r.stats.tasks_completed).toBe(1);
    expect(r.stats.pending_approvals).toBe(1);
  });

  it("aislamiento: cada usuario solo ve lo suyo", async () => {
    const r = await review(bob);
    expect(r.stats.captures).toBe(1);
    expect(r.needs_project.map((x) => x.id)).toEqual([m.bob]);
    expect(r.resurface).toEqual([]);
    expect(r.open_tasks).toEqual([]);
    expect(r.stats.pending_approvals).toBe(0);
    const all = JSON.stringify(r);
    for (const id of Object.values(m).filter((id) => id !== m.bob)) {
      expect(all).not.toContain(id);
    }
  });

  it("la hora de referencia fija las ventanas (borde inclusivo al inicio de la semana)", async () => {
    const now = new Date();
    const r0 = await loadWeeklyReview(pool, alice.userId, now);
    const weekStart = new Date(r0.window.start);
    await backdate(m.loose, weekStart);
    const atEdge = await loadWeeklyReview(pool, alice.userId, now);
    expect(atEdge.needs_project.map((x) => x.id)).toContain(m.loose);
    await backdate(m.loose, new Date(weekStart.getTime() - 1));
    const justOut = await loadWeeklyReview(pool, alice.userId, now);
    expect(justOut.needs_project.map((x) => x.id)).not.toContain(m.loose);
    // Fuera de la semana pasa a ser candidata a resurface (nunca se buscó).
    expect(justOut.resurface.map((x) => x.id)).toContain(m.loose);

    // Mirando desde hace 30 días, las capturas de hoy todavía no existen.
    const past = await loadWeeklyReview(pool, alice.userId, new Date(now.getTime() - 30 * DAY));
    expect(past.needs_project.map((x) => x.id)).not.toContain(m.inbox);
    expect(past.stats.captures).toBe(0);
    expect(past.open_tasks.map((t) => t.title)).toEqual([]);
    await backdate(m.loose, now);
  });

  it("con NOVA_ANALYTICS=off no afirma que haya capturas olvidadas", async () => {
    // Sin analítica no se escribe moment_retrievals: toda captura parecería
    // "nunca encontrada". La ruta debe desactivar resurface, no mentir.
    const offApp = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_ANALYTICS: "off",
        NOVA_RATE_LIMIT_PREFIX: `test-review-off-${stamp}`,
      }),
    });
    try {
      await offApp.ready();
      const res = await offApp.inject({
        method: "GET",
        url: "/v1/review/weekly",
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(res.statusCode).toBe(200);
      const r = weeklyReviewResponseSchema.parse(res.json());
      expect(r.resurface_available).toBe(false);
      expect(r.resurface).toEqual([]);
      expect(r.stats.forgotten_captures).toBe(0);
      // El resto de la revisión no depende de la analítica.
      expect(r.stats.captures).toBe(3);
      expect(r.needs_project.map((x) => x.id)).toEqual([m.loose, m.inbox]);
    } finally {
      await offApp.close();
    }
  });

  it("registra weekly_review_opened solo con recuentos", async () => {
    await review(bob);
    await eventually(async () => {
      const { rows } = await pool.query<{ props: Record<string, unknown> }>(
        `SELECT props FROM product_events WHERE user_id = $1 AND event = 'weekly_review_opened'`,
        [bob.userId],
      );
      expect(rows.length).toBeGreaterThan(0);
      const props = rows[0]!.props;
      expect(Object.keys(props).sort()).toEqual(
        ["captures", "forgotten_captures", "needs_project", "open_tasks"].sort(),
      );
      for (const v of Object.values(props)) expect(typeof v).toBe("number");
    });
  });
});
