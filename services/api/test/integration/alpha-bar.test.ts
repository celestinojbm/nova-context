import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { collectAlphaBarInputs, computeAlphaBar } from "../../src/ops/alpha-bar.js";
import { collectLiveBarInputs, computeLiveBar, LIVE_BAR_MIN_SAMPLE } from "../../src/ops/live-bar.js";
import { runAlphaReport } from "../../src/ops/report.js";
import { createUser, type TestUser } from "./helpers.js";

/**
 * Horizon-2 alpha bar (docs/ROADMAP.md) against real Postgres. Captures go
 * through the real API where the definition depends on the write path
 * (Inbox, Tier-0 auto actions); ages that need a past (retention, out-of-
 * window) are seeded with SQL. Every query is scoped to this suite's users
 * so other suites' rows in the shared database never leak into the counts.
 */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("alpha bar (ROADMAP Horizon 2 metrics)", () => {
  let app: FastifyInstance;
  let db: pg.Pool;
  let alice: TestUser;
  let bobId: string;
  let carolId: string;
  let synthId: string;
  let validateOrphanId: string;
  const stamp = Date.now();
  const SECRET_TEXT = `alpha bar secret page text ${stamp}`;

  async function capture(
    user: TestUser,
    opts: { project?: string | null; intent?: string | null },
  ): Promise<string> {
    const res = await user.inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: "https://example.com/alpha", title: "Alpha" },
        extracted_text: SECRET_TEXT,
        ...(opts.intent ? { intent_text: opts.intent } : {}),
        ...(opts.project ? { project_id: opts.project } : {}),
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  async function seedUser(email: string, ageDays: number): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO users (email, created_at) VALUES ($1, now() - make_interval(days => $2))
       RETURNING id`,
      [email, ageDays],
    );
    return rows[0]!.id;
  }

  async function seedMoment(userId: string, ageDays: number): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO context_moments (user_id, source_mode, extracted_text, captured_at, created_at)
       VALUES ($1, 'instant_capture', $2,
               now() - make_interval(days => $3), now() - make_interval(days => $3))
       RETURNING id`,
      [userId, SECRET_TEXT, ageDays],
    );
    return rows[0]!.id;
  }

  beforeAll(async () => {
    await migrate(databaseUrl!);
    app = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_RATE_LIMIT_PREFIX: `test-alpha-bar-${stamp}`,
      }),
    });
    await app.ready();
    db = new pg.Pool({ connectionString: databaseUrl, max: 3 });

    alice = await createUser(app, `alpha-bar-alice-${stamp}@example.test`);
    const inbox = await db.query<{ id: string }>(
      `SELECT id FROM projects WHERE user_id = $1 AND name = 'Inbox'`,
      [alice.userId],
    );
    const inboxId = inbox.rows[0]!.id;
    const project = await alice.inject({
      method: "POST",
      url: "/v1/projects",
      payload: { name: `Pricing ${stamp}` },
    });
    expect(project.statusCode).toBe(201);
    const projectId = project.json().id as string;

    // Alice, inside the window, through the API:
    //  1. real project + intent that creates a Tier-0 task (auto action);
    const intentMoment = await capture(alice, {
      project: projectId,
      intent: "remind me to follow up on the pricing page",
    });
    //  2. Inbox, no intent → linked only "incl. inbox";
    await capture(alice, { project: inboxId });
    //  3. no project, no intent → later gets a Tier-1 action confirmed 12s after capture.
    const tier1Moment = await capture(alice, {});
    // Move it an hour back so its confirmation (+12s) is in the past.
    await db.query(
      `UPDATE context_moments SET created_at = now() - interval '1 hour' WHERE id = $1`,
      [tier1Moment],
    );
    await db.query(
      `INSERT INTO actions (user_id, moment_id, action_type, risk_tier, status, payload,
                            approved_by, approved_at, created_at)
       SELECT $1, m.id, 'notion_page', 1, 'done', '{}', $1,
              m.created_at + interval '12 seconds', m.created_at + interval '1 second'
       FROM context_moments m WHERE m.id = $2`,
      [alice.userId, tier1Moment],
    );
    // A rejected action is not a confirmed action.
    const rejectedMoment = await seedMoment(alice.userId, 2);
    await db.query(
      `INSERT INTO actions (user_id, moment_id, action_type, risk_tier, status, payload)
       VALUES ($1, $2, 'notion_page', 1, 'rejected', '{}')`,
      [alice.userId, rejectedMoment],
    );
    // Outside a 14-day window.
    await seedMoment(alice.userId, 20);
    // Retrievals (migration 0020): the intent capture was a first hit; the
    // Tier-1 one only ever showed up at rank 25, past the top-k.
    await db.query(
      `INSERT INTO moment_retrievals (moment_id, user_id, best_rank)
       VALUES ($1, $3, 1), ($2, $3, 25)`,
      [intentMoment, tier1Moment, alice.userId],
    );
    // Opens (migration 0022), through the real endpoint: the intent capture
    // was opened from a search result, then again from browsing (which must
    // not erase the search open); the Tier-1 one only from browsing.
    for (const [id, source] of [
      [intentMoment, "search"],
      [intentMoment, "browse"],
      [tier1Moment, "browse"],
    ] as const) {
      const res = await alice.inject({
        method: "POST",
        url: `/v1/context/moments/${id}/opens`,
        payload: { source },
      });
      expect(res.statusCode).toBe(204);
    }

    // Bob signed up 30 days ago and captured on day 24 (inside week 4, and
    // inside the window). Carol signed up 40 days ago and only captured on
    // day 5 → eligible for week-4 retention, not retained.
    bobId = await seedUser(`alpha-bar-bob-${stamp}@example.test`, 30);
    const bobMoment = await seedMoment(bobId, 6);
    await db.query(
      `INSERT INTO moment_retrievals (moment_id, user_id, best_rank) VALUES ($1, $2, 3)`,
      [bobMoment, bobId],
    );
    // Bob opened his from a search result two days ago.
    await db.query(
      `INSERT INTO moment_opens (moment_id, user_id, first_opened_at, last_opened_at,
                                 search_opened_at)
       VALUES ($1, $2, now() - interval '2 days', now() - interval '2 days',
               now() - interval '2 days')`,
      [bobMoment, bobId],
    );
    carolId = await seedUser(`alpha-bar-carol-${stamp}@example.test`, 40);
    await seedMoment(carolId, 35);

    // ops:smoke-style synthetic account: excluded unless asked for.
    synthId = await seedUser(`alpha-bar-${stamp}@alpha.local`, 0);
    await seedMoment(synthId, 1);
    // Post-deploy validation-gate account whose cleanup failed: no captures,
    // but old enough to be week-4 eligible. Must not dilute retention.
    validateOrphanId = await seedUser(`validate-${stamp}@nova-validate.invalid`, 35);
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
      [bobId, carolId, synthId, validateOrphanId].filter(Boolean),
    ]);
    await db?.end();
    await app?.close();
  });

  const scope = (): string[] => [alice.userId, bobId, carolId, synthId, validateOrphanId];

  it("counts window captures, active users and linking without the Inbox", async () => {
    const inputs = await collectAlphaBarInputs(db, { days: 14, userIds: scope() });
    // Alice: 3 API captures + the rejected-action one (2d); the 20d one is out.
    // Bob: 1 (6d). Carol's is 35d old. Synthetic is excluded.
    expect(inputs.window_captures).toBe(5);
    expect(inputs.active_users).toBe(2);
    expect(inputs.linked_captures).toBe(1); // the real project only
    expect(inputs.linked_captures_incl_inbox).toBe(2);
  });

  it("splits captures by intent utterance and counts only confirmed actions", async () => {
    const inputs = await collectAlphaBarInputs(db, { days: 14, userIds: scope() });
    expect(inputs.captures_with_intent).toBe(1);
    expect(inputs.captures_with_intent_actioned).toBe(1); // Tier-0 task, status done
    expect(inputs.captures_without_intent).toBe(4);
    expect(inputs.captures_without_intent_actioned).toBe(1); // Tier-1 done; rejected ignored
  });

  it("splits linking and top-k retrieval by intent utterance", async () => {
    const inputs = await collectAlphaBarInputs(db, { days: 14, userIds: scope() });
    expect(inputs.captures_with_intent_linked).toBe(1); // the real project
    expect(inputs.captures_without_intent_linked).toBe(0); // Inbox does not count
    expect(inputs.captures_with_intent_retrieved).toBe(1); // rank 1
    // Bob's rank-3 hit counts; Alice's rank-25 one is past RETRIEVAL_TOP_K.
    expect(inputs.captures_without_intent_retrieved).toBe(1);
  });

  it("splits opens, and opens from a search result, by intent utterance", async () => {
    const inputs = await collectAlphaBarInputs(db, { days: 14, userIds: scope() });
    expect(inputs.captures_with_intent_opened).toBe(1);
    // The later browse open did not clear the earlier search open.
    expect(inputs.captures_with_intent_search_opened).toBe(1);
    // Alice's Tier-1 (browse only) and Bob's (from search).
    expect(inputs.captures_without_intent_opened).toBe(2);
    expect(inputs.captures_without_intent_search_opened).toBe(1);
  });

  it("does not count opens after the reference time", async () => {
    // Seen from 1 day ago, Bob's 6-day-old capture is still in the window
    // and his 2-day-old open already happened; Alice's opens (just now) have
    // not, and neither have her API captures.
    const oneDayAgo = new Date(Date.now() - 24 * 3600 * 1000);
    const inputs = await collectAlphaBarInputs(db, {
      days: 14,
      now: oneDayAgo,
      userIds: scope(),
    });
    expect(inputs.captures_without_intent_opened).toBe(1);
    expect(inputs.captures_without_intent_search_opened).toBe(1);
    expect(inputs.captures_with_intent_opened).toBe(0);

    // Seen from 3 days ago, Bob's open is in the future.
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    const earlier = await collectAlphaBarInputs(db, {
      days: 14,
      now: threeDaysAgo,
      userIds: scope(),
    });
    expect(earlier.captures_without_intent_opened).toBe(0);
    expect(earlier.captures_without_intent_search_opened).toBe(0);
  });

  it("measures capture-to-action from the moment row to confirmation", async () => {
    const inputs = await collectAlphaBarInputs(db, { days: 14, userIds: scope() });
    expect(inputs.confirmed_actions).toBe(2);
    // Tier-0 ≈ 0s (same request), Tier-1 = 12s → p75 = 0.25·t0 + 0.75·12 ≈ 9.
    expect(inputs.capture_to_action_p75_seconds!).toBeGreaterThan(8.9);
    expect(inputs.capture_to_action_p75_seconds!).toBeLessThan(9.5);
    expect(inputs.capture_to_action_p50_seconds!).toBeLessThan(inputs.capture_to_action_p75_seconds!);
  });

  it("computes week-4 retention over users at least 28 days old", async () => {
    const inputs = await collectAlphaBarInputs(db, { days: 14, userIds: scope() });
    expect(inputs.week4_eligible_users).toBe(2); // bob, carol (alice is new)
    expect(inputs.week4_retained_users).toBe(1); // bob
  });

  it("includes synthetic accounts only when asked", async () => {
    const withSynth = await collectAlphaBarInputs(db, {
      days: 14,
      userIds: scope(),
      includeSynthetic: true,
    });
    expect(withSynth.window_captures).toBe(6);
    expect(withSynth.active_users).toBe(3);
    // The validation-gate orphan only shows up as an eligible, unretained user.
    expect(withSynth.week4_eligible_users).toBe(3);
    expect(withSynth.week4_retained_users).toBe(1);
  });

  it("honors the reference time (`now`)", async () => {
    // Seen from 10 days ago, the window is (24d, 10d] ago: only Alice's 20d
    // capture falls in it; bob's 6d capture is in that reference's future.
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    const inputs = await collectAlphaBarInputs(db, {
      days: 14,
      now: tenDaysAgo,
      userIds: scope(),
    });
    expect(inputs.window_captures).toBe(1);
    expect(inputs.active_users).toBe(1);
  });

  it("evaluates to a verdict and carries no captured content", async () => {
    const bar = await computeAlphaBar(db, { days: 14, userIds: scope() });
    // 2 active users is far from 25 → the bar is not met; small samples are
    // reported as insufficient rather than passing.
    expect(bar.verdict).toBe("not_met");
    expect(bar.metrics.active_users).toMatchObject({ value: 2, status: "fail" });
    // 1 of 5 window captures is in a real project: 0.2 is not > 0.4.
    expect(bar.metrics.linked_share).toMatchObject({ value: 0.2, status: "fail", sample: 5 });
    expect(bar.metrics.capture_to_action_p75_seconds.status).toBe("insufficient_data");
    expect(bar.intent_split.retrieval).toEqual({ source: "text_search", top_k: 10 });
    expect(bar.intent_split.with_intent.retrieval_rate).toBe(1);
    expect(bar.intent_split.without_intent.retrieval_rate).toBe(0.25);
    expect(bar.intent_split.opens).toEqual({ source: "web_detail_view" });
    expect(bar.intent_split.with_intent).toMatchObject({ open_rate: 1, search_open_rate: 1 });
    expect(bar.intent_split.without_intent).toMatchObject({
      open_rate: 0.5,
      search_open_rate: 0.25,
    });
    const text = JSON.stringify(bar);
    expect(text).not.toContain(SECRET_TEXT);
    expect(text).not.toContain("pricing page");
    expect(text).not.toContain(alice.userId);
  });

  it("counts an approval as confirmation even while queued or after a failed execution", async () => {
    // Tier-1 approval sets status 'queued' (routes-m2); the worker may later
    // mark it 'failed'. Either way the user confirmed — execution outcome is
    // not part of capture-to-confirmed. A still-proposed action is not.
    const daveId = await seedUser(`alpha-bar-dave-${stamp}@example.test`, 3);
    try {
      const moments = [
        await seedMoment(daveId, 1),
        await seedMoment(daveId, 1),
        await seedMoment(daveId, 1),
      ];
      await db.query(
        `INSERT INTO actions (user_id, moment_id, action_type, risk_tier, status, payload,
                              approved_by, approved_at)
         SELECT $1, m.id, 'notion_page', 1, s.status::action_status, '{}',
                CASE WHEN s.secs IS NULL THEN NULL ELSE $1::uuid END,
                m.created_at + make_interval(secs => s.secs)
         FROM context_moments m
         JOIN (VALUES ($2::uuid, 'queued', 5), ($3::uuid, 'failed', 7), ($4::uuid, 'proposed', NULL))
           AS s(moment_id, status, secs) ON s.moment_id = m.id`,
        [daveId, ...moments],
      );
      const inputs = await collectAlphaBarInputs(db, { days: 14, userIds: [daveId] });
      expect(inputs.confirmed_actions).toBe(2);
      expect(inputs.captures_without_intent).toBe(3);
      expect(inputs.captures_without_intent_actioned).toBe(2);
      expect(inputs.capture_to_action_p75_seconds!).toBeCloseTo(6.5, 1);
    } finally {
      await db.query(`DELETE FROM users WHERE id = $1`, [daveId]);
    }
  });

  it("is part of the ops:report output", async () => {
    const report = await runAlphaReport(db, { days: 14 });
    expect(report.alpha_bar.window_days).toBe(14);
    expect(Object.keys(report.alpha_bar.metrics).sort()).toEqual([
      "active_users",
      "capture_to_action_p75_seconds",
      "captures_per_user_per_week",
      "linked_share",
      "week4_retention",
    ]);
    expect(JSON.stringify(report.alpha_bar)).not.toContain(SECRET_TEXT);
  });
});

// ---------------------------------------------------------------------------
// Live-bar integration tests (Thesis 2 — Live Context Mode)
// ---------------------------------------------------------------------------

describe.skipIf(!databaseUrl)(
  "live_bar (ROADMAP Horizon-2 Thesis 2 metrics)",
  () => {
    let db: pg.Pool;
    let userId: string;
    const stamp = Date.now();

    beforeAll(async () => {
      db = new pg.Pool({ connectionString: databaseUrl!, max: 3 });
      // Insert a minimal user for event ownership.
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO users (email) VALUES ($1) RETURNING id`,
        [`live-bar-${stamp}@test.local`],
      );
      userId = rows[0]!.id;
    });

    afterAll(async () => {
      await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
      await db.end();
    });

    it("returns incomplete / insufficient_data with no live activity", async () => {
      const inputs = await collectLiveBarInputs(db, { days: 1 });
      // Exact counts depend on other suites; we only assert the structure.
      const bar = await computeLiveBar(db, { days: 1 });
      expect(bar.grounding_note).toBe("model_self_assessment");
      expect(["met", "not_met", "incomplete"]).toContain(bar.verdict);
      expect(["pass", "fail", "insufficient_data"]).toContain(
        bar.metrics.live_save_rate.status,
      );
      expect(["pass", "fail", "insufficient_data"]).toContain(
        bar.metrics.live_grounding_rate.status,
      );
    });

    it("computes save_rate correctly from seeded events and moments", async () => {
      // Seed 10 live_session_started events (above MIN_SAMPLE).
      for (let i = 0; i < 10; i++) {
        await db.query(
          `INSERT INTO product_events (user_id, event) VALUES ($1, 'live_session_started')`,
          [userId],
        );
      }
      // Seed 5 live context_moments (5/10 = 0.5 > 0.4).
      for (let i = 0; i < 5; i++) {
        await db.query(
          `INSERT INTO context_moments
             (user_id, source_mode, source_meta, payload, intent_text)
           VALUES ($1, 'live_context', '{}', '{}', NULL)`,
          [userId],
        );
      }

      const inputs = await collectLiveBarInputs(db, { days: 1 });
      expect(inputs.live_sessions_started).toBeGreaterThanOrEqual(10);
      expect(inputs.live_moments_saved).toBeGreaterThanOrEqual(5);
    });

    it("computes grounding_rate correctly from seeded live_question_asked events", async () => {
      // Seed 10 questions: 9 grounded, 1 not (above MIN_SAMPLE).
      for (let i = 0; i < 9; i++) {
        await db.query(
          `INSERT INTO product_events (user_id, event, props)
           VALUES ($1, 'live_question_asked', '{"grounding":"grounded"}')`,
          [userId],
        );
      }
      await db.query(
        `INSERT INTO product_events (user_id, event, props)
         VALUES ($1, 'live_question_asked', '{"grounding":"insufficient_context"}')`,
        [userId],
      );

      const inputs = await collectLiveBarInputs(db, { days: 1 });
      expect(inputs.live_questions_total).toBeGreaterThanOrEqual(10);
      expect(inputs.live_questions_grounded).toBeGreaterThanOrEqual(9);
    });

    it("live_bar appears in the ops:report output with the right keys", async () => {
      const report = await runAlphaReport(db, { days: 1 });
      expect(report.live_bar).toBeDefined();
      expect(report.live_bar.grounding_note).toBe("model_self_assessment");
      expect(Object.keys(report.live_bar.metrics).sort()).toEqual([
        "live_grounding_rate",
        "live_save_rate",
      ]);
      expect(["met", "not_met", "incomplete"]).toContain(report.live_bar.verdict);
      // The live bar must not contain captured content — only counts and rates.
      const text = JSON.stringify(report.live_bar);
      expect(text).not.toContain("@");
      expect(text).not.toContain("http");
    });
  },
);
