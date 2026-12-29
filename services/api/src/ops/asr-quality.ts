import type pg from "pg";

/**
 * ASR quality (docs/ROADMAP.md Horizon 2, key risk: "ASR quality on
 * accented/noisy speech breaks the spine interaction"). The roadmap names
 * the risk but gives no number, so this block REPORTS — it has no target and
 * no pass/fail. Counts, ratios and percentiles only: no text, no ids.
 *
 * Two sources:
 *   - Transcription calls (POST /v1/transcriptions). Successes are the
 *     `transcription` audit_log rows (written whatever NOVA_ANALYTICS says),
 *     with `transcript_chars`; failures are `transcription_failed` product
 *     events (only recorded with analytics on). An empty transcript is a
 *     success for the provider and a failure for the user.
 *   - Submitted instructions (moment_intent_inputs, migration 0021): for each
 *     capture in the window whose client reported it, how many push-to-talk
 *     clips fed the instruction and the Levenshtein distance between the ASR
 *     text and what the user submitted.
 *
 * correction_ratio = edit_distance / max(asr_chars, final_chars), in [0, 1]:
 * 0 = the transcript was sent untouched, 1 = nothing of it survived. It also
 * counts text the user typed next to the transcript, so it is the typing
 * the user did on top of the ASR, not a pure ASR error rate. Nothing here can
 * tell an accent from a noisy room — the cause needs the feedback channel or
 * a conversation.
 *
 * Population and window match the alpha bar (ops/alpha-bar.ts): non-deleted
 * users, synthetic accounts excluded unless `includeSynthetic`, the last
 * `days` days up to `now`.
 */

/** Below this many voice captures the correction percentiles are not read. */
export const ASR_QUALITY_MIN_SAMPLE = 5;

/**
 * A voice capture whose correction ratio reaches this had at least half of
 * its text rewritten. A reading aid, not a target: the roadmap sets none.
 */
export const HEAVY_CORRECTION_RATIO = 0.5;

export interface AsrQualityInputs {
  window_days: number;
  transcription_calls: number;
  transcription_failed: number;
  empty_transcripts: number;
  users_tried_voice: number;
  window_captures_with_intent: number;
  instrumented_captures: number;
  instrumented_with_intent: number;
  typed_captures: number;
  voice_captures: number;
  voice_users: number;
  ratio_sample: number;
  untouched_voice_captures: number;
  heavily_corrected_captures: number;
  discarded_voice_captures: number;
  correction_ratio_p50: number | null;
  correction_ratio_p75: number | null;
}

export interface AsrQuality {
  window_days: number;
  /** True while fewer than ASR_QUALITY_MIN_SAMPLE voice captures have a ratio. */
  insufficient_data: boolean;
  transcription: {
    calls: number;
    failed: number;
    /** failed ÷ (calls + failed). Failures are only recorded with analytics on. */
    failure_rate: number | null;
    empty_transcripts: number;
    /** empty ÷ successful calls. */
    empty_rate: number | null;
  };
  captures: {
    /** Window captures whose client reported how the instruction was made. */
    instrumented: number;
    typed: number;
    voice: number;
    /** voice ÷ instrumented. */
    voice_share: number | null;
    /** Captures WITH an instruction but no report (older clients): coverage gap. */
    uninstrumented_with_intent: number;
  };
  corrections: {
    /** Voice captures with a defined ratio (some ASR or submitted text). */
    sample: number;
    /** Share of the sample sent exactly as transcribed. */
    untouched_share: number | null;
    correction_ratio_p50: number | null;
    correction_ratio_p75: number | null;
    heavy_threshold: number;
    /** Share of the sample at or above HEAVY_CORRECTION_RATIO. */
    heavy_share: number | null;
    /** Voice captures submitted with an empty instruction: transcript thrown away. */
    discarded: number;
  };
  users: {
    /** Users with at least one transcription call (ok or failed) in the window. */
    tried_voice: number;
    /** Users with at least one voice capture in the window. */
    voice_captures: number;
  };
}

const round = (n: number, places = 3): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

const ratio = (num: number, den: number): number | null => (den > 0 ? round(num / den) : null);

/** Pure: raw counts → the report block. */
export function evaluateAsrQuality(i: AsrQualityInputs): AsrQuality {
  const attempts = i.transcription_calls + i.transcription_failed;
  const pct = (v: number | null) => (v === null ? null : round(v));
  return {
    window_days: i.window_days,
    insufficient_data: i.ratio_sample < ASR_QUALITY_MIN_SAMPLE,
    transcription: {
      calls: i.transcription_calls,
      failed: i.transcription_failed,
      failure_rate: ratio(i.transcription_failed, attempts),
      empty_transcripts: i.empty_transcripts,
      empty_rate: ratio(i.empty_transcripts, i.transcription_calls),
    },
    captures: {
      instrumented: i.instrumented_captures,
      typed: i.typed_captures,
      voice: i.voice_captures,
      voice_share: ratio(i.voice_captures, i.instrumented_captures),
      uninstrumented_with_intent: Math.max(
        0,
        i.window_captures_with_intent - i.instrumented_with_intent,
      ),
    },
    corrections: {
      sample: i.ratio_sample,
      untouched_share: ratio(i.untouched_voice_captures, i.ratio_sample),
      correction_ratio_p50: pct(i.correction_ratio_p50),
      correction_ratio_p75: pct(i.correction_ratio_p75),
      heavy_threshold: HEAVY_CORRECTION_RATIO,
      heavy_share: ratio(i.heavily_corrected_captures, i.ratio_sample),
      discarded: i.discarded_voice_captures,
    },
    users: {
      tried_voice: i.users_tried_voice,
      voice_captures: i.voice_users,
    },
  };
}

export interface CollectAsrQualityOptions {
  days?: number;
  /** Reference time; defaults to the database's now(). */
  now?: Date;
  /** Include ops:smoke / validation / dev-seed accounts (default false). */
  includeSynthetic?: boolean;
  /** Restrict the population to these users (tests, cohort slices). */
  userIds?: string[];
}

export async function collectAsrQualityInputs(
  db: pg.Pool | pg.Client,
  opts: CollectAsrQualityOptions = {},
): Promise<AsrQualityInputs> {
  const days = opts.days ?? 14;
  if (!Number.isInteger(days) || days < 1) throw new Error("days must be a positive integer");
  const params = [opts.now ?? null, days, opts.includeSynthetic ?? false, opts.userIds ?? null];

  // Same population rule as ops/alpha-bar.ts (kept in sync by hand; the
  // integration test pins the synthetic exclusions for both).
  const base = `
    WITH ref AS (SELECT coalesce($1::timestamptz, now()) AS now),
    pop AS (
      SELECT u.id FROM users u
      WHERE u.deleted_at IS NULL
        AND ($4::uuid[] IS NULL OR u.id = ANY($4::uuid[]))
        AND ($3::boolean OR (u.email NOT LIKE '%@alpha.local'
                             AND u.email NOT LIKE '%@nova-validate.invalid'
                             AND u.email <> 'dev@nova.local'))
    )`;
  const inWindow = (col: string) =>
    `${col} > ref.now - make_interval(days => $2::int) AND ${col} <= ref.now`;

  const calls = await db.query<{
    ok: string;
    empty: string;
    failed: string;
    users: string;
  }>(
    `${base},
    ok AS (
      SELECT a.user_id, coalesce((a.detail->>'transcript_chars')::int, 0) AS chars
      FROM audit_log a JOIN pop ON pop.id = a.user_id, ref
      WHERE a.event_type = 'transcription' AND ${inWindow("a.created_at")}
    ),
    failed AS (
      SELECT e.user_id FROM product_events e JOIN pop ON pop.id = e.user_id, ref
      WHERE e.event = 'transcription_failed' AND ${inWindow("e.created_at")}
    )
    SELECT (SELECT count(*) FROM ok) AS ok,
           (SELECT count(*) FROM ok WHERE chars = 0) AS empty,
           (SELECT count(*) FROM failed) AS failed,
           (SELECT count(DISTINCT user_id) FROM
              (SELECT user_id FROM ok UNION SELECT user_id FROM failed) t) AS users`,
    params,
  );

  const inputs = await db.query<{
    with_intent: string;
    instrumented: string;
    instrumented_with_intent: string;
    typed: string;
    voice: string;
    voice_users: string;
    ratio_sample: string;
    untouched: string;
    heavy: string;
    discarded: string;
    p50: number | null;
    p75: number | null;
  }>(
    `${base},
    win AS (
      SELECT m.id, m.user_id, (coalesce(btrim(m.intent_text), '') <> '') AS has_intent,
             i.moment_id IS NOT NULL AS instrumented,
             i.voice_clips, i.final_chars,
             i.edit_distance::float8 / nullif(greatest(i.asr_chars, i.final_chars), 0) AS ratio
      FROM context_moments m
      JOIN pop ON pop.id = m.user_id
      LEFT JOIN moment_intent_inputs i ON i.moment_id = m.id, ref
      WHERE ${inWindow("m.created_at")}
    )
    SELECT
      count(*) FILTER (WHERE has_intent) AS with_intent,
      count(*) FILTER (WHERE instrumented) AS instrumented,
      count(*) FILTER (WHERE instrumented AND has_intent) AS instrumented_with_intent,
      count(*) FILTER (WHERE instrumented AND voice_clips = 0 AND final_chars > 0) AS typed,
      count(*) FILTER (WHERE voice_clips > 0) AS voice,
      count(DISTINCT user_id) FILTER (WHERE voice_clips > 0) AS voice_users,
      count(ratio) FILTER (WHERE voice_clips > 0) AS ratio_sample,
      count(*) FILTER (WHERE voice_clips > 0 AND ratio = 0) AS untouched,
      count(*) FILTER (WHERE voice_clips > 0 AND ratio >= $5) AS heavy,
      count(*) FILTER (WHERE voice_clips > 0 AND final_chars = 0) AS discarded,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY ratio) FILTER (WHERE voice_clips > 0) AS p50,
      percentile_cont(0.75) WITHIN GROUP (ORDER BY ratio) FILTER (WHERE voice_clips > 0) AS p75
    FROM win`,
    [...params, HEAVY_CORRECTION_RATIO],
  );

  const c = calls.rows[0]!;
  const r = inputs.rows[0]!;
  const num = (v: number | string | null): number | null => (v === null ? null : Number(v));
  return {
    window_days: days,
    transcription_calls: Number(c.ok),
    transcription_failed: Number(c.failed),
    empty_transcripts: Number(c.empty),
    users_tried_voice: Number(c.users),
    window_captures_with_intent: Number(r.with_intent),
    instrumented_captures: Number(r.instrumented),
    instrumented_with_intent: Number(r.instrumented_with_intent),
    typed_captures: Number(r.typed),
    voice_captures: Number(r.voice),
    voice_users: Number(r.voice_users),
    ratio_sample: Number(r.ratio_sample),
    untouched_voice_captures: Number(r.untouched),
    heavily_corrected_captures: Number(r.heavy),
    discarded_voice_captures: Number(r.discarded),
    correction_ratio_p50: num(r.p50),
    correction_ratio_p75: num(r.p75),
  };
}

export async function computeAsrQuality(
  db: pg.Pool | pg.Client,
  opts: CollectAsrQualityOptions = {},
): Promise<AsrQuality> {
  return evaluateAsrQuality(await collectAsrQualityInputs(db, opts));
}
