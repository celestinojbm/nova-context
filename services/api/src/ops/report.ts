import type pg from "pg";
import { computeAlphaBar, type AlphaBar } from "./alpha-bar.js";
import { computeHabitWeek4, type HabitWeek4 } from "./habit-week4.js";
import { computeLiveBar, type LiveBar } from "./live-bar.js";
import { computeOnboarding, type Onboarding } from "./onboarding.js";
import {
  computeCostPerUser,
  type CostPerUser,
  type CostUnitPrices,
} from "./cost-per-user.js";
import { computeAsrQuality, type AsrQuality } from "./asr-quality.js";

/**
 * M13 alpha usage report — the real-world feedback loop, aggregated.
 * Counts and short categories ONLY: product events are allowlisted names
 * with content-free props, failure reasons are trimmed classes, feedback
 * is user-authored (never captured page content) and excerpted. Nothing
 * here can contain captured content because nothing upstream stores it
 * in these tables.
 */

export interface AlphaReport {
  window_days: number;
  events: Record<string, number>;
  friction: {
    captures_failed: number;
    enrichments_failed: number;
    transcriptions_failed: number;
    failed_actions: number;
    recent_failed_actions: Array<{ id: string; reason: string; at: string }>;
  };
  usage: {
    users: number;
    moments: number;
    tasks: number;
    enrichment_versions_by_provider: Record<string, number>;
    live_questions: number;
    media_objects: number;
    media_bytes: number;
    pending_media_deletes: number;
  };
  feedback: Array<{
    id: string;
    category: string;
    status: string;
    created_at: string;
    excerpt: string;
  }>;
  /** M14: triage counts across ALL feedback (not just the excerpt list). */
  feedback_by_category: Record<string, number>;
  /** ROADMAP Horizon-2 success metrics (Thesis 1), same window; see ops/alpha-bar.ts. */
  alpha_bar: AlphaBar;
  /** Week-4 habit signal over the signup cohort (not the window); see ops/habit-week4.ts. */
  habit_week4: HabitWeek4;
  /**
   * MVP_SCOPE Thesis 2 (Live Context Mode) success metrics, same window.
   * See ops/live-bar.ts for definitions, grounding_note and latency_note.
   */
  live_bar: LiveBar;
  /** ROADMAP Horizon-2 deliverable "first capture in under 5 min"; see ops/onboarding.ts. */
  onboarding: Onboarding;
  /** ROADMAP Horizon-2 risk "ASR quality…", same window; see ops/asr-quality.ts. */
  asr_quality: AsrQuality;
  warnings: string[];
  generated_at: string;
  /** ROADMAP Horizon-2 cost risk. Assumptions, not an invoice; see ops/cost-per-user.ts. */
  cost_per_user: CostPerUser;
}

export async function runAlphaReport(
  db: pg.Pool | pg.Client,
  opts: {
    days?: number;
    mediaWarnMb?: number;
    includeSynthetic?: boolean;
    /** Replaces individual §6 assumption rates. See ops/cost-per-user.ts. */
    costPrices?: Partial<CostUnitPrices>;
  } = {},
): Promise<AlphaReport> {
  const days = opts.days ?? 14;
  const mediaWarnMb = opts.mediaWarnMb ?? 1024;

  const events = await db.query<{ event: string; n: string }>(
    `SELECT event, count(*) AS n FROM product_events
     WHERE created_at > now() - ($1 || ' days')::interval
     GROUP BY event ORDER BY n DESC`,
    [days],
  );
  const eventCounts = Object.fromEntries(events.rows.map((r) => [r.event, Number(r.n)]));

  const failedActions = await db.query<{ id: string; result: { error?: string } | null; updated_at: Date }>(
    `SELECT id, result, updated_at FROM actions WHERE status = 'failed'
     ORDER BY updated_at DESC LIMIT 5`,
  );
  const failedActionCount = await db.query(
    `SELECT count(*) AS n FROM actions WHERE status = 'failed'`,
  );

  const totals = await db.query<{ users: string; moments: string; tasks: string }>(
    `SELECT (SELECT count(*) FROM users) AS users,
            (SELECT count(*) FROM context_moments) AS moments,
            (SELECT count(*) FROM tasks) AS tasks`,
  );
  const media = await db.query<{ objects: string; bytes: string }>(
    `SELECT count(*) AS objects,
            coalesce(sum(bytes),0) + coalesce(sum(thumb_bytes),0) AS bytes
     FROM moment_media`,
  );
  const pendingDeletes = await db.query(`SELECT count(*) AS n FROM media_delete_queue`);
  const providers = await db.query<{ provider: string; n: string }>(
    `SELECT provider, count(*) AS n FROM enrichment_versions GROUP BY provider`,
  );
  const feedback = await db.query<{
    id: string;
    category: string;
    status: string;
    created_at: Date;
    message: string;
  }>(
    `SELECT id, category, status, created_at, message FROM alpha_feedback
     ORDER BY created_at DESC LIMIT 20`,
  );
  const feedbackByCategory = await db.query<{ category: string; n: string }>(
    `SELECT category, count(*) AS n FROM alpha_feedback GROUP BY category`,
  );

  const [alphaBar, habitWeek4, liveBar, onboarding] = await Promise.all([
    computeAlphaBar(db, { days, includeSynthetic: opts.includeSynthetic ?? false }),
    computeHabitWeek4(db, { includeSynthetic: opts.includeSynthetic ?? false }),
    computeLiveBar(db, { days, includeSynthetic: opts.includeSynthetic ?? false }),
    computeOnboarding(db, { days, includeSynthetic: opts.includeSynthetic ?? false }),
  ]);

  const asrQuality = await computeAsrQuality(db, {
    days,
    includeSynthetic: opts.includeSynthetic ?? false,
  });

  const mediaBytes = Number(media.rows[0]!.bytes);
  const pending = Number(pendingDeletes.rows[0]!.n);
  const failed = Number(failedActionCount.rows[0]!.n);

  const warnings: string[] = [];
  if (mediaBytes > mediaWarnMb * 1024 * 1024) {
    warnings.push(`media storage above ${mediaWarnMb}MB threshold`);
  }
  if (pending > 0) warnings.push(`${pending} pending media delete(s) — run media:cleanup -- --delete`);
  if (failed > 0) warnings.push(`${failed} failed action(s) — see recent_failed_actions`);
  if ((eventCounts["capture_failed"] ?? 0) > 0) {
    warnings.push(`${eventCounts["capture_failed"]} failed capture(s) in the last ${days}d`);
  }
  const newFeedback = feedback.rows.filter((f) => f.status === "new").length;
  if (newFeedback > 0) warnings.push(`${newFeedback} untriaged feedback item(s)`);
  // M14: privacy concerns are incidents, not feedback — triage FIRST.
  const privacyCount = Number(
    feedbackByCategory.rows.find((r) => r.category === "privacy")?.n ?? 0,
  );
  if (privacyCount > 0) {
    warnings.push(
      `${privacyCount} PRIVACY concern(s) reported — triage before anything else`,
    );
  }

  const costPerUser = await computeCostPerUser(db, {
    days,
    includeSynthetic: opts.includeSynthetic ?? false,
    prices: opts.costPrices,
  });

  return {
    window_days: days,
    events: eventCounts,
    friction: {
      captures_failed: eventCounts["capture_failed"] ?? 0,
      enrichments_failed: eventCounts["enrichment_failed"] ?? 0,
      transcriptions_failed: eventCounts["transcription_failed"] ?? 0,
      failed_actions: failed,
      recent_failed_actions: failedActions.rows.map((r) => ({
        id: r.id,
        reason: (r.result?.error ?? "unknown").slice(0, 120),
        at: r.updated_at.toISOString(),
      })),
    },
    usage: {
      users: Number(totals.rows[0]!.users),
      moments: Number(totals.rows[0]!.moments),
      tasks: Number(totals.rows[0]!.tasks),
      enrichment_versions_by_provider: Object.fromEntries(
        providers.rows.map((r) => [r.provider, Number(r.n)]),
      ),
      live_questions: eventCounts["live_question_asked"] ?? 0,
      media_objects: Number(media.rows[0]!.objects),
      media_bytes: mediaBytes,
      pending_media_deletes: pending,
    },
    feedback: feedback.rows.map((f) => ({
      id: f.id,
      category: f.category,
      status: f.status,
      created_at: f.created_at.toISOString(),
      excerpt: f.message.replace(/\s+/g, " ").slice(0, 160),
    })),
    feedback_by_category: Object.fromEntries(
      feedbackByCategory.rows.map((r) => [r.category, Number(r.n)]),
    ),
    alpha_bar: alphaBar,
    habit_week4: habitWeek4,
    live_bar: liveBar,
    onboarding,
    asr_quality: asrQuality,
    warnings,
    generated_at: new Date().toISOString(),
    cost_per_user: costPerUser,
  };
}
