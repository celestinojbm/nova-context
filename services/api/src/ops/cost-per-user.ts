import { LIVE_LIMITS } from "@nova/schema";
import type pg from "pg";

/**
 * Horizon-2 cost risk (docs/ROADMAP.md): "Cloud costs per user surprise us.
 * Mitigate: per-user cost dashboard from day 1."
 *
 * Estimates USD per user from rows the alpha already writes. Nothing new is
 * stored, and nothing here is an invoice: token counts and ASR duration are
 * not recorded, so each meter uses the unit sketch in
 * docs/BUSINESS_MODEL.md §6. Where §6 gives a range, the default is the
 * midpoint. Every default is an assumption — override `prices` (or
 * `ops:report -- --cost-prices=…`) when a real rate replaces it.
 *
 * Two layers, same split as the alpha bar:
 *   - `collectCostUsage` is the SQL;
 *   - `evaluateCostPerUser` turns counts into USD, percentiles and the top
 *     list, with no database.
 *
 * Population matches the alpha bar: non-deleted users, excluding synthetic
 * accounts (`*@alpha.local`, `*@nova-validate.invalid`, `dev@nova.local`)
 * unless `includeSynthetic` is set. The report carries user ids only — no
 * email, no captured content.
 *
 * Meters (windowed, except storage):
 *   - ASR: `audit_log` event `transcription`. One row = one ~10s utterance
 *     (§6 ~$0.001). `audio_bytes` is reported and not priced: §6 has no
 *     per-byte rate, and duration is not stored.
 *   - LLM enrichment: `enrichment_versions` with provider `llm`. One row =
 *     one vision+reasoning call (midpoint of §6 $0.005–$0.015). `heuristic`
 *     is local and priced at $0. Re-runs count: each version is a call.
 *   - Embeddings: rows in `embeddings` (the cloud 1536-dim table) whose
 *     model is not a known local id. §6 ~$0.0005. `memory_item_embeddings`
 *     are the local Xenova model and are not read.
 *   - Overhead: `instant_capture` moments. §6 ~$0.001 queue/compute/db.
 *     Live saves are not given this line; their cost is the session meter.
 *   - Live: the greater of (saved `live_context` duration at the §6 30-min
 *     rate) and (recorded `live.qa` calls at the vision midpoint). §6's
 *     session price already includes answers, so the two are not added.
 *     Duration is capped at the product session cap per moment. Unsaved
 *     sessions have no duration (the client event does not send one); their
 *     recorded Q&A still counts.
 *   - Storage: current `moment_media` bytes + thumb_bytes, prorated to the
 *     window as days/30 of a month at §6 ~$0.40/GB-month (1 GB = 1e9 bytes).
 *     It is the footprint still stored, not bytes written during the window.
 *
 * Percentiles include users whose estimate is $0, so an idle alpha sits
 * near 0 and a heavy user shows up in the tail. USD is rounded to the
 * nearest micro-dollar (1e-6).
 */

export const COST_PRICE_SOURCE = "docs/BUSINESS_MODEL.md §6";

/** Product cap (packages/schema live limits). A corrupt duration cannot bill more. */
export const LIVE_SESSION_CAP_MS = LIVE_LIMITS.sessionMaxMs;

const MICRO = 1_000_000;
const SESSION_MS = 30 * 60 * 1000;
const BYTES_PER_GB = 1_000_000_000;

export interface CostUnitPrices {
  /** One recorded transcription ≈ one ~10s utterance. §6 "~$0.001". */
  asr_per_call_usd: number;
  /** Midpoint of §6 "$0.005–$0.015" per vision+reasoning call. */
  llm_enrichment_usd: number;
  /** §6 "~$0.0005" per cloud embedding row. */
  embedding_usd: number;
  /** §6 "~$0.001" queue/compute/db per instant capture. */
  overhead_per_capture_usd: number;
  /** Midpoint of §6 "$0.30–$0.80" per 30-minute live session. */
  live_session_per_30min_usd: number;
  /**
   * §6 has no per-question price. A live Q&A is one vision call, so the
   * default reuses the enrichment midpoint. Used only when it exceeds the
   * saved-session bundle for that user.
   */
  live_qa_per_call_usd: number;
  /** §6 "~$0.40/GB-month" blended storage. */
  storage_usd_per_gb_month: number;
}

export const ASSUMED_UNIT_PRICES: CostUnitPrices = {
  asr_per_call_usd: 0.001,
  llm_enrichment_usd: 0.01,
  embedding_usd: 0.0005,
  overhead_per_capture_usd: 0.001,
  live_session_per_30min_usd: 0.55,
  live_qa_per_call_usd: 0.01,
  storage_usd_per_gb_month: 0.4,
};

export const COST_PRICE_KEYS = Object.keys(ASSUMED_UNIT_PRICES) as (keyof CostUnitPrices)[];

/** Stable text the JSON report repeats, so an operator does not need the source. */
export const COST_ASSUMPTIONS = [
  "Unit prices are assumptions from docs/BUSINESS_MODEL.md §6, not vendor invoices. A range uses its midpoint.",
  "Token counts and ASR duration are not stored. One transcription audit row is one ~10s utterance; one provider=llm enrichment row is one vision call. audio_bytes is reported and not priced.",
  "Live USD is the greater of saved-session duration at the §6 30-minute rate and recorded live.qa calls. A saved session is not also billed per answer. Duration is capped at 30 minutes per moment.",
  "embeddings rows are priced unless the model is local (Xenova/, MiniLM, multilingual-e5, paraphrase-multilingual). memory_item_embeddings are local and omitted. An unknown model is priced at the cloud rate.",
  "Storage is the current moment_media footprint (bytes + thumb_bytes), prorated by window_days/30. 1 GB = 1e9 bytes. It is not bytes ingested during the window.",
  "Overhead applies to instant_capture moments only. Heuristic enrichment is $0.",
] as const;

export interface UserCostUsage {
  user_id: string;
  asr_calls: number;
  asr_audio_bytes: number;
  llm_calls: number;
  embedding_rows: number;
  instant_captures: number;
  live_sessions: number;
  /** Sum of per-moment durations, each already capped at LIVE_SESSION_CAP_MS. */
  live_duration_ms: number;
  live_qa_calls: number;
  media_bytes: number;
}

export interface CostComponentUsd {
  asr: number;
  llm_enrichment: number;
  embeddings: number;
  overhead: number;
  live: number;
  storage: number;
}

export interface CostPerUser {
  window_days: number;
  currency: "USD";
  prices: CostUnitPrices;
  /** Always true: the table is a sketch, even after an override. */
  prices_are_assumptions: true;
  source: typeof COST_PRICE_SOURCE;
  assumptions: readonly string[];
  population: {
    users: number;
    users_with_cost: number;
    include_synthetic: boolean;
  };
  total_usd: number;
  per_user_usd: {
    p50: number | null;
    p75: number | null;
    p95: number | null;
    max: number | null;
  };
  components: {
    asr: { calls: number; audio_bytes: number; usd: number };
    llm_enrichment: { calls: number; usd: number };
    embeddings: { rows: number; usd: number };
    overhead: { captures: number; usd: number };
    live: { saved_sessions: number; duration_ms: number; qa_calls: number; usd: number };
    storage: { bytes: number; usd: number };
  };
  top_users: Array<{ user_id: string; estimated_usd: number; usd: CostComponentUsd }>;
}

export interface CostPerUserOptions {
  days?: number;
  /** Reference time; defaults to the database's now(). */
  now?: Date;
  /** Include ops:smoke / dev-seed accounts (default false). */
  includeSynthetic?: boolean;
  /** Restrict the population to these users (tests). */
  userIds?: string[];
  /** Replaces individual default rates. Unknown keys are rejected. */
  prices?: Partial<CostUnitPrices>;
  /** How many users to list, highest cost first (default 10). */
  top?: number;
}

const num = (v: number | string | null | undefined): number => (v == null ? 0 : Number(v));

export function assertPositiveDays(days: number): number {
  if (!Number.isInteger(days) || days < 1) throw new Error("days must be a positive integer");
  return days;
}

export function assertTop(top: number): number {
  if (!Number.isInteger(top) || top < 1) throw new Error("top must be a positive integer");
  return top;
}

/** `--cost-prices=` on ops:report. Rejects unknown keys and non-rates. */
export function parseCostPrices(json: string): Partial<CostUnitPrices> {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("cost-prices must be JSON");
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("cost-prices must be a JSON object");
  }
  const out: Partial<CostUnitPrices> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!COST_PRICE_KEYS.includes(key as keyof CostUnitPrices)) {
      throw new Error(`unknown cost price: ${key}`);
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`cost price ${key} must be a non-negative finite number`);
    }
    out[key as keyof CostUnitPrices] = value;
  }
  return out;
}

export function resolveCostPrices(override?: Partial<CostUnitPrices>): CostUnitPrices {
  const prices: CostUnitPrices = { ...ASSUMED_UNIT_PRICES, ...override };
  for (const key of COST_PRICE_KEYS) {
    const value = prices[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`cost price ${key} must be a non-negative finite number`);
    }
  }
  return prices;
}

/** Linear interpolation, same definition as Postgres `percentile_cont`. */
export function percentileCont(sortedAsc: readonly number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  if (p < 0 || p > 1) throw new Error("percentile out of range");
  if (sortedAsc.length === 1) return sortedAsc[0] ?? null;
  const rank = (sortedAsc.length - 1) * p;
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const low = sortedAsc[lo];
  const high = sortedAsc[hi];
  if (low === undefined || high === undefined) return null;
  if (lo === hi) return low;
  const weight = rank - lo;
  return low * (1 - weight) + high * weight;
}

interface PricedMicros {
  asr: number;
  llm_enrichment: number;
  embeddings: number;
  overhead: number;
  live: number;
  storage: number;
}

interface PricedUser {
  user_id: string;
  total: number;
  micros: PricedMicros;
  usd: CostComponentUsd;
  usage: UserCostUsage;
}

function priceOne(usage: UserCostUsage, prices: CostUnitPrices, days: number): PricedUser {
  // Multiply in USD and round each line once. Rounding the unit price to
  // micro-dollars first turned a real sub-micro rate (an embedding at
  // $0.02/1M tokens) into $0, and 1.5 micro into 2.
  const asr = micro(usage.asr_calls * prices.asr_per_call_usd);
  const llm = micro(usage.llm_calls * prices.llm_enrichment_usd);
  const embeddings = micro(usage.embedding_rows * prices.embedding_usd);
  const overhead = micro(usage.instant_captures * prices.overhead_per_capture_usd);
  const bundle = micro((usage.live_duration_ms / SESSION_MS) * prices.live_session_per_30min_usd);
  const qa = micro(usage.live_qa_calls * prices.live_qa_per_call_usd);
  const live = Math.max(bundle, qa);
  const storage = micro(
    (usage.media_bytes / BYTES_PER_GB) * prices.storage_usd_per_gb_month * (days / 30),
  );
  const micros: PricedMicros = { asr, llm_enrichment: llm, embeddings, overhead, live, storage };
  return {
    user_id: usage.user_id,
    total: asr + llm + embeddings + overhead + live + storage,
    micros,
    usd: {
      asr: fromMicro(asr),
      llm_enrichment: fromMicro(llm),
      embeddings: fromMicro(embeddings),
      overhead: fromMicro(overhead),
      live: fromMicro(live),
      storage: fromMicro(storage),
    },
    usage,
  };
}

function micro(usd: number): number {
  return Math.round(usd * MICRO);
}

function fromMicro(microUnits: number): number {
  return microUnits / MICRO;
}

/** Pure: per-user counts → the report block. */
export function evaluateCostPerUser(
  usage: readonly UserCostUsage[],
  opts: { days: number; prices?: Partial<CostUnitPrices>; includeSynthetic?: boolean; top?: number },
): CostPerUser {
  const days = assertPositiveDays(opts.days);
  const top = assertTop(opts.top ?? 10);
  const prices = resolveCostPrices(opts.prices);
  const priced = usage.map((row) => priceOne(row, prices, days));
  const totals = priced.map((row) => row.total).sort((a, b) => a - b);
  const sum = (pick: (row: PricedUser) => number) => priced.reduce((acc, row) => acc + pick(row), 0);
  const percentile = (p: number): number | null => {
    const value = percentileCont(totals, p);
    return value === null ? null : fromMicro(Math.round(value));
  };
  const topUsers = [...priced]
    .filter((row) => row.total > 0)
    .sort((a, b) => b.total - a.total || a.user_id.localeCompare(b.user_id))
    .slice(0, top)
    .map((row) => ({
      user_id: row.user_id,
      estimated_usd: fromMicro(row.total),
      usd: row.usd,
    }));

  return {
    window_days: days,
    currency: "USD",
    prices,
    prices_are_assumptions: true,
    source: COST_PRICE_SOURCE,
    assumptions: COST_ASSUMPTIONS,
    population: {
      users: priced.length,
      users_with_cost: priced.filter((row) => row.total > 0).length,
      include_synthetic: opts.includeSynthetic ?? false,
    },
    total_usd: fromMicro(sum((row) => row.total)),
    per_user_usd: {
      p50: percentile(0.5),
      p75: percentile(0.75),
      p95: percentile(0.95),
      max: totals.length === 0 ? null : fromMicro(totals[totals.length - 1]!),
    },
    components: {
      asr: {
        calls: sum((row) => row.usage.asr_calls),
        audio_bytes: sum((row) => row.usage.asr_audio_bytes),
        usd: fromMicro(sum((row) => row.micros.asr)),
      },
      llm_enrichment: {
        calls: sum((row) => row.usage.llm_calls),
        usd: fromMicro(sum((row) => row.micros.llm_enrichment)),
      },
      embeddings: {
        rows: sum((row) => row.usage.embedding_rows),
        usd: fromMicro(sum((row) => row.micros.embeddings)),
      },
      overhead: {
        captures: sum((row) => row.usage.instant_captures),
        usd: fromMicro(sum((row) => row.micros.overhead)),
      },
      live: {
        saved_sessions: sum((row) => row.usage.live_sessions),
        duration_ms: sum((row) => row.usage.live_duration_ms),
        qa_calls: sum((row) => row.usage.live_qa_calls),
        usd: fromMicro(sum((row) => row.micros.live)),
      },
      storage: {
        bytes: sum((row) => row.usage.media_bytes),
        usd: fromMicro(sum((row) => row.micros.storage)),
      },
    },
    top_users: topUsers,
  };
}

interface UsageRow {
  user_id: string;
  asr_calls: number | string;
  asr_audio_bytes: number | string;
  llm_calls: number | string;
  embedding_rows: number | string;
  instant_captures: number | string;
  live_sessions: number | string;
  live_duration_ms: number | string;
  live_qa_calls: number | string;
  media_bytes: number | string;
}

/**
 * Same synthetic predicate as ops/alpha-bar.ts. Duplicated so this file does
 * not import the alpha bar (that module moves in other Horizon-2 work).
 */
const POPULATION_SQL = `
  WITH ref AS (SELECT coalesce($1::timestamptz, now()) AS as_of),
  bounds AS (
    SELECT as_of, as_of - make_interval(days => $2::int) AS start_at FROM ref
  ),
  pop AS (
    SELECT u.id FROM users u
    WHERE u.deleted_at IS NULL
      AND ($4::uuid[] IS NULL OR u.id = ANY($4::uuid[]))
      AND ($3::boolean OR (
        u.email NOT LIKE '%@alpha.local'
        AND u.email NOT LIKE '%@nova-validate.invalid'
        AND u.email <> 'dev@nova.local'
      ))
  ),
  asr AS (
    SELECT a.user_id,
           count(*)::int AS calls,
           coalesce(sum(
             CASE WHEN (a.detail->>'audio_bytes') ~ '^[0-9]+$'
                  THEN (a.detail->>'audio_bytes')::numeric ELSE 0 END
           ), 0)::float8 AS audio_bytes
    FROM audit_log a
    JOIN pop ON pop.id = a.user_id
    CROSS JOIN bounds
    WHERE a.event_type = 'transcription'
      AND a.created_at > bounds.start_at
      AND a.created_at <= bounds.as_of
    GROUP BY a.user_id
  ),
  llm AS (
    SELECT e.user_id, count(*)::int AS calls
    FROM enrichment_versions e
    JOIN pop ON pop.id = e.user_id
    CROSS JOIN bounds
    WHERE e.provider = 'llm'
      AND e.created_at > bounds.start_at
      AND e.created_at <= bounds.as_of
    GROUP BY e.user_id
  ),
  emb AS (
    SELECT e.user_id, count(*)::int AS embedding_rows
    FROM embeddings e
    JOIN pop ON pop.id = e.user_id
    CROSS JOIN bounds
    WHERE e.created_at > bounds.start_at
      AND e.created_at <= bounds.as_of
      AND e.model NOT LIKE 'Xenova/%'
      AND e.model NOT ILIKE '%minilm%'
      AND e.model NOT ILIKE '%multilingual-e5%'
      AND e.model NOT ILIKE '%paraphrase-multilingual%'
    GROUP BY e.user_id
  ),
  caps AS (
    SELECT m.user_id, count(*)::int AS captures
    FROM context_moments m
    JOIN pop ON pop.id = m.user_id
    CROSS JOIN bounds
    WHERE m.source_mode = 'instant_capture'
      AND m.created_at > bounds.start_at
      AND m.created_at <= bounds.as_of
    GROUP BY m.user_id
  ),
  live AS (
    SELECT m.user_id,
           count(*)::int AS sessions,
           coalesce(sum(least(
             $5::numeric,
             CASE WHEN (m.payload->'live_session'->>'duration_ms') ~ '^[0-9]+$'
                  THEN (m.payload->'live_session'->>'duration_ms')::numeric
                  ELSE 0 END
           )), 0)::float8 AS duration_ms
    FROM context_moments m
    JOIN pop ON pop.id = m.user_id
    CROSS JOIN bounds
    WHERE m.source_mode = 'live_context'
      AND m.created_at > bounds.start_at
      AND m.created_at <= bounds.as_of
    GROUP BY m.user_id
  ),
  qa AS (
    SELECT a.user_id, count(*)::int AS calls
    FROM audit_log a
    JOIN pop ON pop.id = a.user_id
    CROSS JOIN bounds
    WHERE a.event_type = 'live.qa'
      AND a.created_at > bounds.start_at
      AND a.created_at <= bounds.as_of
    GROUP BY a.user_id
  ),
  media AS (
    SELECT mm.user_id,
           coalesce(sum(coalesce(mm.bytes, 0) + coalesce(mm.thumb_bytes, 0)), 0)::float8 AS bytes
    FROM moment_media mm
    JOIN pop ON pop.id = mm.user_id
    GROUP BY mm.user_id
  )
  SELECT pop.id AS user_id,
         coalesce(asr.calls, 0) AS asr_calls,
         coalesce(asr.audio_bytes, 0) AS asr_audio_bytes,
         coalesce(llm.calls, 0) AS llm_calls,
         coalesce(emb.embedding_rows, 0) AS embedding_rows,
         coalesce(caps.captures, 0) AS instant_captures,
         coalesce(live.sessions, 0) AS live_sessions,
         coalesce(live.duration_ms, 0) AS live_duration_ms,
         coalesce(qa.calls, 0) AS live_qa_calls,
         coalesce(media.bytes, 0) AS media_bytes
  FROM pop
  LEFT JOIN asr ON asr.user_id = pop.id
  LEFT JOIN llm ON llm.user_id = pop.id
  LEFT JOIN emb ON emb.user_id = pop.id
  LEFT JOIN caps ON caps.user_id = pop.id
  LEFT JOIN live ON live.user_id = pop.id
  LEFT JOIN qa ON qa.user_id = pop.id
  LEFT JOIN media ON media.user_id = pop.id
`;

export async function collectCostUsage(
  db: pg.Pool | pg.Client,
  opts: CostPerUserOptions = {},
): Promise<UserCostUsage[]> {
  const days = assertPositiveDays(opts.days ?? 14);
  const { rows } = await db.query<UsageRow>(POPULATION_SQL, [
    opts.now ?? null,
    days,
    opts.includeSynthetic ?? false,
    opts.userIds ?? null,
    LIVE_SESSION_CAP_MS,
  ]);
  return rows.map((row) => ({
    user_id: row.user_id,
    asr_calls: num(row.asr_calls),
    asr_audio_bytes: num(row.asr_audio_bytes),
    llm_calls: num(row.llm_calls),
    embedding_rows: num(row.embedding_rows),
    instant_captures: num(row.instant_captures),
    live_sessions: num(row.live_sessions),
    live_duration_ms: num(row.live_duration_ms),
    live_qa_calls: num(row.live_qa_calls),
    media_bytes: num(row.media_bytes),
  }));
}

export async function computeCostPerUser(
  db: pg.Pool | pg.Client,
  opts: CostPerUserOptions = {},
): Promise<CostPerUser> {
  const days = assertPositiveDays(opts.days ?? 14);
  assertTop(opts.top ?? 10);
  resolveCostPrices(opts.prices);
  const usage = await collectCostUsage(db, { ...opts, days });
  return evaluateCostPerUser(usage, {
    days,
    prices: opts.prices,
    includeSynthetic: opts.includeSynthetic ?? false,
    top: opts.top,
  });
}
