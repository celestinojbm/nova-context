/**
 * Session summary for Live Context Mode (docs/MVP_SCOPE.md §3 point 13;
 * docs/CONTEXT_BUFFER.md §5, §6; docs/PRODUCT_VISION.md, Live Context).
 *
 * Pure and deterministic. It does not touch chrome.*, the side panel, the
 * network, timers, or the wall clock. The side panel shows it only behind
 * the LIVE_FREEZE_AND_SUMMARY flag (utils/flags.ts, off by default); with
 * the flag off an ended session is discarded with no summary.
 *
 * When it runs. After an explicit end (button or the 30-minute cap) the
 * caller has already torn capture down and purged the ring. This module
 * builds the summary from facts the caller still holds: duration, why the
 * session ended, bounded counters, and page metadata if any. It never
 * receives frames, image bytes, transcript text, or answer text, and it
 * never keeps those if a caller attaches them anyway.
 *
 * Privacy. G2 and G3: unpromoted buffer contents die with the purge.
 * Promotion ("save this", ring-promotion.ts) is the only path from the
 * buffer into memory. A purged buffer cannot be reconstructed from this
 * summary. Panic ("Nova forget") offers nothing to save and keeps no page
 * metadata: the user asked for the session to be forgotten, not filed.
 *
 * Save. The summary offers an explicit save. The action produces a local
 * record of the aggregates only when the user confirms. It does not build
 * a Context Moment request: `liveSessionMetaSchema` requires the Q&A text
 * this summary refuses to retain, and inventing a new endpoint or schema
 * is out of scope. utils/session-summaries.ts keeps the confirmed record in
 * extension storage.
 *
 * Strings. Page fields are trimmed, repaired if they contain a lone UTF-16
 * surrogate, cut without splitting a surrogate pair, and copied with
 * structuredClone so a short title sliced from a large page cannot pin
 * that page in V8.
 */

import { CONTEXT_RING } from "./context-ring.js";
import { LIVE_SESSION, type StopReason } from "./live-session.js";

/** Same 30-minute hard cap as the ring, the session machine, and LIVE_LIMITS. */
const SESSION_MAX_MS = LIVE_SESSION.maxMs;

export const LIVE_SESSION_SUMMARY = {
  sessionMaxMs: SESSION_MAX_MS,
  /** 30 min at 1 fps: one kept frame per second, the sampler's ceiling. */
  maxFrames: Math.ceil(SESSION_MAX_MS / CONTEXT_RING.frameIntervalMs),
  /** Every second of the session filled to the ring's per-slot segment cap. */
  maxTranscriptSegments:
    CONTEXT_RING.maxSegmentsPerSlot * Math.ceil(SESSION_MAX_MS / CONTEXT_RING.frameIntervalMs),
  /**
   * Questions answered across the session. The live buffer only keeps the
   * last LIVE_LIMITS.maxQaExchanges; the summary counts the whole session,
   * so the bound is wider than that window and still finite.
   */
  maxQuestionsAnswered: 1_000,
  /** "Save this" promotions across the session. Same finite bound. */
  maxPromotions: 1_000,
  maxAppChars: CONTEXT_RING.maxAppChars,
  maxUrlChars: CONTEXT_RING.maxMetaFieldChars,
  /** API title cap, tighter than the ring's 4096, so a later save can fit. */
  maxTitleChars: 1_024,
} as const;

/** Same reasons live-session.ts records. The cap is "limit", not "manual". */
export type LiveSessionEndReason = StopReason;

export const LIVE_SESSION_END_REASONS = [
  "manual",
  "limit",
  "surface_close",
  "screen_lock",
  "inactivity",
  "panic",
  "indicator_failure",
] as const satisfies readonly LiveSessionEndReason[];

/**
 * Compile-time check: every StopReason is listed above. A reason added to
 * live-session.ts and missing here fails typecheck instead of being thrown
 * as "unknown end reason" at runtime.
 */
type UnlistedEndReason = Exclude<LiveSessionEndReason, (typeof LIVE_SESSION_END_REASONS)[number]>;
const allEndReasonsListed: [UnlistedEndReason] extends [never] ? true : UnlistedEndReason = true;
void allEndReasonsListed;

export interface LiveSessionSummaryCounters {
  frames: number;
  transcriptSegments: number;
  questionsAnswered: number;
  promotions: number;
}

export interface LiveSessionPageMeta {
  app?: string;
  url?: string;
  title?: string;
}

/**
 * Facts the caller already has when the session has ended. Extra fields
 * (frames, transcript, answers, bytes) are ignored: the summary never
 * copies them.
 */
export interface LiveSessionSummaryInput {
  /** Elapsed session time in ms. Clamped to the 30-minute cap. */
  durationMs: number;
  endReason: LiveSessionEndReason;
  counters: LiveSessionSummaryCounters;
  page?: LiveSessionPageMeta | null;
  /**
   * Must be true. The summary is shown after the purge; building one while
   * the buffer still holds data would pretend the session had ended.
   */
  bufferPurged: boolean;
}

export interface LiveSessionSummaryPage {
  app: string;
  url?: string;
  title?: string;
}

export interface LiveSessionSummary {
  durationMs: number;
  endReason: LiveSessionEndReason;
  counters: LiveSessionSummaryCounters;
  /** Null when missing, or always null after panic. */
  page: LiveSessionSummaryPage | null;
  /** Always true: the summary is only built after the purge. */
  bufferPurged: true;
  /** The purged buffer cannot be rebuilt from these aggregates. */
  reconstructable: false;
  /** False after panic. True otherwise: the user may confirm a save. */
  saveOffered: boolean;
}

export type LiveSessionSummaryBuildRejectReason = "buffer_not_purged";

export type LiveSessionSummaryBuildResult =
  | { ok: true; summary: LiveSessionSummary }
  | { ok: false; reason: LiveSessionSummaryBuildRejectReason };

export type LiveSessionSummarySaveRejectReason = "not_confirmed" | "panic" | "save_not_offered";

/**
 * Local record of the summary the user confirmed. Aggregates and bounded
 * page metadata only. Not a Context Moment request.
 */
export interface LiveSessionSummarySaveRecord {
  kind: "live_session_summary";
  durationMs: number;
  endReason: LiveSessionEndReason;
  counters: LiveSessionSummaryCounters;
  page: LiveSessionSummaryPage | null;
}

export type LiveSessionSummarySaveResult =
  | { ok: true; record: LiveSessionSummarySaveRecord }
  | { ok: false; reason: LiveSessionSummarySaveRejectReason };

export type LiveSessionSummaryReconstructResult = {
  ok: false;
  reason: "purged";
};

/**
 * A flat copy of `s` that shares no memory with the caller's string.
 * structuredClone writes the code units into a new string, so a view into
 * a larger parent cannot pin that parent.
 */
function ownedString(s: string): string {
  return structuredClone(s);
}

/**
 * Lone UTF-16 surrogates become U+FFFD. A later jsonb write would reject
 * the `\ud83d`-style escape JSON.stringify emits for a lone surrogate.
 */
function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/** At most `max` UTF-16 units, never cutting a surrogate pair in half. */
function bounded(raw: string, max: number): string {
  const s = wellFormed(raw);
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

function isEndReason(value: unknown): value is LiveSessionEndReason {
  return typeof value === "string" && (LIVE_SESSION_END_REASONS as readonly string[]).includes(value);
}

function clampCount(value: unknown, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
  return Math.min(value, max);
}

function clampDuration(durationMs: unknown): number {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) {
    throw new TypeError("durationMs must be a finite number");
  }
  if (durationMs < 0) {
    throw new RangeError("durationMs must be >= 0");
  }
  return Math.min(durationMs, LIVE_SESSION_SUMMARY.sessionMaxMs);
}

function copyCounters(counters: LiveSessionSummaryCounters): LiveSessionSummaryCounters {
  if (counters === null || typeof counters !== "object") {
    throw new TypeError("counters must be an object");
  }
  return {
    frames: clampCount(counters.frames, LIVE_SESSION_SUMMARY.maxFrames, "frames"),
    transcriptSegments: clampCount(
      counters.transcriptSegments,
      LIVE_SESSION_SUMMARY.maxTranscriptSegments,
      "transcriptSegments",
    ),
    questionsAnswered: clampCount(
      counters.questionsAnswered,
      LIVE_SESSION_SUMMARY.maxQuestionsAnswered,
      "questionsAnswered",
    ),
    promotions: clampCount(counters.promotions, LIVE_SESSION_SUMMARY.maxPromotions, "promotions"),
  };
}

/**
 * Trimmed, repaired, bounded, owned. Undefined if missing, empty, or not a
 * string. Overlong text is cut, never dropped: the summary is a handful of
 * fields, not a ring slot, and the cut never splits a surrogate pair.
 */
function metaField(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // A cut can land right after a space: trim again so no field ends in one.
  const cut = bounded(trimmed, maxChars).trimEnd();
  if (!cut) return undefined;
  return ownedString(cut);
}

function copyPage(page: LiveSessionPageMeta | null | undefined): LiveSessionSummaryPage | null {
  if (page == null) return null;
  if (typeof page !== "object") return null;
  const app = metaField(page.app, LIVE_SESSION_SUMMARY.maxAppChars) ?? "browser";
  const url = metaField(page.url, LIVE_SESSION_SUMMARY.maxUrlChars);
  const title = metaField(page.title, LIVE_SESSION_SUMMARY.maxTitleChars);
  return {
    app: ownedString(app),
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
  };
}

function copyPageOrNull(page: LiveSessionSummaryPage | null): LiveSessionSummaryPage | null {
  if (page === null) return null;
  return {
    app: ownedString(page.app),
    ...(page.url !== undefined ? { url: ownedString(page.url) } : {}),
    ...(page.title !== undefined ? { title: ownedString(page.title) } : {}),
  };
}

function saveOfferedFor(reason: LiveSessionEndReason): boolean {
  switch (reason) {
    case "panic":
      return false;
    case "manual":
    case "limit":
    case "surface_close":
    case "screen_lock":
    case "inactivity":
    case "indicator_failure":
      return true;
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

/** A fresh copy that shares no object with `summary`. Not frozen: callers own it. */
function copySummary(summary: LiveSessionSummary): LiveSessionSummary {
  return {
    durationMs: summary.durationMs,
    endReason: summary.endReason,
    counters: { ...summary.counters },
    page: copyPageOrNull(summary.page),
    bufferPurged: true,
    reconstructable: false,
    saveOffered: summary.saveOffered,
  };
}

/**
 * Build the post-purge summary. Throws on programmer errors (bad duration,
 * unknown reason, invalid counters). Refuses if the buffer is not purged.
 */
export function buildLiveSessionSummary(input: LiveSessionSummaryInput): LiveSessionSummaryBuildResult {
  if (input === null || typeof input !== "object") {
    throw new TypeError("input must be an object");
  }
  if (input.bufferPurged !== true) {
    return { ok: false, reason: "buffer_not_purged" };
  }
  if (!isEndReason(input.endReason)) {
    throw new TypeError(`unknown end reason: ${String(input.endReason)}`);
  }

  const durationMs = clampDuration(input.durationMs);
  const counters = copyCounters(input.counters);
  const panic = input.endReason === "panic";
  const page = panic ? null : copyPage(input.page);

  return {
    ok: true,
    summary: copySummary({
      durationMs,
      endReason: input.endReason,
      counters,
      page,
      bufferPurged: true,
      reconstructable: false,
      saveOffered: saveOfferedFor(input.endReason),
    }),
  };
}

/**
 * Explicit save of the summary. Produces a local aggregate record only when
 * `confirmed` is literally true. Panic never saves. Does not read a buffer
 * and does not emit a Context Moment request.
 *
 * The summary is not trusted. It is a plain mutable object and, once wired,
 * will reach this call after crossing a message boundary (side panel ↔
 * background) as JSON. So the record is re-derived through the same checks
 * as build: a known end reason, a duration clamped to the cap, exactly the
 * four bounded counters, and bounded page metadata. Anything else a caller
 * attached after build (transcript text, answers, bytes) is dropped, and
 * invalid values throw like they do in build.
 */
export function saveLiveSessionSummary(
  summary: LiveSessionSummary,
  confirmation: { confirmed: boolean },
): LiveSessionSummarySaveResult {
  if (summary === null || typeof summary !== "object") {
    throw new TypeError("summary must be an object");
  }
  if (summary.endReason === "panic") {
    return { ok: false, reason: "panic" };
  }
  if (summary.saveOffered !== true) {
    return { ok: false, reason: "save_not_offered" };
  }
  if (confirmation?.confirmed !== true) {
    return { ok: false, reason: "not_confirmed" };
  }
  if (!isEndReason(summary.endReason)) {
    throw new TypeError(`unknown end reason: ${String(summary.endReason)}`);
  }
  return {
    ok: true,
    record: {
      kind: "live_session_summary",
      durationMs: clampDuration(summary.durationMs),
      endReason: summary.endReason,
      counters: copyCounters(summary.counters),
      page: copyPage(summary.page),
    },
  };
}

/**
 * The purged buffer cannot be reconstructed from a summary. Always refuses.
 * There is deliberately no restore path (CONTEXT_BUFFER.md §6).
 */
export function reconstructBufferFromSummary(
  _summary: LiveSessionSummary,
): LiveSessionSummaryReconstructResult {
  return { ok: false, reason: "purged" };
}
