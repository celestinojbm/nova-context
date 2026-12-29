import type pg from "pg";
import { ALPHA_BAR_MIN_SAMPLE, type AlphaBarMetric, type AlphaBarStatus } from "./alpha-bar.js";

/**
 * Horizon-2 onboarding deliverable (docs/ROADMAP.md: "Onboarding that gets a
 * stranger to first capture in under 5 minutes"), computed from the database
 * the alpha already writes. Counts and seconds ONLY — no captured content,
 * no per-user rows, no ids.
 *
 * Kept apart from ops/alpha-bar.ts on purpose: the roadmap lists this as a
 * deliverable, not one of the "alpha bar" success metrics, so it must not
 * move the alpha bar's verdict.
 *
 * Definitions (each one is a judgment call):
 *   - Population: non-deleted users, excluding synthetic accounts
 *     (`*@alpha.local` from ops:smoke, `*@nova-validate.invalid` from the
 *     post-deploy validation gate, the `dev@nova.local` seed) unless
 *     `includeSynthetic` is set.
 *   - Cohort ("eligible signups"): users who signed up in the last `days`
 *     days AND at least ONBOARDING_TARGET_SECONDS before `now`. Younger
 *     signups have not had the full five minutes yet, so they are neither a
 *     hit nor a miss.
 *   - Time to first capture: server-side seconds from users.created_at to
 *     the user's first capture (any source mode): the earliest of
 *     context_moments.created_at and the server's audit_log 'capture' row,
 *     so deleting that first moment later does not rewrite history. It
 *     starts at account creation, so it includes installing the extension,
 *     pairing and consent; it excludes anything before signup.
 *   - A user with no capture (or whose first capture came after `now`)
 *     counts as "longer than any time": percentiles run over the WHOLE
 *     cohort, not only over users who captured. Measuring only the users
 *     who made it would hide the strangers onboarding lost. When a
 *     percentile falls on such a user it is reported as null and the metric
 *     fails.
 *   - Target: p75 strictly under 300 s — the same percentile the roadmap
 *     uses for capture-to-action.
 */

export const ONBOARDING_TARGET_SECONDS = 300; // strictly less than

export interface OnboardingInputs {
  window_days: number;
  eligible_signups: number;
  captured_users: number;
  captured_within_target: number;
  /**
   * Nearest-rank percentiles over the whole cohort. `Infinity` = the rank
   * lands on a user with no capture yet; null = empty cohort.
   */
  first_capture_p50_seconds: number | null;
  first_capture_p75_seconds: number | null;
}

export interface Onboarding {
  window_days: number;
  metrics: {
    time_to_first_capture_p75_seconds: AlphaBarMetric;
  };
  detail: {
    eligible_signups: number;
    captured_users: number;
    never_captured: number;
    captured_within_target: number;
    share_within_target: number | null;
    /** null when the median signup has not captured (or no cohort). */
    first_capture_p50_seconds: number | null;
  };
}

const round = (n: number, places: number): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

const finite = (v: number | null): v is number => v !== null && Number.isFinite(v);

/** Pure: raw inputs → metric with target and status. */
export function evaluateOnboarding(inputs: OnboardingInputs): Onboarding {
  const p75 = inputs.first_capture_p75_seconds;
  const sample = inputs.eligible_signups;
  let status: AlphaBarStatus;
  if (sample < ALPHA_BAR_MIN_SAMPLE) status = "insufficient_data";
  // Strict comparison on the raw value; rounding is presentation only.
  else status = finite(p75) && p75 < ONBOARDING_TARGET_SECONDS ? "pass" : "fail";

  return {
    window_days: inputs.window_days,
    metrics: {
      time_to_first_capture_p75_seconds: {
        value: finite(p75) ? round(p75, 1) : null,
        target: `< ${ONBOARDING_TARGET_SECONDS}`,
        status,
        sample,
      },
    },
    detail: {
      eligible_signups: inputs.eligible_signups,
      captured_users: inputs.captured_users,
      never_captured: inputs.eligible_signups - inputs.captured_users,
      captured_within_target: inputs.captured_within_target,
      share_within_target:
        sample > 0 ? round(inputs.captured_within_target / sample, 3) : null,
      first_capture_p50_seconds: finite(inputs.first_capture_p50_seconds)
        ? round(inputs.first_capture_p50_seconds, 1)
        : null,
    },
  };
}

export interface CollectOnboardingOptions {
  days?: number;
  /** Reference time; defaults to the database's now(). */
  now?: Date;
  /** Include ops:smoke / validation-gate / dev-seed accounts (default false). */
  includeSynthetic?: boolean;
  /** Restrict the population to these users (tests, cohort slices). */
  userIds?: string[];
}

export async function collectOnboardingInputs(
  db: pg.Pool | pg.Client,
  opts: CollectOnboardingOptions = {},
): Promise<OnboardingInputs> {
  const days = opts.days ?? 14;
  if (!Number.isInteger(days) || days < 1) throw new Error("days must be a positive integer");

  // percentile_disc is nearest-rank, so an 'infinity' (no capture) is
  // returned as-is instead of being interpolated into a fake number.
  const { rows } = await db.query<{
    eligible: string;
    captured: string;
    within: string;
    p50: number | null;
    p75: number | null;
  }>(
    `WITH ref AS (SELECT coalesce($1::timestamptz, now()) AS now),
    cohort AS (
      SELECT u.id, u.created_at FROM users u, ref
      WHERE u.deleted_at IS NULL
        AND ($4::uuid[] IS NULL OR u.id = ANY($4::uuid[]))
        AND ($3::boolean OR (u.email NOT LIKE '%@alpha.local'
                             AND u.email NOT LIKE '%@nova-validate.invalid'
                             AND u.email <> 'dev@nova.local'))
        AND u.created_at >  ref.now - make_interval(days => $2::int)
        AND u.created_at <= ref.now - make_interval(secs => $5::int)
    ),
    -- Moments are hard-deleted, so context_moments alone would forget a
    -- first capture the user later deleted (or that went with a project).
    -- The server writes an audit_log 'capture' row for every moment (never
    -- pruned, not writable by clients); least() skips NULLs, so either
    -- source alone is enough.
    firsts AS (
      SELECT cohort.created_at AS signup_at,
        least(
          (SELECT min(m.created_at) FROM context_moments m
           WHERE m.user_id = cohort.id AND m.created_at <= ref.now),
          (SELECT min(a.created_at) FROM audit_log a
           WHERE a.user_id = cohort.id AND a.event_type = 'capture'
             AND a.created_at <= ref.now)
        ) AS first_at
      FROM cohort, ref
    ),
    -- NOT greatest(0, …) alone: Postgres' greatest() skips NULLs, so a
    -- signup with no capture would come out as 0 s instead of NULL.
    timed AS (
      SELECT CASE WHEN first_at IS NULL THEN NULL
                  ELSE greatest(0, extract(epoch FROM first_at - signup_at))::float8
             END AS secs
      FROM firsts
    )
    SELECT count(*) AS eligible,
      count(secs) AS captured,
      count(*) FILTER (WHERE secs < $5::int) AS within,
      percentile_disc(0.5)  WITHIN GROUP (ORDER BY coalesce(secs, 'infinity'::float8)) AS p50,
      percentile_disc(0.75) WITHIN GROUP (ORDER BY coalesce(secs, 'infinity'::float8)) AS p75
    FROM timed`,
    [
      opts.now ?? null,
      days,
      opts.includeSynthetic ?? false,
      opts.userIds ?? null,
      ONBOARDING_TARGET_SECONDS,
    ],
  );

  const r = rows[0]!;
  const num = (v: number | string | null): number | null => (v === null ? null : Number(v));
  return {
    window_days: days,
    eligible_signups: Number(r.eligible),
    captured_users: Number(r.captured),
    captured_within_target: Number(r.within),
    first_capture_p50_seconds: num(r.p50),
    first_capture_p75_seconds: num(r.p75),
  };
}

export async function computeOnboarding(
  db: pg.Pool | pg.Client,
  opts: CollectOnboardingOptions = {},
): Promise<Onboarding> {
  return evaluateOnboarding(await collectOnboardingInputs(db, opts));
}
