import type pg from "pg";

/**
 * Horizon-2 Thesis 2 (Live Context Mode) success metrics — docs/ROADMAP.md,
 * "Success metrics (the alpha bar)", and docs/MVP_SCOPE.md §1 Thesis 2.
 *
 * MVP_SCOPE Thesis 2 targets:
 *   - live_save_rate  > 40%  — share of live sessions that produce ≥1 saved
 *                              Context Moment.
 *   - live_grounding_rate > 80% — share of live answers the user rates as
 *                              grounded (thumbs-up/down).
 *
 * Data sources used here (no new tables, no behaviour change):
 *   - `product_events` with event = 'live_session_started' for session count.
 *   - `context_moments` with source_mode = 'live_context' for saved moments
 *     (more reliable than the live_moment_saved event when analytics is off).
 *   - `product_events` with event = 'live_question_asked', inspecting the
 *     `props->>'grounding'` column written by routes-m3.ts.
 *
 * IMPORTANT — grounding_note:
 *   `live_grounding_rate` reflects the LLM's OWN self-assessment
 *   ("grounded" vs "insufficient_context") recorded server-side when
 *   generating the answer.  The exact MVP_SCOPE Thesis 2 metric is
 *   USER-rated thumbs-up/down per answer.  That requires a separate endpoint
 *   not yet implemented; this is the best available proxy until it ships.
 *   See grounding_note: "model_self_assessment" on the LiveBar output.
 *
 * Same two-layer design as alpha-bar.ts so the verdict logic is unit-testable
 * without Postgres:
 *   - collectLiveBarInputs(db, opts)  — runs the SQL;
 *   - evaluateLiveBar(inputs)         — pure function, testable offline;
 *   - computeLiveBar(db, opts)        — combines both.
 */

export const LIVE_BAR_TARGETS = {
  /** > 40 %: share of sessions that produced ≥1 saved Context Moment. */
  live_save_rate: 0.4,
  /** > 80 %: proxy for user-rated groundedness (model self-assessment). */
  live_grounding_rate: 0.8,
} as const;

/** Below this sample size a ratio is reported as insufficient_data. */
export const LIVE_BAR_MIN_SAMPLE = 5;

export interface LiveBarInputs {
  window_days: number;
  /** live_session_started events in the window. */
  live_sessions_started: number;
  /**
   * context_moments with source_mode = 'live_context' created in the window.
   * Used for the numerator of live_save_rate — more reliable than the
   * live_moment_saved event when NOVA_ANALYTICS=off.
   */
  live_moments_saved: number;
  /** live_question_asked events in the window (denominator). */
  live_questions_total: number;
  /**
   * live_question_asked events where props->>'grounding' = 'grounded'
   * (numerator for the model-proxy grounding rate).
   */
  live_questions_grounded: number;
}

export type LiveBarStatus = "pass" | "fail" | "insufficient_data";

export interface LiveBarMetric {
  value: number | null;
  target: string;
  status: LiveBarStatus;
  sample: number;
}

export interface LiveBar {
  window_days: number;
  verdict: "met" | "not_met" | "incomplete";
  metrics: {
    /** > 40 %: live_moments_saved / live_sessions_started. */
    live_save_rate: LiveBarMetric;
    /**
     * > 80 %: proxy for user-rated groundedness.
     * See grounding_note for the exact meaning.
     */
    live_grounding_rate: LiveBarMetric;
  };
  detail: {
    live_sessions_started: number;
    live_moments_saved: number;
    live_questions_total: number;
    live_questions_grounded: number;
  };
  /**
   * "model_self_assessment": live_grounding_rate counts answers where the LLM
   * reported grounding = "grounded" (not "insufficient_context").  This is a
   * server-side proxy; the exact Thesis 2 metric (user thumbs-up/down) requires
   * a future endpoint.
   */
  grounding_note: "model_self_assessment";
}

const round = (n: number, places = 3): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

const ratio = (num: number, den: number): number | null =>
  den > 0 ? round(num / den) : null;

function metric(
  raw: number | null,
  sample: number,
  target: string,
  pass: (v: number) => boolean,
): LiveBarMetric {
  if (sample < LIVE_BAR_MIN_SAMPLE || raw === null) {
    return { value: raw, target, status: "insufficient_data", sample };
  }
  return { value: round(raw, 3), target, status: pass(raw) ? "pass" : "fail", sample };
}

export function evaluateLiveBar(inputs: LiveBarInputs): LiveBar {
  const {
    window_days,
    live_sessions_started,
    live_moments_saved,
    live_questions_total,
    live_questions_grounded,
  } = inputs;

  const saveRate = ratio(live_moments_saved, live_sessions_started);
  const groundingRate = ratio(live_questions_grounded, live_questions_total);

  const saveMetric = metric(
    saveRate,
    live_sessions_started,
    `> ${LIVE_BAR_TARGETS.live_save_rate * 100}%`,
    (v) => v > LIVE_BAR_TARGETS.live_save_rate,
  );
  const groundingMetric = metric(
    groundingRate,
    live_questions_total,
    `> ${LIVE_BAR_TARGETS.live_grounding_rate * 100}%`,
    (v) => v > LIVE_BAR_TARGETS.live_grounding_rate,
  );

  const statuses = [saveMetric.status, groundingMetric.status];
  let verdict: LiveBar["verdict"];
  if (statuses.every((s) => s === "pass")) {
    verdict = "met";
  } else if (statuses.some((s) => s === "fail")) {
    verdict = "not_met";
  } else {
    verdict = "incomplete";
  }

  return {
    window_days,
    verdict,
    metrics: {
      live_save_rate: saveMetric,
      live_grounding_rate: groundingMetric,
    },
    detail: {
      live_sessions_started,
      live_moments_saved,
      live_questions_total,
      live_questions_grounded,
    },
    grounding_note: "model_self_assessment",
  };
}

export async function collectLiveBarInputs(
  db: pg.Pool | pg.Client,
  opts: { days?: number } = {},
): Promise<LiveBarInputs> {
  const days = opts.days ?? 14;
  const interval = `${days} days`;

  const [sessions, savedMoments, questions] = await Promise.all([
    db.query<{ started: string }>(
      `SELECT count(*) AS started
       FROM product_events
       WHERE event = 'live_session_started'
         AND created_at > now() - ($1::text || ' days')::interval`,
      [days],
    ),
    db.query<{ saved: string }>(
      `SELECT count(*) AS saved
       FROM context_moments
       WHERE source_mode = 'live_context'
         AND created_at > now() - ($1::text || ' days')::interval`,
      [days],
    ),
    db.query<{ total: string; grounded: string }>(
      `SELECT
         count(*) AS total,
         count(*) FILTER (WHERE props->>'grounding' = 'grounded') AS grounded
       FROM product_events
       WHERE event = 'live_question_asked'
         AND created_at > now() - ($1::text || ' days')::interval`,
      [days],
    ),
  ]);

  return {
    window_days: days,
    live_sessions_started: Number(sessions.rows[0]!.started),
    live_moments_saved: Number(savedMoments.rows[0]!.saved),
    live_questions_total: Number(questions.rows[0]!.total),
    live_questions_grounded: Number(questions.rows[0]!.grounded),
  };
}

export async function computeLiveBar(
  db: pg.Pool | pg.Client,
  opts: { days?: number } = {},
): Promise<LiveBar> {
  const inputs = await collectLiveBarInputs(db, opts);
  return evaluateLiveBar(inputs);
}
