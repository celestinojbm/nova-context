import type pg from "pg";
import { ALPHA_BAR_MIN_SAMPLE, ALPHA_BAR_TARGETS } from "./alpha-bar.js";

/**
 * The habit signal, measured where the docs define it: in each user's WEEK 4.
 * Counts and averages ONLY — no captured content, no per-user rows, no ids.
 *
 *   - captures_per_user      > 3   docs/ROADMAP.md, alpha bar:
 *                                  ">3 captures/user/week at week 4".
 *   - median_return_days     > 3   docs/MVP_SCOPE.md §1, Thesis 1: weekly
 *                                  return (distinct days a user invokes Nova).
 *     kill_signal                  MVP_SCOPE §9: median < 1.5 days/week.
 *
 * `alpha_bar.captures_per_user_per_week` is a different number: it averages a
 * rolling window over the users who captured in it, so it includes first-week
 * novelty and drops everyone who stopped. Here a user who stopped counts as
 * zero.
 *
 * Definitions (each one is a judgment call):
 *   - Cohort: the same as alpha_bar.week4_retention — non-deleted users who
 *     signed up ≥28 days before `now`, synthetic accounts excluded unless
 *     `includeSynthetic`. Independent of the report's `--days`.
 *   - Week 4: [signup + 21×24h, signup + 28×24h).
 *   - Capture: a context_moments row created in week 4. Deleted captures are
 *     gone from the table and do not count.
 *   - Return day: one of the seven 24h slots of week 4 (counted from signup,
 *     not calendar days: the server does not know the user's timezone) with a
 *     capture or an invocation event (INVOCATION_EVENTS). With
 *     NOVA_ANALYTICS=off there are no events, so only capture days remain.
 *     Web-app visits and searches are not invocations.
 *   - Pruned events: `ops:maintenance --apply --prune-events-days=N` deletes
 *     old product_events, but not captures. A user whose week 4 starts before
 *     the latest prune cutoff (ops_maintenance_runs) has lost invocation days,
 *     so the return metrics and kill_signal leave them out (`return_users` is
 *     what remains). captures_per_user keeps the whole cohort.
 */

export const HABIT_WEEK4_TARGETS = {
  captures_per_user: ALPHA_BAR_TARGETS.captures_per_user_per_week, // strictly greater than
  median_return_days: 3, // strictly greater than
} as const;

/** MVP_SCOPE §9: a median below this is the kill signal for Thesis 1. */
export const HABIT_KILL_RETURN_DAYS = 1.5;

/** Product events the extension emits when the user invokes Nova. */
export const INVOCATION_EVENTS = [
  "extension_opened",
  "instant_capture_started",
  "live_session_started",
] as const;

export interface HabitWeek4Inputs {
  eligible_users: number;
  capturing_users: number;
  week4_captures: number;
  /** Sum over the cohort of each user's distinct days with a capture. */
  capture_days: number;
  /** Cohort users whose week-4 events have not been pruned. */
  return_users: number;
  /** Sum over `return_users` of each user's return days. */
  return_days: number;
  /** Median over `return_users`. */
  median_return_days: number | null;
}

export type HabitStatus = "pass" | "fail" | "insufficient_data";

export interface HabitMetric {
  value: number | null;
  target: string;
  status: HabitStatus;
  sample: number;
}

export interface HabitWeek4 {
  verdict: "met" | "not_met" | "incomplete";
  metrics: {
    /** Week-4 captures ÷ cohort (users with none included). */
    captures_per_user: HabitMetric;
    median_return_days: HabitMetric;
  };
  /** null while `return_users` is below the minimum sample. */
  kill_signal: boolean | null;
  detail: {
    eligible_users: number;
    capturing_users: number;
    week4_captures: number;
    /** Sample of the return metrics: the cohort minus users with pruned events. */
    return_users: number;
    mean_return_days: number | null;
    /** Days with an actual capture, not just an invocation; whole cohort. */
    mean_capture_days: number | null;
  };
}

const round = (n: number, places = 2): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

const rawRatio = (num: number, den: number): number | null => (den > 0 ? num / den : null);

/** `raw` is judged against the target; rounding only affects what is shown. */
function metric(raw: number | null, sample: number, target: number): HabitMetric {
  const value = raw === null ? null : round(raw);
  const label = `> ${target}`;
  if (raw === null || sample < ALPHA_BAR_MIN_SAMPLE) {
    return { value, target: label, status: "insufficient_data", sample };
  }
  return { value, target: label, status: raw > target ? "pass" : "fail", sample };
}

/** Pure: raw inputs → metrics with targets, statuses and the kill signal. */
export function evaluateHabitWeek4(inputs: HabitWeek4Inputs): HabitWeek4 {
  const n = inputs.eligible_users;
  const metrics = {
    captures_per_user: metric(
      rawRatio(inputs.week4_captures, n),
      n,
      HABIT_WEEK4_TARGETS.captures_per_user,
    ),
    median_return_days: metric(
      inputs.median_return_days,
      inputs.return_users,
      HABIT_WEEK4_TARGETS.median_return_days,
    ),
  };

  const statuses = Object.values(metrics).map((m) => m.status);
  const verdict = statuses.includes("fail")
    ? "not_met"
    : statuses.every((s) => s === "pass")
      ? "met"
      : "incomplete";

  const mean = (total: number, users: number): number | null => {
    const raw = rawRatio(total, users);
    return raw === null ? null : round(raw);
  };

  return {
    verdict,
    metrics,
    kill_signal:
      inputs.median_return_days === null || inputs.return_users < ALPHA_BAR_MIN_SAMPLE
        ? null
        : inputs.median_return_days < HABIT_KILL_RETURN_DAYS,
    detail: {
      eligible_users: n,
      capturing_users: inputs.capturing_users,
      week4_captures: inputs.week4_captures,
      return_users: inputs.return_users,
      mean_return_days: mean(inputs.return_days, inputs.return_users),
      mean_capture_days: mean(inputs.capture_days, n),
    },
  };
}

export interface CollectHabitWeek4Options {
  /** Reference time; defaults to the database's now(). */
  now?: Date;
  /** Include ops:smoke / validation / dev-seed accounts (default false). */
  includeSynthetic?: boolean;
  /** Restrict the population to these users (tests, cohort slices). */
  userIds?: string[];
}

export async function collectHabitWeek4Inputs(
  db: pg.Pool | pg.Client,
  opts: CollectHabitWeek4Options = {},
): Promise<HabitWeek4Inputs> {
  // The population filter mirrors alpha-bar.ts; keep both in step.
  // Offsets are in hours so a DST change in the session timezone cannot
  // stretch week 4 or shift the 24h slots.
  const { rows } = await db.query<{
    eligible_users: string;
    capturing_users: string;
    week4_captures: string;
    capture_days: string;
    return_users: string;
    return_days: string;
    median_return_days: number | null;
  }>(
    `WITH ref AS (SELECT coalesce($1::timestamptz, now()) AS now),
    pruned AS (
      -- Same interval arithmetic as the sweep in maintenance.ts.
      SELECT max(ran_at - ((report->'product_events'->>'prune_days') || ' days')::interval) AS before
      FROM ops_maintenance_runs
      WHERE mode = 'apply' AND (report->'product_events'->>'deleted')::bigint > 0
    ),
    cohort AS (
      SELECT u.id,
             u.created_at + interval '504 hours' AS week_start,
             u.created_at + interval '672 hours' AS week_end
      FROM users u, ref
      WHERE u.deleted_at IS NULL
        AND u.created_at <= ref.now - interval '672 hours'
        AND ($3::uuid[] IS NULL OR u.id = ANY($3::uuid[]))
        AND ($2::boolean OR (u.email NOT LIKE '%@alpha.local'
                             AND u.email NOT LIKE '%@nova-validate.invalid'
                             AND u.email <> 'dev@nova.local'))
    ),
    captures AS (
      SELECT c.id AS user_id,
             floor(extract(epoch FROM m.created_at - c.week_start) / 86400) AS day
      FROM cohort c
      JOIN context_moments m ON m.user_id = c.id
        AND m.created_at >= c.week_start AND m.created_at < c.week_end
    ),
    active_days AS (
      SELECT user_id, day FROM captures
      UNION
      SELECT c.id, floor(extract(epoch FROM e.created_at - c.week_start) / 86400)
      FROM cohort c
      JOIN product_events e ON e.user_id = c.id
        AND e.created_at >= c.week_start AND e.created_at < c.week_end
      WHERE e.event = ANY($4::text[])
    ),
    captured AS (
      SELECT user_id, count(*) AS n, count(DISTINCT day) AS days
      FROM captures GROUP BY user_id
    ),
    returned AS (
      SELECT user_id, count(*) AS days FROM active_days GROUP BY user_id
    ),
    per_user AS (
      SELECT coalesce(captured.n, 0) AS captures,
             coalesce(captured.days, 0) AS capture_days,
             coalesce(returned.days, 0) AS return_days,
             (pruned.before IS NULL OR c.week_start >= pruned.before) AS has_events
      FROM cohort c
      CROSS JOIN pruned
      LEFT JOIN captured ON captured.user_id = c.id
      LEFT JOIN returned ON returned.user_id = c.id
    )
    SELECT
      count(*) AS eligible_users,
      count(*) FILTER (WHERE captures > 0) AS capturing_users,
      coalesce(sum(captures), 0) AS week4_captures,
      coalesce(sum(capture_days), 0) AS capture_days,
      count(*) FILTER (WHERE has_events) AS return_users,
      coalesce(sum(return_days) FILTER (WHERE has_events), 0) AS return_days,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY return_days)
        FILTER (WHERE has_events) AS median_return_days
    FROM per_user`,
    [opts.now ?? null, opts.includeSynthetic ?? false, opts.userIds ?? null, INVOCATION_EVENTS],
  );

  const r = rows[0]!;
  return {
    eligible_users: Number(r.eligible_users),
    capturing_users: Number(r.capturing_users),
    week4_captures: Number(r.week4_captures),
    capture_days: Number(r.capture_days),
    return_users: Number(r.return_users),
    return_days: Number(r.return_days),
    median_return_days: r.median_return_days === null ? null : Number(r.median_return_days),
  };
}

export async function computeHabitWeek4(
  db: pg.Pool | pg.Client,
  opts: CollectHabitWeek4Options = {},
): Promise<HabitWeek4> {
  return evaluateHabitWeek4(await collectHabitWeek4Inputs(db, opts));
}
