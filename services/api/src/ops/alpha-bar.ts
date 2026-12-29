import type pg from "pg";
import type { FeedbackCategory } from "@nova/schema";

/**
 * Horizon-2 alpha bar (docs/ROADMAP.md, "Success metrics (the alpha bar)"),
 * computed from the database the alpha already writes. Counts, ratios and
 * seconds ONLY — no captured content, no per-user rows, no ids.
 *
 * Two layers, so the verdict logic is unit-testable without Postgres:
 *   - `collectAlphaBarInputs` runs the SQL and returns raw numerators /
 *     denominators;
 *   - `evaluateAlphaBar` turns them into metrics with a target and a status
 *     (`pass` | `fail` | `insufficient_data`).
 *
 * Definitions (stated here because each one is a judgment call):
 *   - Population: non-deleted users, excluding synthetic accounts
 *     (`*@alpha.local` from ops:smoke, `*@nova-validate.invalid` from the
 *     post-deploy validation gate — normally deleted by its cleanup, but an
 *     orphan would sit in the week-4 denominator — and the `dev@nova.local`
 *     seed) unless `includeSynthetic` is set.
 *   - Window: captures (context_moments) created in the last `days` days.
 *   - Active user: ≥1 capture in the window.
 *   - Captures/user/week: window captures ÷ active users ÷ (days / 7).
 *   - Linked: the capture has a project that is NOT the signup "Inbox".
 *     Inbox is where unsorted captures land, so counting it would measure
 *     the default, not the linking behavior the metric exists to validate.
 *   - Capture-to-action: server-side seconds from the moment row's
 *     created_at to the action being confirmed (approved_at, or created_at
 *     for Tier-0 actions that auto-execute). Confirmed = the user approved
 *     (approved_at set, whatever happened next: queued, executing, done or
 *     failed) or a Tier-0 auto action. Execution outcome is not part of
 *     capture-to-confirmed. It EXCLUDES client-side time before the
 *     capture reached the API, so it is a lower bound of the roadmap's
 *     invoke-to-confirmed figure.
 *   - Week-4 retention: users who signed up ≥28 days before `now`, retained
 *     if they captured in days [21, 28) after signup. Independent of `days`.
 *   - Kept-action rate (MVP_SCOPE thesis 1 and the §9 kill line): of captures
 *     at least KEPT_ACTION_MATURITY_DAYS (7) old — independent of `days`, same
 *     idea as week-4 retention — the share that produced an action the user
 *     confirmed within those 7 days and did not reject. Confirmation is the
 *     same predicate as capture-to-action (approved_at, or status
 *     approved/executing/done for Tier-0). "Within 7 days" is
 *     coalesce(approved_at, created_at) <= moment.created_at + 7 days, so a
 *     card left proposed, or confirmed on day 8, is ignored. Rejected is
 *     never kept. There is no task-delete API: a Tier-0 task the user merely
 *     stops looking at still counts as kept, and deleting the capture removes
 *     it from the cohort entirely. Tier-0 tasks are inserted 'done' at
 *     capture time, so a capture with a task intent is "kept" from second
 *     zero; `auto_only_captures` counts those and `user_confirmed_rate`
 *     keeps only actions the user approved, so the auto share is visible.
 *     Reported beside the roadmap metrics; it does NOT enter `verdict`
 *     (that stays the five ROADMAP bars).
 *   - Intent split (theory falsification test, THEORY §6): window captures
 *     with vs. without an intent utterance, and for each arm the share that
 *     was project-linked (Inbox excluded, as above), led to a confirmed
 *     action, and was retrieved. Retrieved = a text-query search returned it
 *     in the top RETRIEVAL_TOP_K (moment_retrievals, migration 0020), at any
 *     time up to now. "Returned" is not "used", so each arm also reports
 *     the share the user OPENED in the web detail view (moment_opens,
 *     migration 0022): `open_rate` from any source, and `search_open_rate`
 *     only when the open came from a search result — recall followed by
 *     use, the signal the theory is about. Opens count up to `now`. Searches
 *     before 0020 and opens before 0022 was deployed are not there, and the
 *     extension has no detail view, so web opens are the only opens.
 *   - Complaining users ("at least 5 users who complain when it breaks"):
 *     distinct population users who filed alpha feedback in a BREAKAGE
 *     category (BREAKAGE_FEEDBACK_CATEGORIES) within the window. Wishes
 *     (`feature`, `ux`) and `privacy` concerns are not "it broke". One user
 *     filing ten reports counts once. It is a proxy: it counts people who
 *     reported a break through the in-product form, not people who were
 *     annoyed and said so elsewhere, and it rises with bugs as well as with
 *     engagement — read it next to the other metrics, never alone. The
 *     detail also says how many of them captured in the window: a complaint
 *     from someone who stopped capturing reads as churn, not attachment.
 */

export const ALPHA_BAR_TARGETS = {
  active_users: 25,
  captures_per_user_per_week: 3, // strictly greater than
  linked_share: 0.4, // strictly greater than
  capture_to_action_p75_seconds: 30, // strictly less than
  week4_retention: 0.5, // strictly greater than
  complaining_users: 5, // at least
} as const;

/** Feedback categories that mean "something broke" (see header comment). */
export const BREAKAGE_FEEDBACK_CATEGORIES = [
  "bug",
  "capture_failure",
  "search_failure",
  "live_failure",
  "notion_failure",
] as const satisfies readonly FeedbackCategory[];

/** A capture is scored only once this many days have passed (MVP_SCOPE §1, §9). */
export const KEPT_ACTION_MATURITY_DAYS = 7;

/** Thesis-1 success bar: share of matured captures that produced a kept action. */
export const KEPT_ACTION_TARGET = 0.6; // strictly greater than

/** §9 kill/pivot line. Strictly below this is `kill`; the band up to the target is `watch`. */
export const KEPT_ACTION_KILL_BELOW = 0.4;

/** Below this sample size a ratio/percentile is reported as insufficient. */
export const ALPHA_BAR_MIN_SAMPLE = 5;

export const INBOX_PROJECT_NAME = "Inbox";

/** A retrieval counts only if the moment reached this rank (a first page). */
export const RETRIEVAL_TOP_K = 10;

export interface AlphaBarInputs {
  window_days: number;
  active_users: number;
  window_captures: number;
  linked_captures: number; // excluding Inbox
  linked_captures_incl_inbox: number;
  confirmed_actions: number;
  capture_to_action_p50_seconds: number | null;
  capture_to_action_p75_seconds: number | null;
  week4_eligible_users: number;
  week4_retained_users: number;
  /** Captures old enough for the 7-day kept-action observation to have closed. */
  kept_action_eligible_captures: number;
  /** Eligible captures with a confirmed, unrejected action inside the 7 days. */
  kept_action_captures: number;
  /**
   * Subset of `kept_action_captures` whose only qualifying action is a Tier-0
   * auto action (no approved_at). Nova inserts those as 'done' at capture
   * time, so they are "kept" without the user ever acting on them.
   */
  kept_action_auto_only_captures: number;
  captures_with_intent: number;
  captures_with_intent_actioned: number;
  captures_with_intent_linked: number;
  captures_with_intent_retrieved: number;
  captures_with_intent_opened: number;
  captures_with_intent_search_opened: number;
  captures_without_intent: number;
  captures_without_intent_actioned: number;
  captures_without_intent_linked: number;
  captures_without_intent_retrieved: number;
  captures_without_intent_opened: number;
  captures_without_intent_search_opened: number;
  complaining_users: number;
  /** Of `complaining_users`, those with ≥1 capture in the window. */
  complaining_users_active: number;
}

export type AlphaBarStatus = "pass" | "fail" | "insufficient_data";

/**
 * Kept-action signal against BOTH lines in MVP_SCOPE, not only the success bar:
 * `pass` above the thesis target, `kill` under the §9 line, `watch` between them.
 */
export type KeptActionSignal = "pass" | "watch" | "kill" | "insufficient_data";

export interface KeptActions {
  rate: number | null;
  /** Success bar, same shape as the other targets (`> 0.6`). */
  target: string;
  /** Kill/pivot line from MVP_SCOPE §9. Strictly below this is `kill`. */
  kill_below: number;
  /** Judged only against `target`. Does not feed `verdict`. */
  status: AlphaBarStatus;
  signal: KeptActionSignal;
  eligible_captures: number;
  kept_captures: number;
  /**
   * Kept captures whose only qualifying action is a Tier-0 auto action
   * (status 'done' with no approved_at, inserted at capture time). The user
   * never touched them, so they inflate `rate` without being a user signal.
   */
  auto_only_captures: number;
  /**
   * Share of eligible captures kept through an action the user explicitly
   * confirmed (approved_at set). Informational: `status` and `signal` judge
   * `rate`, but a `rate` held up by auto actions shows here as a gap.
   */
  user_confirmed_rate: number | null;
}

export interface AlphaBarMetric {
  value: number | null;
  target: string;
  status: AlphaBarStatus;
  sample: number;
}

export interface IntentSplitArm {
  captures: number;
  action_rate: number | null;
  linked_rate: number | null;
  retrieval_rate: number | null;
  /** Opened in the web detail view, from any source. */
  open_rate: number | null;
  /** Opened in the web detail view from a search result (recall, then use). */
  search_open_rate: number | null;
}

export interface AlphaBar {
  window_days: number;
  verdict: "met" | "not_met" | "incomplete";
  metrics: {
    active_users: AlphaBarMetric;
    captures_per_user_per_week: AlphaBarMetric;
    linked_share: AlphaBarMetric;
    capture_to_action_p75_seconds: AlphaBarMetric;
    week4_retention: AlphaBarMetric;
    complaining_users: AlphaBarMetric;
  };
  detail: {
    window_captures: number;
    linked_share_incl_inbox: number | null;
    capture_to_action_p50_seconds: number | null;
    week4_eligible_users: number;
    week4_retained_users: number;
    complaining_users_active: number;
  };
  /**
   * Thesis-1 kept-action rate (MVP_SCOPE §1 and the §9 kill line).
   * Sibling of `metrics`, not one of them: `verdict` stays the six ROADMAP bars.
   */
  kept_actions: KeptActions;
  intent_split: {
    with_intent: IntentSplitArm;
    without_intent: IntentSplitArm;
    /** How `retrieval_rate` is defined; see the header comment. */
    retrieval: { source: "text_search"; top_k: number };
    /** How `open_rate` / `search_open_rate` are defined; see the header comment. */
    opens: { source: "web_detail_view" };
  };
}

const round = (n: number, places = 3): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

const ratio = (num: number, den: number): number | null =>
  den > 0 ? round(num / den) : null;

/**
 * `raw` is judged against the target; `places` only rounds what is shown.
 * Rounding first would flip strict bars at the edge (0.4004 → 0.4 fails "> 0.4").
 */
function metric(
  raw: number | null,
  sample: number,
  target: string,
  passes: (v: number) => boolean,
  opts: { places?: number; minSample?: number } = {},
): AlphaBarMetric {
  const { places = 3, minSample = ALPHA_BAR_MIN_SAMPLE } = opts;
  const value = raw === null ? null : round(raw, places);
  if (raw === null || sample < minSample) {
    return { value, target, status: "insufficient_data", sample };
  }
  return { value, target, status: passes(raw) ? "pass" : "fail", sample };
}

const rawRatio = (num: number, den: number): number | null => (den > 0 ? num / den : null);

function evaluateKeptActions(eligible: number, kept: number, autoOnly: number): KeptActions {
  const raw = rawRatio(kept, eligible);
  const judged = metric(
    raw,
    eligible,
    `> ${KEPT_ACTION_TARGET}`,
    (v) => v > KEPT_ACTION_TARGET,
  );
  const signal: KeptActionSignal =
    judged.status === "insufficient_data" || raw === null
      ? "insufficient_data"
      : raw > KEPT_ACTION_TARGET
        ? "pass"
        : raw < KEPT_ACTION_KILL_BELOW
          ? "kill"
          : "watch";
  return {
    rate: judged.value,
    target: judged.target,
    kill_below: KEPT_ACTION_KILL_BELOW,
    status: judged.status,
    signal,
    eligible_captures: eligible,
    kept_captures: kept,
    auto_only_captures: autoOnly,
    user_confirmed_rate: ratio(kept - autoOnly, eligible),
  };
}

/** Pure: raw inputs → metrics with targets and statuses. */
export function evaluateAlphaBar(inputs: AlphaBarInputs): AlphaBar {
  const t = ALPHA_BAR_TARGETS;
  const weeks = inputs.window_days / 7;
  const perWeek =
    inputs.active_users > 0 && weeks > 0
      ? inputs.window_captures / inputs.active_users / weeks
      : null;

  const metrics = {
    // A head count, not a sample: zero users is a real (failing) answer.
    active_users: metric(
      inputs.active_users,
      inputs.active_users,
      `>= ${t.active_users}`,
      (v) => v >= t.active_users,
      { places: 0, minSample: 0 },
    ),
    captures_per_user_per_week: metric(
      perWeek,
      inputs.active_users,
      `> ${t.captures_per_user_per_week}`,
      (v) => v > t.captures_per_user_per_week,
      { places: 2 },
    ),
    linked_share: metric(
      rawRatio(inputs.linked_captures, inputs.window_captures),
      inputs.window_captures,
      `> ${t.linked_share}`,
      (v) => v > t.linked_share,
    ),
    capture_to_action_p75_seconds: metric(
      inputs.capture_to_action_p75_seconds,
      inputs.confirmed_actions,
      `< ${t.capture_to_action_p75_seconds}`,
      (v) => v < t.capture_to_action_p75_seconds,
      { places: 1 },
    ),
    week4_retention: metric(
      rawRatio(inputs.week4_retained_users, inputs.week4_eligible_users),
      inputs.week4_eligible_users,
      `> ${t.week4_retention}`,
      (v) => v > t.week4_retention,
    ),
    // A head count like active_users: zero complainers is a real answer.
    complaining_users: metric(
      inputs.complaining_users,
      inputs.complaining_users,
      `>= ${t.complaining_users}`,
      (v) => v >= t.complaining_users,
      { places: 0, minSample: 0 },
    ),
  };

  const statuses = Object.values(metrics).map((m) => m.status);
  const verdict = statuses.includes("fail")
    ? "not_met"
    : statuses.every((s) => s === "pass")
      ? "met"
      : "incomplete";

  return {
    window_days: inputs.window_days,
    verdict,
    metrics,
    detail: {
      window_captures: inputs.window_captures,
      linked_share_incl_inbox: ratio(inputs.linked_captures_incl_inbox, inputs.window_captures),
      capture_to_action_p50_seconds:
        inputs.capture_to_action_p50_seconds === null
          ? null
          : round(inputs.capture_to_action_p50_seconds, 1),
      week4_eligible_users: inputs.week4_eligible_users,
      week4_retained_users: inputs.week4_retained_users,
      complaining_users_active: inputs.complaining_users_active,
    },
    kept_actions: evaluateKeptActions(
      inputs.kept_action_eligible_captures,
      inputs.kept_action_captures,
      inputs.kept_action_auto_only_captures,
    ),
    intent_split: {
      with_intent: {
        captures: inputs.captures_with_intent,
        action_rate: ratio(inputs.captures_with_intent_actioned, inputs.captures_with_intent),
        linked_rate: ratio(inputs.captures_with_intent_linked, inputs.captures_with_intent),
        retrieval_rate: ratio(inputs.captures_with_intent_retrieved, inputs.captures_with_intent),
        open_rate: ratio(inputs.captures_with_intent_opened, inputs.captures_with_intent),
        search_open_rate: ratio(
          inputs.captures_with_intent_search_opened,
          inputs.captures_with_intent,
        ),
      },
      without_intent: {
        captures: inputs.captures_without_intent,
        action_rate: ratio(
          inputs.captures_without_intent_actioned,
          inputs.captures_without_intent,
        ),
        linked_rate: ratio(inputs.captures_without_intent_linked, inputs.captures_without_intent),
        retrieval_rate: ratio(
          inputs.captures_without_intent_retrieved,
          inputs.captures_without_intent,
        ),
        open_rate: ratio(inputs.captures_without_intent_opened, inputs.captures_without_intent),
        search_open_rate: ratio(
          inputs.captures_without_intent_search_opened,
          inputs.captures_without_intent,
        ),
      },
      retrieval: { source: "text_search", top_k: RETRIEVAL_TOP_K },
      opens: { source: "web_detail_view" },
    },
  };
}

export interface CollectAlphaBarOptions {
  days?: number;
  /** Reference time; defaults to the database's now(). */
  now?: Date;
  /** Include ops:smoke / dev-seed accounts (default false). */
  includeSynthetic?: boolean;
  /** Restrict the population to these users (tests, cohort slices). */
  userIds?: string[];
}

/**
 * Confirmed by the user: approve sets approved_at (status 'queued' for
 * Tier-1, 'executing' for internal; the worker may end in 'failed'), and the
 * enqueue-failure revert clears it again. Tier-0 auto actions are inserted
 * as 'done' with no approved_at.
 */
const CONFIRMED = `(a.approved_at IS NOT NULL OR a.status IN ('approved','executing','done'))`;

export async function collectAlphaBarInputs(
  db: pg.Pool | pg.Client,
  opts: CollectAlphaBarOptions = {},
): Promise<AlphaBarInputs> {
  const days = opts.days ?? 14;
  if (!Number.isInteger(days) || days < 1) throw new Error("days must be a positive integer");
  const params = [
    opts.now ?? null,
    days,
    opts.includeSynthetic ?? false,
    opts.userIds ?? null,
    INBOX_PROJECT_NAME,
  ];

  // Shared CTE prefix: reference time, population, window captures.
  const base = `
    WITH ref AS (SELECT coalesce($1::timestamptz, now()) AS now),
    pop AS (
      SELECT u.id, u.created_at FROM users u
      WHERE u.deleted_at IS NULL
        AND ($4::uuid[] IS NULL OR u.id = ANY($4::uuid[]))
        AND ($3::boolean OR (u.email NOT LIKE '%@alpha.local'
                             AND u.email NOT LIKE '%@nova-validate.invalid'
                             AND u.email <> 'dev@nova.local'))
    ),
    win AS (
      SELECT m.id, m.user_id, m.project_id, m.intent_text, m.created_at
      FROM context_moments m JOIN pop ON pop.id = m.user_id, ref
      WHERE m.created_at > ref.now - make_interval(days => $2::int)
        AND m.created_at <= ref.now
    )`;

  const captures = await db.query<{
    active_users: string;
    window_captures: string;
    linked: string;
    linked_incl_inbox: string;
    with_intent: string;
    with_intent_actioned: string;
    with_intent_linked: string;
    with_intent_retrieved: string;
    with_intent_opened: string;
    with_intent_search_opened: string;
    without_intent: string;
    without_intent_actioned: string;
    without_intent_linked: string;
    without_intent_retrieved: string;
    without_intent_opened: string;
    without_intent_search_opened: string;
  }>(
    `${base},
    flagged AS (
      SELECT win.*,
        (coalesce(btrim(win.intent_text), '') <> '') AS has_intent,
        EXISTS (SELECT 1 FROM actions a WHERE a.moment_id = win.id
                AND ${CONFIRMED}) AS actioned,
        EXISTS (SELECT 1 FROM moment_retrievals r WHERE r.moment_id = win.id
                AND r.best_rank <= $6) AS retrieved,
        EXISTS (SELECT 1 FROM moment_opens o, ref WHERE o.moment_id = win.id
                AND o.first_opened_at <= ref.now) AS opened,
        EXISTS (SELECT 1 FROM moment_opens o, ref WHERE o.moment_id = win.id
                AND o.search_opened_at <= ref.now) AS search_opened,
        (win.project_id IS NOT NULL AND p.name IS DISTINCT FROM $5) AS is_linked,
        p.name AS project_name
      FROM win LEFT JOIN projects p ON p.id = win.project_id
    )
    SELECT
      count(DISTINCT user_id) AS active_users,
      count(*) AS window_captures,
      count(*) FILTER (WHERE is_linked) AS linked,
      count(*) FILTER (WHERE project_id IS NOT NULL) AS linked_incl_inbox,
      count(*) FILTER (WHERE has_intent) AS with_intent,
      count(*) FILTER (WHERE has_intent AND actioned) AS with_intent_actioned,
      count(*) FILTER (WHERE has_intent AND is_linked) AS with_intent_linked,
      count(*) FILTER (WHERE has_intent AND retrieved) AS with_intent_retrieved,
      count(*) FILTER (WHERE has_intent AND opened) AS with_intent_opened,
      count(*) FILTER (WHERE has_intent AND search_opened) AS with_intent_search_opened,
      count(*) FILTER (WHERE NOT has_intent) AS without_intent,
      count(*) FILTER (WHERE NOT has_intent AND actioned) AS without_intent_actioned,
      count(*) FILTER (WHERE NOT has_intent AND is_linked) AS without_intent_linked,
      count(*) FILTER (WHERE NOT has_intent AND retrieved) AS without_intent_retrieved,
      count(*) FILTER (WHERE NOT has_intent AND opened) AS without_intent_opened,
      count(*) FILTER (WHERE NOT has_intent AND search_opened) AS without_intent_search_opened
    FROM flagged`,
    [...params, RETRIEVAL_TOP_K],
  );

  // Actions confirmed within the window, whatever their moment's age.
  const latency = await db.query<{ n: string; p50: number | null; p75: number | null }>(
    `${base},
    conf AS (
      SELECT greatest(0, extract(epoch FROM coalesce(a.approved_at, a.created_at) - m.created_at)) AS secs
      FROM actions a
      JOIN context_moments m ON m.id = a.moment_id
      JOIN pop ON pop.id = a.user_id, ref
      WHERE ${CONFIRMED}
        AND coalesce(a.approved_at, a.created_at) > ref.now - make_interval(days => $2::int)
        AND coalesce(a.approved_at, a.created_at) <= ref.now
    )
    SELECT count(*) AS n,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY secs) AS p50,
      percentile_cont(0.75) WITHIN GROUP (ORDER BY secs) AS p75
    FROM conf`,
    params.slice(0, 4),
  );

  const retention = await db.query<{ eligible: string; retained: string }>(
    `${base},
    eligible AS (
      SELECT pop.id, pop.created_at FROM pop, ref
      WHERE pop.created_at <= ref.now - interval '28 days'
    )
    SELECT count(*) AS eligible,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM context_moments m
        WHERE m.user_id = eligible.id
          AND m.created_at >= eligible.created_at + interval '21 days'
          AND m.created_at <  eligible.created_at + interval '28 days'
      )) AS retained
    FROM eligible`,
    params.slice(0, 4),
  );

  // Feedback filed in the window, in a breakage category, by the population.
  const complaints = await db.query<{ users: string; active: string }>(
    `${base},
    complainers AS (
      SELECT DISTINCT f.user_id FROM alpha_feedback f JOIN pop ON pop.id = f.user_id, ref
      WHERE f.category = ANY($5::text[])
        AND f.created_at > ref.now - make_interval(days => $2::int)
        AND f.created_at <= ref.now
    )
    SELECT count(*) AS users,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM win WHERE win.user_id = complainers.user_id))
        AS active
    FROM complainers`,
    [...params.slice(0, 4), BREAKAGE_FEEDBACK_CATEGORIES],
  );

  const c = captures.rows[0]!;
  const l = latency.rows[0]!;
  // Matured captures only. Same population as the rest of the bar, but not
  // the `days` window: each capture is scored once, when its 7 days close.
  // `user_kept` narrows `kept` to actions the user explicitly confirmed
  // (approved_at set): a Tier-0 task is inserted 'done' at capture time, so
  // it would be "kept" with no user act at all.
  const keptActions = await db.query<{ eligible: string; kept: string; user_kept: string }>(
    `${base},
    mature AS (
      SELECT m.id, m.created_at FROM context_moments m
      JOIN pop ON pop.id = m.user_id, ref
      WHERE m.created_at <= ref.now - make_interval(days => $5::int)
    ),
    q AS (
      SELECT a.moment_id, a.approved_at FROM actions a
      JOIN mature ON mature.id = a.moment_id
      WHERE a.status IS DISTINCT FROM 'rejected'
        AND ${CONFIRMED}
        AND coalesce(a.approved_at, a.created_at)
            <= mature.created_at + make_interval(days => $5::int)
    )
    SELECT count(*) AS eligible,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM q WHERE q.moment_id = mature.id)) AS kept,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM q WHERE q.moment_id = mature.id AND q.approved_at IS NOT NULL
      )) AS user_kept
    FROM mature`,
    [...params.slice(0, 4), KEPT_ACTION_MATURITY_DAYS],
  );

  const r = retention.rows[0]!;
  const k = keptActions.rows[0]!;
  const num = (v: number | string | null): number | null => (v === null ? null : Number(v));
  return {
    window_days: days,
    active_users: Number(c.active_users),
    window_captures: Number(c.window_captures),
    linked_captures: Number(c.linked),
    linked_captures_incl_inbox: Number(c.linked_incl_inbox),
    confirmed_actions: Number(l.n),
    capture_to_action_p50_seconds: num(l.p50),
    capture_to_action_p75_seconds: num(l.p75),
    week4_eligible_users: Number(r.eligible),
    week4_retained_users: Number(r.retained),
    kept_action_eligible_captures: Number(k.eligible),
    kept_action_captures: Number(k.kept),
    kept_action_auto_only_captures: Number(k.kept) - Number(k.user_kept),
    captures_with_intent: Number(c.with_intent),
    captures_with_intent_actioned: Number(c.with_intent_actioned),
    captures_with_intent_linked: Number(c.with_intent_linked),
    captures_with_intent_retrieved: Number(c.with_intent_retrieved),
    captures_with_intent_opened: Number(c.with_intent_opened),
    captures_with_intent_search_opened: Number(c.with_intent_search_opened),
    captures_without_intent: Number(c.without_intent),
    captures_without_intent_actioned: Number(c.without_intent_actioned),
    captures_without_intent_linked: Number(c.without_intent_linked),
    captures_without_intent_retrieved: Number(c.without_intent_retrieved),
    captures_without_intent_opened: Number(c.without_intent_opened),
    captures_without_intent_search_opened: Number(c.without_intent_search_opened),
    complaining_users: Number(complaints.rows[0]!.users),
    complaining_users_active: Number(complaints.rows[0]!.active),
  };
}

export async function computeAlphaBar(
  db: pg.Pool | pg.Client,
  opts: CollectAlphaBarOptions = {},
): Promise<AlphaBar> {
  return evaluateAlphaBar(await collectAlphaBarInputs(db, opts));
}
