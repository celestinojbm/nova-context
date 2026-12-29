import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { collectAlphaBarInputs, computeAlphaBar } from "../../src/ops/alpha-bar.js";
import type { ObjectStore } from "../../src/media/object-store.js";
import { collectLiveBarInputs, computeLiveBar } from "../../src/ops/live-bar.js";
import { runMaintenance } from "../../src/ops/maintenance.js";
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
  let frankId: string;
  const stamp = Date.now();
  const SECRET_TEXT = `alpha bar secret page text ${stamp}`;
  const FEEDBACK_TEXT = `alpha bar private feedback text ${stamp}`;

  async function seedFeedback(userId: string, category: string, ageDays: number): Promise<void> {
    await db.query(
      `INSERT INTO alpha_feedback (user_id, category, message, created_at)
       VALUES ($1, $2, $3, now() - make_interval(days => $4))`,
      [userId, category, FEEDBACK_TEXT, ageDays],
    );
  }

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

  async function seedKeptAction(
    userId: string,
    momentId: string,
    spec: { status: string; approvedAfterSeconds: number | null; createdAfterSeconds?: number },
  ): Promise<void> {
    await db.query(
      `INSERT INTO actions (user_id, moment_id, action_type, risk_tier, status, payload,
                            approved_by, approved_at, created_at)
       SELECT $1, m.id, 'notion_page', 1, $3::action_status, '{}',
              CASE WHEN $4::int IS NULL THEN NULL ELSE $1::uuid END,
              CASE WHEN $4::int IS NULL THEN NULL
                   ELSE m.created_at + make_interval(secs => $4::int) END,
              m.created_at + make_interval(secs => $5::int)
       FROM context_moments m WHERE m.id = $2`,
      [userId, momentId, spec.status, spec.approvedAfterSeconds, spec.createdAfterSeconds ?? 0],
    );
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

    // Complaints ("users who complain when it breaks"):
    //  - Alice, through the real API: two bug reports (one user, counted
    //    once) and a feature wish (not a breakage);
    for (const category of ["bug", "bug", "feature"]) {
      const res = await alice.inject({
        method: "POST",
        url: "/v1/feedback",
        payload: { category, message: FEEDBACK_TEXT },
      });
      expect(res.statusCode).toBe(201);
    }
    //  - Bob: a capture failure 3 days ago (he captured in the window);
    await seedFeedback(bobId, "capture_failure", 3);
    //  - Carol: a bug 4 days ago, but no capture in the window → counted,
    //    and NOT among the active complainers;
    await seedFeedback(carolId, "bug", 4);
    //  - Frank: a privacy concern and a UX note (not breakages) plus a bug
    //    from before the 14-day window → not counted;
    frankId = await seedUser(`alpha-bar-frank-${stamp}@example.test`, 25);
    await seedFeedback(frankId, "privacy", 1);
    await seedFeedback(frankId, "ux", 1);
    await seedFeedback(frankId, "bug", 20);
    //  - the synthetic account: excluded unless asked for.
    await seedFeedback(synthId, "bug", 1);
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
      [bobId, carolId, synthId, validateOrphanId, frankId].filter(Boolean),
    ]);
    await db?.end();
    await app?.close();
  });

  const scope = (): string[] => [
    alice.userId,
    bobId,
    carolId,
    synthId,
    validateOrphanId,
    frankId,
  ];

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

  it("counts distinct users who reported a breakage in the window", async () => {
    const inputs = await collectAlphaBarInputs(db, { days: 14, userIds: scope() });
    // Alice (2 bugs → 1), Bob, Carol. Not Frank: privacy/ux are not
    // breakages and his bug is 20 days old. Not the synthetic account.
    expect(inputs.complaining_users).toBe(3);
    // Carol complained but did not capture in the window.
    expect(inputs.complaining_users_active).toBe(2);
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
    // + the synthetic account's bug (it captured 1 day ago → active).
    expect(withSynth.complaining_users).toBe(4);
    expect(withSynth.complaining_users_active).toBe(3);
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
    // Only Frank's 20-day-old bug is in that window; he never captured.
    expect(inputs.complaining_users).toBe(1);
    expect(inputs.complaining_users_active).toBe(0);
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
    // 3 complainers is short of 5; a head count, so a real fail.
    expect(bar.metrics.complaining_users).toMatchObject({ value: 3, status: "fail", sample: 3 });
    expect(bar.detail.complaining_users_active).toBe(2);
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
    expect(text).not.toContain(FEEDBACK_TEXT);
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
      "complaining_users",
      "linked_share",
      "week4_retention",
    ]);
    expect(report.alpha_bar.kept_actions).toEqual(
      expect.objectContaining({ target: "> 0.6", kill_below: 0.4 }),
    );
    expect(JSON.stringify(report.alpha_bar)).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(report.alpha_bar)).not.toContain(FEEDBACK_TEXT);
  });
});

/** Thesis 2 (Live Context Mode). Each test seeds and scopes to its own users. */
describe.skipIf(!databaseUrl)("live_bar (MVP_SCOPE Thesis 2 metrics)", () => {
  let db: pg.Pool;
  const userIds: string[] = [];
  const stamp = Date.now();

  async function seedUser(domain = "test.local"): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [`live-bar-${stamp}-${userIds.length}@${domain}`],
    );
    userIds.push(rows[0]!.id);
    return rows[0]!.id;
  }

  async function seedEvents(
    userId: string,
    event: string,
    n: number,
    opts: { props?: object; ageDays?: number } = {},
  ): Promise<void> {
    await db.query(
      `INSERT INTO product_events (user_id, event, props, created_at)
       SELECT $1, $2, $3, now() - make_interval(days => $4) FROM generate_series(1, $5::int)`,
      [userId, event, JSON.stringify(opts.props ?? {}), opts.ageDays ?? 0, n],
    );
  }

  async function seedSave(
    userId: string,
    startedAt: string | null,
    opts: { sourceMode?: string; ageDays?: number } = {},
  ): Promise<void> {
    await db.query(
      `INSERT INTO context_moments (user_id, source_mode, source_meta, payload, created_at)
       VALUES ($1, $2, '{}', $3, now() - make_interval(days => $4))`,
      [
        userId,
        opts.sourceMode ?? "live_context",
        JSON.stringify(startedAt ? { live_session: { started_at: startedAt } } : {}),
        opts.ageDays ?? 0,
      ],
    );
  }

  const session = (n: number): string => new Date(Date.UTC(2026, 0, 1, n)).toISOString();

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: databaseUrl!, max: 3 });
    await migrate(databaseUrl!);
  });

  afterAll(async () => {
    await db.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [userIds]);
    await db.end();
  });

  it("is incomplete with no live activity", async () => {
    const bar = await computeLiveBar(db, { days: 1, userIds: [await seedUser()] });
    expect(bar.verdict).toBe("incomplete");
    expect(bar.metrics.live_save_rate).toMatchObject({ value: null, sample: 0 });
    expect(bar.metrics.live_user_groundedness).toMatchObject({ value: null, sample: 0 });
    expect(bar.proxy.live_grounding_rate).toEqual({ value: null, sample: 0 });
  });

  it("counts sessions with a save, not saved moments", async () => {
    const user = await seedUser();
    await seedEvents(user, "live_session_started", 10);
    // One session saved 12 times, another once: 2 of 10 sessions, not 13 of 10.
    for (let i = 0; i < 12; i++) await seedSave(user, session(1));
    await seedSave(user, session(2));
    await seedSave(user, session(3), { sourceMode: "instant_capture" });

    const bar = await computeLiveBar(db, { days: 1, userIds: [user] });
    expect(bar.detail).toMatchObject({
      live_sessions_started: 10,
      live_sessions_with_save: 2,
      live_moments_saved: 13,
    });
    expect(bar.metrics.live_save_rate).toMatchObject({ value: 0.2, status: "fail" });
  });

  it("caps sessions with a save per user when start events are missing", async () => {
    const [a, b, c] = [await seedUser(), await seedUser(), await seedUser()];
    await seedEvents(a, "live_session_started", 1);
    for (let i = 0; i < 4; i++) await seedSave(a, session(i)); // 3 starts lost
    await seedEvents(b, "live_session_started", 5); // saved nothing
    await seedSave(c, session(1)); // no start event at all

    const inputs = await collectLiveBarInputs(db, { days: 1, userIds: [a, b, c] });
    expect(inputs).toMatchObject({
      live_sessions_started: 6,
      live_sessions_with_save: 1,
      live_moments_saved: 5,
    });
  });

  it("counts moments without session metadata as one session", async () => {
    const user = await seedUser();
    await seedEvents(user, "live_session_started", 5);
    for (let i = 0; i < 3; i++) await seedSave(user, null);
    const inputs = await collectLiveBarInputs(db, { days: 1, userIds: [user] });
    expect(inputs.live_sessions_with_save).toBe(1);
  });

  it("computes the model's grounding proxy from live_question_asked props", async () => {
    const user = await seedUser();
    await seedEvents(user, "live_question_asked", 9, { props: { grounding: "grounded" } });
    await seedEvents(user, "live_question_asked", 1, {
      props: { grounding: "insufficient_context" },
    });
    const bar = await computeLiveBar(db, { days: 1, userIds: [user] });
    expect(bar.proxy.live_grounding_rate).toEqual({ value: 0.9, sample: 10 });
  });

  it("computes user groundedness over rated answers only, across users", async () => {
    const [a, b] = [await seedUser(), await seedUser()];
    await seedEvents(a, "live_question_asked", 4, { props: { rating: "up" } });
    await seedEvents(b, "live_question_asked", 1, { props: { rating: "up" } });
    await seedEvents(b, "live_question_asked", 1, { props: { rating: "down" } });
    // Not ratings: unrated answers, junk a client can post, other events.
    await seedEvents(a, "live_question_asked", 5, { props: { grounding: "grounded" } });
    for (const bad of ["UP", "", true, 1, null]) {
      await seedEvents(b, "live_question_asked", 1, { props: { rating: bad } });
    }
    await seedEvents(b, "live_session_started", 1, { props: { rating: "down" } });

    const bar = await computeLiveBar(db, { days: 1, userIds: [a, b] });
    expect(bar.metrics.live_user_groundedness).toEqual({
      value: 0.833,
      target: "> 80%",
      status: "pass",
      sample: 6,
    });
    expect(bar.detail).toMatchObject({
      live_questions_total: 16,
      live_answers_rated: 6,
      live_answers_rated_up: 5,
    });
  });

  it("takes the median latency across users, over answers with a usable latency_ms", async () => {
    const [a, b] = [await seedUser(), await seedUser()];
    for (const ms of [1000, 2000, 3000]) {
      await seedEvents(a, "live_question_asked", 1, { props: { latency_ms: ms } });
    }
    for (const ms of [5000, 6000, 60000]) {
      await seedEvents(b, "live_question_asked", 1, { props: { latency_ms: ms } });
    }
    // Before the prop existed, or posted by a client: neither counted nor fatal.
    await seedEvents(a, "live_question_asked", 2, { props: { grounding: "grounded" } });
    for (const bad of ["fast", "", true, -5, null]) {
      await seedEvents(b, "live_question_asked", 1, { props: { latency_ms: bad } });
    }
    await seedEvents(b, "live_session_started", 1, { props: { latency_ms: 1 } });

    const bar = await computeLiveBar(db, { days: 1, userIds: [a, b] });
    expect(bar.metrics.live_answer_latency_p50_seconds).toEqual({
      value: 4, // between 3 s and 5 s
      target: "< 4s",
      status: "fail",
      sample: 6,
    });
    expect(bar.detail).toMatchObject({ live_questions_total: 13, live_answers_timed: 6 });
  });

  it("ignores activity outside the window", async () => {
    const user = await seedUser();
    await seedEvents(user, "live_session_started", 2);
    await seedEvents(user, "live_session_started", 3, { ageDays: 10 });
    await seedEvents(user, "live_question_asked", 4, {
      ageDays: 10,
      props: { grounding: "grounded", latency_ms: 900, rating: "up" },
    });
    await seedSave(user, session(1), { ageDays: 10 });
    expect(await collectLiveBarInputs(db, { days: 7, userIds: [user] })).toEqual({
      window_days: 7,
      measured_days: 7,
      live_sessions_started: 2,
      live_sessions_with_save: 0,
      live_moments_saved: 0,
      live_questions_total: 0,
      live_questions_grounded: 0,
      live_answers_rated: 0,
      live_answers_rated_up: 0,
      live_answers_timed: 0,
      live_answer_latency_p50_seconds: null,
    });
  });

  it("does not turn a fail into a pass when old session events are pruned", async () => {
    // Ages in years: the prune below can only touch this test's own events.
    const YEAR = 365;
    const user = await seedUser();
    // 5 of 15 old sessions and 2 of 5 recent ones were saved: 35 %, then 40 %.
    await seedEvents(user, "live_session_started", 15, { ageDays: 3500 });
    for (let i = 0; i < 5; i++) await seedSave(user, session(i), { ageDays: 3500 });
    await seedEvents(user, "live_session_started", 5);
    for (let i = 5; i < 7; i++) await seedSave(user, session(i));
    const measure = (days: number) => computeLiveBar(db, { days, userIds: [user] });

    const before = await measure(10 * YEAR);
    expect(before.metrics.live_save_rate).toMatchObject({ value: 0.35, status: "fail", sample: 20 });
    expect(before.measured_days).toBe(10 * YEAR);

    const { rows: known } = await db.query<{ id: string }>(`SELECT id FROM ops_maintenance_runs`);
    // Media cleanup is not under test: a store that fails only fails that section.
    const prune = (apply: boolean, years: number) =>
      runMaintenance(db, {} as ObjectStore, { apply, pruneEventsDays: years * YEAR });
    try {
      await prune(false, 9); // a dry run deletes nothing
      await prune(true, 20); // nothing that old: deletes nothing either
      expect(await measure(10 * YEAR)).toEqual(before);

      await prune(true, 9);
      // The saves of pruned sessions leave the numerator with them.
      const after = await measure(10 * YEAR);
      expect(after.metrics.live_save_rate).toMatchObject({ value: 0.4, status: "fail", sample: 5 });
      expect(after.detail).toMatchObject({ live_sessions_with_save: 2, live_moments_saved: 2 });
      expect(after).toMatchObject({ window_days: 10 * YEAR, measured_days: 9 * YEAR });

      // A window that starts after the cutoff is unaffected.
      expect(await measure(1)).toMatchObject({
        measured_days: 1,
        detail: { live_sessions_started: 5, live_sessions_with_save: 2 },
      });
    } finally {
      await db.query(
        `DELETE FROM ops_maintenance_runs WHERE job = 'retention' AND id <> ALL($1::uuid[])`,
        [known.map((r) => r.id)],
      );
    }
  });

  it("excludes synthetic accounts by default and deleted users always", async () => {
    const real = await seedUser();
    const smoke = await seedUser("alpha.local");
    const validate = await seedUser("nova-validate.invalid");
    const deleted = await seedUser();
    await db.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [deleted]);
    const ids = [real, smoke, validate, deleted];
    for (const id of ids) {
      await seedEvents(id, "live_session_started", 1);
      await seedEvents(id, "live_question_asked", 1, { props: { grounding: "grounded" } });
      await seedSave(id, session(1));
    }
    const count = async (includeSynthetic: boolean) => {
      const i = await collectLiveBarInputs(db, { days: 1, userIds: ids, includeSynthetic });
      return [i.live_sessions_started, i.live_sessions_with_save, i.live_questions_total];
    };
    expect(await count(false)).toEqual([1, 1, 1]);
    expect(await count(true)).toEqual([3, 3, 3]);
  });

  it("rejects an invalid window", async () => {
    await expect(collectLiveBarInputs(db, { days: 0 })).rejects.toThrow(/positive integer/);
  });

  it("is part of ops:report and honours includeSynthetic", async () => {
    const smoke = await seedUser("alpha.local");
    await seedEvents(smoke, "live_session_started", 7);
    const without = await runAlphaReport(db, { days: 1 });
    const withSynthetic = await runAlphaReport(db, { days: 1, includeSynthetic: true });
    expect(Object.keys(without.live_bar.metrics).sort()).toEqual([
      "live_answer_latency_p50_seconds",
      "live_save_rate",
      "live_user_groundedness",
    ]);
    expect(without.live_bar.grounding_note).toBe("model_self_assessment");
    expect(
      withSynthetic.live_bar.detail.live_sessions_started -
        without.live_bar.detail.live_sessions_started,
    ).toBeGreaterThanOrEqual(7);
  });

  it("scores kept actions on captures at least 7 days old, ignoring the report window", async () => {
    // Alice's 20-day capture and Carol's 35-day one have no confirmed action.
    // Both sit outside a 14-day window, which is the point: maturity, not `days`.
    const cohort = await collectAlphaBarInputs(db, { days: 14, userIds: scope() });
    expect(cohort.window_captures).toBe(5);
    expect(cohort.kept_action_eligible_captures).toBe(2);
    expect(cohort.kept_action_captures).toBe(0);
    expect(cohort.kept_action_auto_only_captures).toBe(0);
  });

  it("keeps an action only when it was confirmed within 7 days and not rejected", async () => {
    const eveId = await seedUser(`alpha-bar-kept-${stamp}@example.test`, 0);
    const synthKeptId = await seedUser(`alpha-bar-kept-${stamp}@alpha.local`, 40);
    const day = 24 * 3600;
    try {
      const kept = await seedMoment(eveId, 14);
      const rejected = await seedMoment(eveId, 16);
      const proposed = await seedMoment(eveId, 8);
      const late = await seedMoment(eveId, 21);
      const failed = await seedMoment(eveId, 13);
      const mixed = await seedMoment(eveId, 15);
      const young = await seedMoment(eveId, 4);
      await seedMoment(eveId, 18); // no action: eligible, not kept
      const boundary = await seedMoment(eveId, 7);
      const onTheDot = await seedMoment(eveId, 19);
      const justLate = await seedMoment(eveId, 22);
      const synthMoment = await seedMoment(synthKeptId, 30);

      // Tier-0 shape: done, no approved_at, created with the moment.
      await seedKeptAction(eveId, kept, { status: "done", approvedAfterSeconds: null });
      // Rejected even with an approval timestamp is not kept.
      await seedKeptAction(eveId, rejected, { status: "rejected", approvedAfterSeconds: 3600 });
      await seedKeptAction(eveId, proposed, { status: "proposed", approvedAfterSeconds: null });
      await seedKeptAction(eveId, late, { status: "done", approvedAfterSeconds: 8 * day });
      await seedKeptAction(eveId, failed, { status: "failed", approvedAfterSeconds: 2 * day });
      await seedKeptAction(eveId, mixed, { status: "rejected", approvedAfterSeconds: null });
      await seedKeptAction(eveId, mixed, { status: "queued", approvedAfterSeconds: day });
      await seedKeptAction(eveId, young, { status: "done", approvedAfterSeconds: null });
      await seedKeptAction(eveId, boundary, { status: "done", approvedAfterSeconds: null });
      await seedKeptAction(eveId, onTheDot, { status: "queued", approvedAfterSeconds: 7 * day });
      await seedKeptAction(eveId, justLate, {
        status: "done",
        approvedAfterSeconds: 7 * day + 1,
      });
      await seedKeptAction(synthKeptId, synthMoment, { status: "done", approvedAfterSeconds: null });

      const ids = [eveId, synthKeptId];
      const inputs = await collectAlphaBarInputs(db, { days: 14, userIds: ids });
      // 4-day capture is not mature. Synthetic account is out. 5 of the 10 are kept:
      // done-with-the-moment, failed-but-approved, queued beside a rejection,
      // the day-7 capture, and the confirmation at exactly 7 days.
      expect(inputs.kept_action_eligible_captures).toBe(10);
      expect(inputs.kept_action_captures).toBe(5);
      // Two of the five are Tier-0 shapes (done, no approved_at): the
      // 14-day and the 7-day captures. The other three were approved.
      expect(inputs.kept_action_auto_only_captures).toBe(2);

      // A 1-day report window sees none of these captures, and the rate does not move.
      const narrow = await collectAlphaBarInputs(db, { days: 1, userIds: ids });
      expect(narrow.window_captures).toBe(0);
      expect(narrow.kept_action_eligible_captures).toBe(10);
      expect(narrow.kept_action_captures).toBe(5);

      const withSynth = await collectAlphaBarInputs(db, {
        days: 14,
        userIds: ids,
        includeSynthetic: true,
      });
      expect(withSynth.kept_action_eligible_captures).toBe(11);
      expect(withSynth.kept_action_captures).toBe(6);
      expect(withSynth.kept_action_auto_only_captures).toBe(3);

      // Same clock as the seeds. Three days earlier, captures younger than 10
      // days have not closed their 7-day window.
      const { rows } = await db.query<{ now: Date }>(
        `SELECT now() - interval '3 days' AS now`,
      );
      const shifted = await collectAlphaBarInputs(db, {
        days: 14,
        now: rows[0]!.now,
        userIds: [eveId],
      });
      expect(shifted.kept_action_eligible_captures).toBe(8);
      expect(shifted.kept_action_captures).toBe(4);
      expect(shifted.kept_action_auto_only_captures).toBe(1);

      const bar = await computeAlphaBar(db, { days: 14, userIds: [eveId] });
      expect(bar.kept_actions).toMatchObject({
        rate: 0.5,
        status: "fail",
        signal: "watch",
        eligible_captures: 10,
        kept_captures: 5,
        auto_only_captures: 2,
        user_confirmed_rate: 0.3,
      });
      // One active user fails the roadmap head count. The kept-action signal
      // does not have to agree with that verdict.
      expect(bar.verdict).toBe("not_met");
      expect(bar.metrics.active_users.status).toBe("fail");
      expect(JSON.stringify(bar)).not.toContain(SECRET_TEXT);
    } finally {
      await db.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[eveId, synthKeptId]]);
    }
  });

  it("counts a capture as auto-only only when no qualifying action was user-approved", async () => {
    const userId = await seedUser(`alpha-bar-auto-${stamp}@example.test`, 0);
    const day = 24 * 3600;
    try {
      const autoOnly = await seedMoment(userId, 10);
      const both = await seedMoment(userId, 11);
      const approvedLate = await seedMoment(userId, 12);
      // Tier-0 shape only.
      await seedKeptAction(userId, autoOnly, { status: "done", approvedAfterSeconds: null });
      // Tier-0 task plus a Tier-1 card the user approved on day 1.
      await seedKeptAction(userId, both, { status: "done", approvedAfterSeconds: null });
      await seedKeptAction(userId, both, { status: "queued", approvedAfterSeconds: day });
      // Tier-0 task plus an approval on day 8: the approval does not qualify,
      // so the capture is still kept only through the auto action.
      await seedKeptAction(userId, approvedLate, { status: "done", approvedAfterSeconds: null });
      await seedKeptAction(userId, approvedLate, { status: "queued", approvedAfterSeconds: 8 * day });

      const inputs = await collectAlphaBarInputs(db, { days: 14, userIds: [userId] });
      expect(inputs.kept_action_eligible_captures).toBe(3);
      expect(inputs.kept_action_captures).toBe(3);
      expect(inputs.kept_action_auto_only_captures).toBe(2);
    } finally {
      await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
    }
  });
});
