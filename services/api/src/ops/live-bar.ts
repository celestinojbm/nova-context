import type pg from "pg";
import { EVENTS_PRUNED_BEFORE_SQL } from "./maintenance.js";

/**
 * Horizon-2 Thesis 2 (Live Context Mode) success metrics — docs/MVP_SCOPE.md
 * §1, Thesis 2. Counts, ratios and seconds ONLY — no captured content, no ids.
 *
 * The three Thesis 2 targets:
 *   - live_save_rate      > 40% — share of live sessions that produce ≥1
 *                                 saved Context Moment.
 *   - live_user_groundedness > 80% — share of RATED live answers the user
 *                                 gave a thumbs-up.
 *   - live_answer_latency_p50_seconds < 4s — median live-answer latency.
 *
 * Definitions (each one is a judgment call):
 *   - Population and window: same as alpha-bar.ts (non-deleted users,
 *     synthetic accounts excluded unless `includeSynthetic`; last `days` days).
 *   - Session: a `live_session_started` event.
 *   - Session with a save: a distinct payload.live_session.started_at among
 *     the user's live_context moments. The client stamps every save of one
 *     session with the same started_at, so saving five moments in a session
 *     counts once. Moments without that field cannot be told apart, so they
 *     count as one session per user.
 *   - The events carry no session id, so saves are not joined to starts.
 *     Instead sessions-with-a-save is capped at the sessions started, PER
 *     USER: a start event that was lost, or that fell just before the window,
 *     can neither push the rate over 100% nor offset another user's sessions.
 *   - Pruned events: `ops:maintenance --apply --prune-events-days=N` deletes
 *     old product_events but not the moments, so saves would outlive the
 *     sessions they belong to and inflate live_save_rate. When a prune reached
 *     into the window, everything is measured from its cutoff on instead;
 *     `measured_days` says how many days that leaves.
 *   - live_user_groundedness counts props.rating ("up" | "down"), written by
 *     POST /v1/live/answers/:id/rating on the answer's own event: one rating
 *     per answer, the last one wins. Unrated answers are left out, so the rate
 *     describes only the users who bother to rate; read it together with
 *     detail.live_answers_rated / live_questions_total.
 *   - proxy.live_grounding_rate is the LLM's OWN self-assessment ("grounded"
 *     vs "insufficient_context", props.grounding). It is shown for comparison
 *     and does NOT enter the verdict: the model vouching for itself is not the
 *     MVP_SCOPE metric, and an honest "I can't tell" lowers it.
 *   - live_answer_latency_p50_seconds is the median of props.latency_ms, which
 *     routes-m3.ts writes for each ANSWERED question: from the API receiving
 *     the request headers to the answer being ready. That includes receiving
 *     the body (the frames), so a slow client upload raises it. It excludes the
 *     client's frame capture and the rest of the network time, so it is a lower
 *     bound of what the user waits: a `fail` is conclusive (though not
 *     necessarily the model's), a narrow `pass` is not. Failed requests have no
 *     event. Events from before the prop existed (or with a non-numeric or
 *     negative value: POST /v1/events accepts this event name from clients)
 *     are left out of the median and of its sample. See `latency_note`.
 *
 * Same two layers as alpha-bar.ts, so the verdict logic is unit-testable
 * without Postgres: `collectLiveBarInputs` runs the SQL, `evaluateLiveBar`
 * is pure, `computeLiveBar` combines both.
 */

export const LIVE_BAR_TARGETS = {
  /** > 40 %: share of sessions that produced ≥1 saved Context Moment. */
  live_save_rate: 0.4,
  /** > 80 %: thumbs-up among rated answers. */
  live_user_groundedness: 0.8,
  /** < 4 s: median live-answer latency, measured in the API. */
  live_answer_latency_p50_seconds: 4,
} as const;

/** Below this sample size a ratio is reported as insufficient_data. */
export const LIVE_BAR_MIN_SAMPLE = 5;

export interface LiveBarInputs {
  window_days: number;
  /** Days actually measured: less than window_days after a prune inside it. */
  measured_days: number;
  /** live_session_started events in the window. */
  live_sessions_started: number;
  /** Of those, sessions with ≥1 saved moment (numerator; ≤ live_sessions_started). */
  live_sessions_with_save: number;
  /** All live_context moments in the window; informational, never a numerator. */
  live_moments_saved: number;
  /** live_question_asked events in the window (denominator). */
  live_questions_total: number;
  /**
   * live_question_asked events where props->>'grounding' = 'grounded'
   * (numerator for the model-proxy grounding rate).
   */
  live_questions_grounded: number;
  /** live_question_asked events the user rated (denominator). */
  live_answers_rated: number;
  /** Of those, rated thumbs-up (numerator). */
  live_answers_rated_up: number;
  /** live_question_asked events with a usable latency_ms (sample). */
  live_answers_timed: number;
  /** Median of those, in seconds; null when there are none. */
  live_answer_latency_p50_seconds: number | null;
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
  /** Less than window_days when events inside the window have been pruned. */
  measured_days: number;
  verdict: "met" | "not_met" | "incomplete";
  metrics: {
    /** > 40 %: live_sessions_with_save / live_sessions_started. */
    live_save_rate: LiveBarMetric;
    /** > 80 %: live_answers_rated_up / live_answers_rated. */
    live_user_groundedness: LiveBarMetric;
    /** < 4 s: median, server-side. See latency_note. */
    live_answer_latency_p50_seconds: LiveBarMetric;
  };
  /** Informational: no target, not part of the verdict. */
  proxy: {
    /** live_questions_grounded / live_questions_total; see grounding_note. */
    live_grounding_rate: { value: number | null; sample: number };
  };
  detail: {
    live_sessions_started: number;
    live_sessions_with_save: number;
    live_moments_saved: number;
    live_questions_total: number;
    live_questions_grounded: number;
    live_answers_rated: number;
    live_answers_rated_up: number;
    live_answers_timed: number;
  };
  /**
   * "model_self_assessment": proxy.live_grounding_rate counts answers where the
   * LLM reported grounding = "grounded" (not "insufficient_context"). The
   * Thesis 2 metric is metrics.live_user_groundedness.
   */
  grounding_note: "model_self_assessment";
  /**
   * "server_side_lower_bound": the latency excludes client frame capture and
   * network time other than the body upload, so the user waits longer than this.
   */
  latency_note: "server_side_lower_bound";
}

const round = (n: number, places = 3): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

const rawRatio = (num: number, den: number): number | null => (den > 0 ? num / den : null);

/** `raw` is judged against the target; rounding only affects what is shown. */
function metric(
  raw: number | null,
  sample: number,
  target: string,
  pass: (v: number) => boolean,
): LiveBarMetric {
  const value = raw === null ? null : round(raw);
  if (raw === null || sample < LIVE_BAR_MIN_SAMPLE) {
    return { value, target, status: "insufficient_data", sample };
  }
  return { value, target, status: pass(raw) ? "pass" : "fail", sample };
}

export function evaluateLiveBar(inputs: LiveBarInputs): LiveBar {
  const {
    window_days,
    measured_days,
    live_sessions_started,
    live_sessions_with_save,
    live_moments_saved,
    live_questions_total,
    live_questions_grounded,
    live_answers_rated,
    live_answers_rated_up,
    live_answers_timed,
    live_answer_latency_p50_seconds,
  } = inputs;

  const saveRate = rawRatio(live_sessions_with_save, live_sessions_started);
  const groundingRate = rawRatio(live_questions_grounded, live_questions_total);

  const saveMetric = metric(
    saveRate,
    live_sessions_started,
    `> ${LIVE_BAR_TARGETS.live_save_rate * 100}%`,
    (v) => v > LIVE_BAR_TARGETS.live_save_rate,
  );
  const userGroundednessMetric = metric(
    rawRatio(live_answers_rated_up, live_answers_rated),
    live_answers_rated,
    `> ${LIVE_BAR_TARGETS.live_user_groundedness * 100}%`,
    (v) => v > LIVE_BAR_TARGETS.live_user_groundedness,
  );

  const latencyMetric = metric(
    live_answer_latency_p50_seconds,
    live_answers_timed,
    `< ${LIVE_BAR_TARGETS.live_answer_latency_p50_seconds}s`,
    (v) => v < LIVE_BAR_TARGETS.live_answer_latency_p50_seconds,
  );

  const statuses = [saveMetric.status, userGroundednessMetric.status, latencyMetric.status];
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
    measured_days,
    verdict,
    metrics: {
      live_save_rate: saveMetric,
      live_user_groundedness: userGroundednessMetric,
      live_answer_latency_p50_seconds: latencyMetric,
    },
    proxy: {
      live_grounding_rate: {
        value: groundingRate === null ? null : round(groundingRate),
        sample: live_questions_total,
      },
    },
    detail: {
      live_sessions_started,
      live_sessions_with_save,
      live_moments_saved,
      live_questions_total,
      live_questions_grounded,
      live_answers_rated,
      live_answers_rated_up,
      live_answers_timed,
    },
    grounding_note: "model_self_assessment",
    latency_note: "server_side_lower_bound",
  };
}

export interface CollectLiveBarOptions {
  days?: number;
  /** Include ops:smoke / validation / dev-seed accounts (default false). */
  includeSynthetic?: boolean;
  /** Restrict the population to these users (tests, cohort slices). */
  userIds?: string[];
}

export async function collectLiveBarInputs(
  db: pg.Pool | pg.Client,
  opts: CollectLiveBarOptions = {},
): Promise<LiveBarInputs> {
  const days = opts.days ?? 14;
  if (!Number.isInteger(days) || days < 1) throw new Error("days must be a positive integer");

  // The population filter mirrors alpha-bar.ts; keep both in step.
  const { rows } = await db.query<{
    measured_days: number;
    started: string;
    with_save: string;
    moments: string;
    questions: string;
    grounded: string;
    rated: string;
    rated_up: string;
    timed: string;
    latency_p50_ms: number | null;
  }>(
    `WITH bounds AS (
      -- greatest() ignores NULL: without a prune, the window start.
      SELECT greatest(now() - make_interval(days => $1::int), ${EVENTS_PRUNED_BEFORE_SQL}) AS since
    ),
    pop AS (
      SELECT u.id FROM users u
      WHERE u.deleted_at IS NULL
        AND ($3::uuid[] IS NULL OR u.id = ANY($3::uuid[]))
        AND ($2::boolean OR (u.email NOT LIKE '%@alpha.local'
                             AND u.email NOT LIKE '%@nova-validate.invalid'
                             AND u.email <> 'dev@nova.local'))
    ),
    ev AS (
      SELECT e.user_id,
        count(*) FILTER (WHERE e.event = 'live_session_started') AS started,
        count(*) FILTER (WHERE e.event = 'live_question_asked') AS questions,
        count(*) FILTER (WHERE e.event = 'live_question_asked'
                         AND e.props->>'grounding' = 'grounded') AS grounded,
        count(*) FILTER (WHERE e.event = 'live_question_asked'
                         AND e.props->>'rating' IN ('up', 'down')) AS rated,
        count(*) FILTER (WHERE e.event = 'live_question_asked'
                         AND e.props->>'rating' = 'up') AS rated_up
      FROM product_events e JOIN pop ON pop.id = e.user_id
      WHERE e.event IN ('live_session_started', 'live_question_asked')
        AND e.created_at > (SELECT since FROM bounds)
      GROUP BY e.user_id
    ),
    -- CASE, not AND: only it guarantees the cast never sees a non-number.
    timed AS (
      SELECT ms FROM (
        SELECT CASE WHEN jsonb_typeof(e.props->'latency_ms') = 'number'
                    THEN (e.props->>'latency_ms')::float8 END AS ms
        FROM product_events e JOIN pop ON pop.id = e.user_id
        WHERE e.event = 'live_question_asked'
          AND e.created_at > (SELECT since FROM bounds)
      ) t WHERE ms >= 0
    ),
    saved AS (
      SELECT m.user_id,
        count(*) AS moments,
        count(DISTINCT coalesce(m.payload->'live_session'->>'started_at', '')) AS sessions
      FROM context_moments m JOIN pop ON pop.id = m.user_id
      WHERE m.source_mode = 'live_context'
        AND m.created_at > (SELECT since FROM bounds)
      GROUP BY m.user_id
    )
    SELECT
      (SELECT extract(epoch FROM now() - since) / 86400 FROM bounds)::float8 AS measured_days,
      coalesce(sum(ev.started), 0) AS started,
      coalesce(sum(least(coalesce(ev.started, 0), coalesce(saved.sessions, 0))), 0) AS with_save,
      coalesce(sum(saved.moments), 0) AS moments,
      coalesce(sum(ev.questions), 0) AS questions,
      coalesce(sum(ev.grounded), 0) AS grounded,
      coalesce(sum(ev.rated), 0) AS rated,
      coalesce(sum(ev.rated_up), 0) AS rated_up,
      (SELECT count(*) FROM timed) AS timed,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) FROM timed) AS latency_p50_ms
    FROM ev FULL JOIN saved ON saved.user_id = ev.user_id`,
    [days, opts.includeSynthetic ?? false, opts.userIds ?? null],
  );

  const r = rows[0]!;
  return {
    window_days: days,
    measured_days: round(Number(r.measured_days), 1),
    live_sessions_started: Number(r.started),
    live_sessions_with_save: Number(r.with_save),
    live_moments_saved: Number(r.moments),
    live_questions_total: Number(r.questions),
    live_questions_grounded: Number(r.grounded),
    live_answers_rated: Number(r.rated),
    live_answers_rated_up: Number(r.rated_up),
    live_answers_timed: Number(r.timed),
    live_answer_latency_p50_seconds:
      r.latency_p50_ms === null ? null : Number(r.latency_p50_ms) / 1000,
  };
}

export async function computeLiveBar(
  db: pg.Pool | pg.Client,
  opts: CollectLiveBarOptions = {},
): Promise<LiveBar> {
  return evaluateLiveBar(await collectLiveBarInputs(db, opts));
}
