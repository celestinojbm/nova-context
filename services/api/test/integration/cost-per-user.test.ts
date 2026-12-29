import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { computeCostPerUser } from "../../src/ops/cost-per-user.js";
import { runAlphaReport } from "../../src/ops/report.js";

/**
 * Horizon-2 per-user cost against real Postgres. Rows are seeded with SQL
 * and every query is scoped to this suite's users, so other suites sharing
 * the database cannot move the totals. No provider is called.
 */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("cost per user (ROADMAP Horizon 2)", () => {
  let db: pg.Pool;
  const stamp = Date.now();
  const secret = `cost per user secret page ${stamp}`;
  const ids: string[] = [];

  async function user(email: string, deleted = false): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO users (email, deleted_at) VALUES ($1, CASE WHEN $2 THEN now() ELSE NULL END)
       RETURNING id`,
      [email, deleted],
    );
    const id = rows[0]!.id;
    ids.push(id);
    return id;
  }

  async function moment(
    userId: string,
    source: "instant_capture" | "live_context",
    ageDays: number,
    payload: unknown = {},
  ): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO context_moments
         (user_id, source_mode, payload, extracted_text, captured_at, created_at)
       VALUES ($1, $2, $3::jsonb, $4,
               now() - make_interval(days => $5), now() - make_interval(days => $5))
       RETURNING id`,
      [userId, source, JSON.stringify(payload), secret, ageDays],
    );
    return rows[0]!.id;
  }

  beforeAll(async () => {
    await migrate(databaseUrl!);
    db = new pg.Pool({ connectionString: databaseUrl, max: 3 });
  });

  afterAll(async () => {
    if (ids.length > 0) await db.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [ids]);
    await db?.end();
  });

  it("prices recorded usage, drops synthetic and deleted users, and leaks no content", async () => {
    const heavy = await user(`cost-heavy-${stamp}@example.test`);
    const quiet = await user(`cost-quiet-${stamp}@example.test`);
    const synth = await user(`cost-synth-${stamp}@alpha.local`);
    const gone = await user(`cost-gone-${stamp}@example.test`, true);
    const outsider = await user(`cost-outsider-${stamp}@example.test`);

    const captureId = await moment(heavy, "instant_capture", 1);
    await db.query(
      `INSERT INTO audit_log (user_id, event_type, detail, created_at)
       VALUES ($1, 'transcription', $2::jsonb, now() - interval '1 day')`,
      [heavy, JSON.stringify({ provider: "whisper", audio_bytes: 80_000, transcript_chars: 12, note: secret })],
    );
    await db.query(
      `INSERT INTO audit_log (user_id, event_type, detail)
       VALUES ($1, 'transcription', '{"audio_bytes":"nope"}'::jsonb)`,
      [heavy],
    );
    // Outside the 7-day window.
    await db.query(
      `INSERT INTO audit_log (user_id, event_type, detail, created_at)
       VALUES ($1, 'transcription', '{"audio_bytes":1}'::jsonb, now() - interval '40 days')`,
      [heavy],
    );
    await db.query(
      `INSERT INTO enrichment_versions
         (moment_id, user_id, version, summary, enrichment, provider, model)
       VALUES ($1, $2, 1, $3, '{}', 'llm', 'assumed-model'),
              ($1, $2, 2, $3, '{}', 'heuristic', NULL)`,
      [captureId, heavy, secret],
    );
    await db.query(
      `INSERT INTO embeddings (user_id, owner_kind, owner_id, model, embedding)
       VALUES ($1, 'moment', $2, 'text-embedding-3-small', array_fill(0, ARRAY[1536])::float4[]::vector),
              ($1, 'moment', $2, 'Xenova/all-MiniLM-L6-v2', array_fill(0, ARRAY[1536])::float4[]::vector)`,
      [heavy, captureId],
    );
    const memory = await db.query<{ id: string }>(
      `INSERT INTO memory_items (user_id, layer, content) VALUES ($1, 'semantic', $2) RETURNING id`,
      [heavy, secret],
    );
    await db.query(
      `INSERT INTO memory_item_embeddings (memory_item_id, model, embedding)
       VALUES ($1, 'Xenova/all-MiniLM-L6-v2', array_fill(0, ARRAY[384])::float4[]::vector)`,
      [memory.rows[0]!.id],
    );

    // Saved live session at the cap, a corrupt duration, and one over the cap.
    await moment(heavy, "live_context", 1, { live_session: { duration_ms: 1_800_000, note: secret } });
    await moment(heavy, "live_context", 1, { live_session: { duration_ms: "nope" } });
    await moment(heavy, "live_context", 1, { live_session: { duration_ms: 99_999_999 } });
    await db.query(
      `INSERT INTO audit_log (user_id, event_type, detail)
       SELECT $1, 'live.qa', '{"frames":1}'::jsonb FROM generate_series(1, 3)`,
      [heavy],
    );

    // Media on a moment older than the window: storage still accrues, overhead does not.
    const oldId = await moment(heavy, "instant_capture", 40);
    await db.query(
      `INSERT INTO moment_media
         (moment_id, user_id, kind, storage_key, content_type, bytes, thumb_bytes, encrypted)
       VALUES ($1, $2, 'frame', $3, 'image/png', 600000000, 400000000, true)`,
      [oldId, heavy, `cost/${stamp}`],
    );

    // Synthetic and deleted usage must not move the default total.
    await db.query(
      `INSERT INTO audit_log (user_id, event_type, detail)
       SELECT $1, 'transcription', '{"audio_bytes":1}'::jsonb FROM generate_series(1, 100)`,
      [synth],
    );
    await db.query(
      `INSERT INTO audit_log (user_id, event_type, detail) VALUES ($1, 'transcription', '{}'::jsonb)`,
      [gone],
    );
    await db.query(
      `INSERT INTO audit_log (user_id, event_type, detail)
       SELECT $1, 'transcription', '{}'::jsonb FROM generate_series(1, 50)`,
      [outsider],
    );

    const scoped = [heavy, quiet, synth, gone];
    const report = await computeCostPerUser(db, { days: 7, userIds: scoped, top: 5 });

    expect(report.population).toEqual({ users: 2, users_with_cost: 1, include_synthetic: false });
    // Two in-window transcriptions. The non-numeric audio_bytes adds nothing.
    expect(report.components.asr).toEqual({ calls: 2, audio_bytes: 80_000, usd: 0.002 });
    // Heuristic enrichment is $0. One cloud call.
    expect(report.components.llm_enrichment).toEqual({ calls: 1, usd: 0.01 });
    // The Xenova row and memory_item_embeddings are not priced.
    expect(report.components.embeddings).toEqual({ rows: 1, usd: 0.0005 });
    // Only the in-window instant capture. The 40-day-old one is outside.
    expect(report.components.overhead).toEqual({ captures: 1, usd: 0.001 });
    // 30 min + corrupt 0 + capped 30 min. Three Q&A ($0.03) lose to $1.10.
    expect(report.components.live).toEqual({
      saved_sessions: 3,
      duration_ms: 3_600_000,
      qa_calls: 3,
      usd: 1.1,
    });
    // 1e9 bytes × $0.40 × 7/30.
    expect(report.components.storage).toEqual({ bytes: 1_000_000_000, usd: 93_333 / 1_000_000 });

    const heavyUsd = 0.002 + 0.01 + 0.0005 + 0.001 + 1.1 + 93_333 / 1_000_000;
    expect(report.total_usd).toBeCloseTo(heavyUsd, 6);
    // quiet is a real $0. The median is the midpoint, then rounded to a micro-dollar.
    expect(report.per_user_usd.p50).toBeCloseTo(heavyUsd / 2, 5);
    expect(report.per_user_usd.max).toBeCloseTo(heavyUsd, 6);
    expect(report.top_users).toHaveLength(1);
    expect(report.top_users[0]!.user_id).toBe(heavy);
    expect(report.top_users[0]!.usd.live).toBe(1.1);

    const text = JSON.stringify(report);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("example.test");
    expect(text).not.toContain("alpha.local");

    const withSynthetic = await computeCostPerUser(db, {
      days: 7,
      userIds: scoped,
      includeSynthetic: true,
    });
    expect(withSynthetic.population.users).toBe(3);
    expect(withSynthetic.components.asr.calls).toBe(102);
    expect(withSynthetic.population.include_synthetic).toBe(true);
  });

  it("is an independent block on ops:report", async () => {
    const report = await runAlphaReport(db, {
      days: 7,
      costPrices: { asr_per_call_usd: 0.003 },
    });
    expect(report.cost_per_user.window_days).toBe(7);
    expect(report.cost_per_user.currency).toBe("USD");
    expect(report.cost_per_user.prices_are_assumptions).toBe(true);
    expect(report.cost_per_user.source).toContain("BUSINESS_MODEL.md");
    expect(report.cost_per_user.prices.asr_per_call_usd).toBe(0.003);
    expect(report.cost_per_user.prices.live_session_per_30min_usd).toBe(0.55);
    for (const key of ["p50", "p75", "p95", "max"] as const) {
      const value = report.cost_per_user.per_user_usd[key];
      expect(value === null || typeof value === "number").toBe(true);
    }
    expect(Array.isArray(report.cost_per_user.top_users)).toBe(true);
    expect(JSON.stringify(report.cost_per_user)).not.toContain(secret);
    expect(JSON.stringify(report)).not.toContain(secret);
  });
});
