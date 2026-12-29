import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { collectOnboardingInputs, computeOnboarding } from "../../src/ops/onboarding.js";
import { runAlphaReport } from "../../src/ops/report.js";
import { createUser, type TestUser } from "./helpers.js";

/**
 * Horizon-2 onboarding deliverable (docs/ROADMAP.md: first capture in under
 * five minutes) against real Postgres. Signup ages and first-capture delays
 * are seeded with SQL; one account goes through the real signup + capture
 * API. Every query is scoped to this suite's users so other suites' rows in
 * the shared database never leak into the counts.
 */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("onboarding: time to first capture (ROADMAP Horizon 2)", () => {
  let app: FastifyInstance;
  let db: pg.Pool;
  let apiUser: TestUser;
  const seeded: Record<string, string> = {};
  /** API-created users outside the counted scope; cleaned up too. */
  const extraUsers: string[] = [];
  const stamp = Date.now();
  const SECRET_TEXT = `onboarding secret page text ${stamp}`;

  /** A user who signed up `ageSeconds` ago. */
  async function seedUser(
    key: string,
    ageSeconds: number,
    opts: { domain?: string; deleted?: boolean } = {},
  ): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO users (email, created_at, deleted_at)
       VALUES ($1, now() - make_interval(secs => $2),
               CASE WHEN $3::boolean THEN now() ELSE NULL END)
       RETURNING id`,
      [`onboarding-${key}-${stamp}@${opts.domain ?? "example.test"}`, ageSeconds, opts.deleted ?? false],
    );
    seeded[key] = rows[0]!.id;
    return rows[0]!.id;
  }

  /** A capture `afterSignupSeconds` after the user's signup. */
  async function seedCapture(userId: string, afterSignupSeconds: number): Promise<void> {
    await db.query(
      `INSERT INTO context_moments (user_id, source_mode, extracted_text, captured_at, created_at)
       SELECT u.id, 'instant_capture', $2,
              u.created_at + make_interval(secs => $3), u.created_at + make_interval(secs => $3)
       FROM users u WHERE u.id = $1`,
      [userId, SECRET_TEXT, afterSignupSeconds],
    );
  }

  const TWO_DAYS = 2 * 24 * 3600;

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

    // The cohort: five signups two days ago.
    await seedCapture(await seedUser("fast1", TWO_DAYS), 60);
    // Only the FIRST capture counts; a later one doesn't move it.
    await seedCapture(seeded.fast1!, 3600);
    await seedCapture(await seedUser("fast2", TWO_DAYS), 120);
    await seedCapture(await seedUser("fast3", TWO_DAYS), 250);
    await seedCapture(await seedUser("late", TWO_DAYS), 900);
    await seedUser("never", TWO_DAYS);

    // Not in the cohort:
    //  - signed up 60 s ago: has not had five minutes yet;
    await seedCapture(await seedUser("young", 60), 10);
    //  - signed up before a 14-day window;
    await seedCapture(await seedUser("old", 20 * 24 * 3600), 30);
    //  - synthetic ops:smoke account (unless asked for);
    await seedCapture(await seedUser("synth", TWO_DAYS, { domain: "alpha.local" }), 5);
    //  - validation-gate account;
    await seedCapture(await seedUser("gate", TWO_DAYS, { domain: "nova-validate.invalid" }), 5);
    //  - an account being deleted.
    await seedCapture(await seedUser("deleted", TWO_DAYS, { deleted: true }), 5);

    // Real write path: signup, then a capture through the API.
    apiUser = await createUser(app, `onboarding-api-${stamp}@example.test`);
    const res = await apiUser.inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: "https://example.com/onboarding", title: "Onboarding" },
        extracted_text: SECRET_TEXT,
      },
    });
    expect(res.statusCode).toBe(201);
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
      [...Object.values(seeded), ...extraUsers, apiUser?.userId].filter(Boolean),
    ]);
    await db?.end();
    await app?.close();
  });

  const scope = (): string[] => Object.values(seeded);

  it("measures signup → first capture over the whole cohort, no-capture as slowest", async () => {
    const inputs = await collectOnboardingInputs(db, { days: 14, userIds: scope() });
    // fast1, fast2, fast3, late, never.
    expect(inputs.eligible_signups).toBe(5);
    expect(inputs.captured_users).toBe(4);
    expect(inputs.captured_within_target).toBe(3);
    // Nearest rank over [60, 120, 250, 900, ∞].
    expect(inputs.first_capture_p50_seconds).toBeCloseTo(250, 0);
    expect(inputs.first_capture_p75_seconds).toBeCloseTo(900, 0);
  });

  it("evaluates to fail at 900 s p75 and carries no captured content", async () => {
    const o = await computeOnboarding(db, { days: 14, userIds: scope() });
    expect(o.metrics.time_to_first_capture_p75_seconds).toMatchObject({
      value: 900,
      target: "< 300",
      status: "fail",
      sample: 5,
    });
    expect(o.detail).toMatchObject({
      never_captured: 1,
      share_within_target: 0.6,
      first_capture_p50_seconds: 250,
    });
    const text = JSON.stringify(o);
    expect(text).not.toContain(SECRET_TEXT);
    for (const id of scope()) expect(text).not.toContain(id);
  });

  it("returns an infinite percentile (→ null, fail) when it lands on a non-capturer", async () => {
    // [250, 900, ∞] → p75 is the never-captured signup.
    const ids = [seeded.fast3!, seeded.late!, seeded.never!];
    const inputs = await collectOnboardingInputs(db, { days: 14, userIds: ids });
    expect(inputs.first_capture_p75_seconds).toBe(Number.POSITIVE_INFINITY);
    const o = await computeOnboarding(db, { days: 14, userIds: ids });
    expect(o.metrics.time_to_first_capture_p75_seconds).toMatchObject({
      value: null,
      status: "insufficient_data", // 3 < minimum sample; the null still surfaces
    });
  });

  it("includes synthetic accounts only when asked", async () => {
    const inputs = await collectOnboardingInputs(db, {
      days: 14,
      userIds: scope(),
      includeSynthetic: true,
    });
    // + synth and gate (5 s each); the deleted account never counts.
    expect(inputs.eligible_signups).toBe(7);
    expect(inputs.captured_within_target).toBe(5);
  });

  it("honors the reference time for eligibility and for the first capture", async () => {
    const res = await collectOnboardingInputs(db, { days: 14, userIds: [apiUser.userId] });
    // Just signed up: not eligible yet.
    expect(res.eligible_signups).toBe(0);
    expect(res.first_capture_p75_seconds).toBeNull();

    // Ten minutes from now, the same signup is eligible and its API capture
    // (same second as signup, give or take) is well under five minutes.
    const later = new Date(Date.now() + 10 * 60 * 1000);
    const inputs = await collectOnboardingInputs(db, {
      days: 14,
      now: later,
      userIds: [apiUser.userId],
    });
    expect(inputs.eligible_signups).toBe(1);
    expect(inputs.captured_users).toBe(1);
    expect(inputs.captured_within_target).toBe(1);
    expect(inputs.first_capture_p75_seconds!).toBeLessThan(30);

    // Seen from 30 s after fast3's signup, its 250 s capture had not
    // happened yet — and the signup was too young to be eligible anyway.
    // From 400 s after signup, it is eligible and captured.
    const { rows } = await db.query<{ created_at: Date }>(
      `SELECT created_at FROM users WHERE id = $1`,
      [seeded.fast3],
    );
    const signup = rows[0]!.created_at.getTime();
    const before = await collectOnboardingInputs(db, {
      days: 14,
      now: new Date(signup + 30_000),
      userIds: [seeded.fast3!],
    });
    expect(before.eligible_signups).toBe(0);
    const after = await collectOnboardingInputs(db, {
      days: 14,
      now: new Date(signup + 400_000),
      userIds: [seeded.fast3!],
    });
    expect(after).toMatchObject({ eligible_signups: 1, captured_users: 1, captured_within_target: 1 });

    // From 310 s after "late"'s signup, it is eligible but its 900 s capture
    // is still in the future → counted as not captured, not as 900 s.
    const late = await db.query<{ created_at: Date }>(
      `SELECT created_at FROM users WHERE id = $1`,
      [seeded.late],
    );
    const lateInputs = await collectOnboardingInputs(db, {
      days: 14,
      now: new Date(late.rows[0]!.created_at.getTime() + 310_000),
      userIds: [seeded.late!],
    });
    expect(lateInputs).toMatchObject({ eligible_signups: 1, captured_users: 0 });
    expect(lateInputs.first_capture_p75_seconds).toBe(Number.POSITIVE_INFINITY);
  });

  it("keeps the first capture's time after the user deletes that moment", async () => {
    // Real write and delete paths: two captures through the API, the first
    // one deleted through the API. Moments are hard-deleted, so measuring
    // only context_moments would move this user's first capture to the
    // second one (900 s → fail) or to "never captured" if both went.
    const deleter = await createUser(app, `onboarding-deleter-${stamp}@example.test`);
    extraUsers.push(deleter.userId);
    const capture = async (): Promise<string> => {
      const res = await deleter.inject({
        method: "POST",
        url: "/v1/context/moments",
        payload: {
          source_mode: "instant_capture",
          source_meta: { url: "https://example.com/deleter", title: "Deleter" },
          extracted_text: SECRET_TEXT,
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { id: string }).id;
    };
    const first = await capture();
    const second = await capture();

    // Backdate: signup two days ago, first capture 60 s later, second 900 s.
    await db.query(
      `UPDATE users SET created_at = now() - make_interval(secs => $2) WHERE id = $1`,
      [deleter.userId, TWO_DAYS],
    );
    for (const [momentId, after] of [[first, 60], [second, 900]] as const) {
      await db.query(
        `UPDATE context_moments m SET created_at = u.created_at + make_interval(secs => $3)
         FROM users u WHERE u.id = $1 AND m.id = $2`,
        [deleter.userId, momentId, after],
      );
      await db.query(
        `UPDATE audit_log a SET created_at = u.created_at + make_interval(secs => $3)
         FROM users u WHERE u.id = $1 AND a.user_id = u.id
           AND a.event_type = 'capture' AND a.subject_id = $2`,
        [deleter.userId, momentId, after],
      );
    }

    const del = await deleter.inject({ method: "DELETE", url: `/v1/context/moments/${first}` });
    expect(del.statusCode).toBeLessThan(300);

    const inputs = await collectOnboardingInputs(db, { days: 14, userIds: [deleter.userId] });
    expect(inputs).toMatchObject({ eligible_signups: 1, captured_users: 1, captured_within_target: 1 });
    expect(inputs.first_capture_p75_seconds).toBeCloseTo(60, 0);

    // Deleting every capture still leaves the user as "captured".
    await deleter.inject({ method: "DELETE", url: `/v1/context/moments/${second}` });
    const all = await collectOnboardingInputs(db, { days: 14, userIds: [deleter.userId] });
    expect(all).toMatchObject({ captured_users: 1, captured_within_target: 1 });
  });

  it("is part of the ops:report output, apart from the alpha bar", async () => {
    const report = await runAlphaReport(db, { days: 14 });
    expect(report.onboarding.window_days).toBe(14);
    expect(Object.keys(report.onboarding.metrics)).toEqual(["time_to_first_capture_p75_seconds"]);
    expect(Object.keys(report.alpha_bar.metrics)).not.toContain("time_to_first_capture_p75_seconds");
    expect(JSON.stringify(report.onboarding)).not.toContain(SECRET_TEXT);
  });
});
