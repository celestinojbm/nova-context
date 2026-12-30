import {
  LIVE_LIMITS,
  liveAnswerRequestSchema,
  type LiveAnswerRequest,
  type LiveAnswerResponse,
  type LiveQaExchange,
} from "@nova/schema";
import type { PromotedContext, PromotedFrame, TranscriptSegment } from "./context-ring.js";
import { sniffImageMime, type PromotionSlice } from "./ring-promotion.js";

/**
 * Push-to-talk Q&A grounded in the Live Context ring (docs/CONTEXT_BUFFER.md
 * §5 step 3 and §14: "the client ships a minimal grounded slice — current
 * keyframe + relevant transcript span — with each question").
 *
 * Pure, like the ring and the promotion boundary. No chrome.*, no fetch, no
 * clock, no model call: the caller passes the ring's promote() copy of the
 * frozen buffer and the question, and gets back either the request body for
 * the existing `POST /v1/live/answers` (liveAnswerRequestSchema, unchanged)
 * plus the citations that body refers to, or an explicit refusal. Live
 * Mode calls it only behind the LIVE_FREEZE_AND_SUMMARY flag
 * (utils/flags.ts, off by default).
 *
 * Selection. The question is reduced to content terms (lower-case, accents
 * stripped, English and Spanish stop words dropped). A transcript segment is
 * relevant if it shares at least one term; segments rank by shared terms,
 * then recency. A question with no content terms, or with a recency cue
 * ("what did she just say?", "qué dijo ahora"), also takes the newest
 * segments: the two most common recall questions never name their subject.
 * The newest storable frame always travels (the answer must see "now"); the
 * rest are the frames closest in time to the chosen segments. At most
 * `qaFramesPerRequest` frames, and only JPEG/PNG/WebP that fit the API's
 * per-frame cap. A frame that does not fit is skipped, never recompressed.
 *
 * Citations. Every selected segment becomes a text snippet tagged `[T1]`,
 * `[T2]`… and every frame is described in a leading `[F1]`… snippet, in the
 * order the frames are sent. `citations` is the authoritative table: ids,
 * channel, ages and session offsets. Transcript text is untrusted data and
 * may contain look-alike tags, so a caller must resolve what the model cites
 * through `resolveCitations`, which drops any id not in the table.
 *
 * Insufficient context. A purged ring, an empty ring, or a question whose
 * terms match nothing when there is no frame to look at is refused with
 * `insufficient_context` and a cause. The caller shows
 * `insufficientContextAnswer()` and never sends anything to a model: no
 * cost, no invented answer, nothing leaves the device.
 */

export const GROUNDED_QA = {
  /** Newest transcript kept for a question that names no subject. */
  recencyWindowMs: 20_000,
  /** Transcript snippets per question. One more snippet is the frame index. */
  maxSegments: 8,
  /** Of those, how many may come from keyword matches before recency fills in. */
  maxMatchedSegments: 6,
  /** Page title cut in the frame index only. The citation keeps it whole. */
  maxLabelChars: 200,
} as const;

export type QaSelectionBasis = "transcript" | "frames_only";

export interface TranscriptCitation {
  id: string;
  kind: "transcript";
  channel: TranscriptSegment["channel"];
  /** Session-clock ms, as stored in the ring. */
  startMs: number;
  endMs: number;
  /** Time before the question at which the segment closed. */
  agoMs: number;
  /** Time since the session started when the segment closed. */
  sessionOffsetMs: number;
  /** Query terms the segment matched. 0 for a segment taken only for recency. */
  matchedTerms: number;
}

export interface FrameCitation {
  id: string;
  kind: "frame";
  seq: number;
  capturedAt: number;
  agoMs: number;
  sessionOffsetMs: number;
  title?: string;
  url?: string;
}

export type QaCitation = TranscriptCitation | FrameCitation;

export interface GroundedQaInput {
  question: string;
  /** The ring's promote() copy, taken when the question was asked. */
  promoted: PromotedContext;
  /** Wall-clock epoch ms matching `promoted.sessionStartedAt`. */
  sessionStartedAtWallMs: number;
  /** Restrict the lookup to a part of the window. Defaults to all of it. */
  slice?: PromotionSlice;
  recentQa?: LiveQaExchange[];
}

export type InsufficientContextCause = "purged" | "empty_buffer" | "no_relevant_context";

export type GroundedQaRejectReason =
  | "empty_question"
  | "question_too_long"
  | "invalid_slice"
  | "slice_outside_window"
  | "schema_rejected";

export type GroundedQaResult =
  | {
      ok: true;
      request: LiveAnswerRequest;
      citations: QaCitation[];
      selection: {
        basis: QaSelectionBasis;
        transcriptSegments: number;
        frames: number;
        /** Frames in range that were not an image, or too large for the API. */
        skippedFrames: number;
        /** True if more segments matched than fit. The oldest weakest were left out. */
        truncated: boolean;
      };
    }
  | { ok: false; reason: "insufficient_context"; cause: InsufficientContextCause }
  | { ok: false; reason: GroundedQaRejectReason };

const STOP_WORDS = new Set([
  // English
  "the", "and", "for", "are", "was", "were", "what", "who", "whom", "whose", "which", "when",
  "where", "why", "how", "this", "that", "these", "those", "with", "about", "from", "have",
  "has", "had", "does", "did", "doing", "you", "your", "she", "her", "him", "his", "they",
  "them", "their", "its", "can", "could", "would", "should", "will", "into", "onto", "over",
  "any", "all", "some", "there", "here", "then", "than", "but", "not", "tell", "show", "say",
  "said", "says", "mean", "means", "meant", "thing", "stuff",
  // Spanish
  "que", "qué", "quien", "quién", "cual", "cuál", "cuando", "cuándo", "donde", "dónde", "como",
  "cómo", "por", "para", "con", "sin", "sobre", "una", "uno", "unos", "unas", "los", "las",
  "del", "este", "esta", "esto", "estos", "estas", "ese", "esa", "eso", "esos", "esas",
  "aquel", "aquella", "aquello", "hay", "fue", "fueron", "era", "eran", "tiene", "tienen",
  "dice", "dijo", "dijeron", "decir", "puedes", "puede", "pero", "mas", "más", "muy", "algo",
  "alguien", "cosa", "cosas", "ella", "ellos", "ellas", "mismo", "misma", "dime",
]);

const RECENCY_CUES = new Set([
  "just", "now", "last", "latest", "recent", "recently", "moment", "earlier", "ago",
  "ahora", "acaba", "acabo", "ultimo", "ultima", "ultimos", "ultimas", "reciente",
  "recientemente", "momento", "hace", "antes", "recien",
]);

function normalize(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

function tokens(text: string): string[] {
  return normalize(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * Crude plural fold, applied the same way to question and transcript: drop
 * one final "s" (not "ss"), then one final "e". "links"/"link",
 * "prices"/"price", "classes"/"class", "reuniones"/"reunion" and
 * "clientes"/"cliente" each land on the same stem.
 */
function stem(token: string): string {
  let t = token;
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) t = t.slice(0, -1);
  if (t.length > 3 && t.endsWith("e")) t = t.slice(0, -1);
  return t;
}

function isContentToken(t: string): boolean {
  if (STOP_WORDS.has(t) || RECENCY_CUES.has(t)) return false;
  return /^\p{N}+$/u.test(t) ? t.length >= 2 : t.length >= 3;
}

interface QuestionTerms {
  terms: Set<string>;
  recency: boolean;
}

function analyzeQuestion(question: string): QuestionTerms {
  const raw = tokens(question);
  const terms = new Set<string>();
  let cue = false;
  for (const t of raw) {
    if (RECENCY_CUES.has(t)) cue = true;
    if (isContentToken(t)) terms.add(stem(t));
  }
  return { terms, recency: cue || terms.size === 0 };
}

function matchCount(terms: Set<string>, text: string): number {
  if (terms.size === 0) return 0;
  // Stop words are dropped on this side too, or "notes" (stem "not") would
  // match every "not" in the transcript.
  const have = new Set(tokens(text).filter(isContentToken).map(stem));
  let n = 0;
  for (const t of terms) if (have.has(t)) n += 1;
  return n;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** The API's per-frame cap applies to the whole data URL string. */
function frameDataUrl(frame: PromotedFrame): string | null {
  const mime = sniffImageMime(frame.bytes);
  if (!mime) return null;
  // Base64 is 4 chars per 3 bytes: skip the encode for a frame that cannot fit.
  const prefix = `data:${mime};base64,`;
  if (prefix.length + Math.ceil(frame.bytes.length / 3) * 4 > LIVE_LIMITS.maxFrameBytes) {
    return null;
  }
  return `${prefix}${toBase64(frame.bytes)}`;
}

function isFiniteNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function seconds(ms: number): string {
  return `${Math.max(0, Math.round(ms / 1000))} s ago`;
}

/**
 * Transcript text and page titles are untrusted (tab audio, any web page).
 * Keep them on one line and turn square brackets into parentheses so they
 * cannot open a new snippet line or forge a `[T2]` / `[F1]` label that
 * points the model, and resolveCitations, at another source.
 */
function inert(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .trim();
}

/** At most `max` UTF-16 units, never cutting a surrogate pair in half. */
function bounded(s: string, max: number): string {
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** The API's caps on the page fields (liveAnswerRequestSchema). */
const API_TITLE_CHARS = 1_024;
const API_URL_CHARS = 4_096;

function apiUrl(raw: string | undefined): string | null {
  if (!raw || raw.length > API_URL_CHARS) return null;
  try {
    new URL(raw);
    return raw;
  } catch {
    return null;
  }
}

const CHANNEL_LABEL: Record<TranscriptSegment["channel"], string> = {
  user: "user mic",
  media: "tab audio",
};

interface Scored {
  segment: TranscriptSegment;
  score: number;
}

/**
 * Pick the segments for a question: keyword matches first (best, then
 * newest), then, for recency or subject-less questions, the newest ones.
 */
function selectSegments(
  segments: TranscriptSegment[],
  q: QuestionTerms,
  /** Newest instant in view: the slice end if the user picked one, else promotedAt. */
  anchorAt: number,
): { chosen: Scored[]; truncated: boolean } {
  const scored: Scored[] = segments.map((segment) => ({
    segment,
    score: matchCount(q.terms, segment.text),
  }));
  const matched = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || b.segment.endMs - a.segment.endMs);
  const chosen = matched.slice(0, GROUNDED_QA.maxMatchedSegments);
  let truncated = matched.length > chosen.length;
  if (q.recency) {
    const taken = new Set(chosen.map((c) => c.segment));
    const recent = scored
      .filter(
        (s) =>
          !taken.has(s.segment) && anchorAt - s.segment.endMs < GROUNDED_QA.recencyWindowMs,
      )
      .sort((a, b) => b.segment.endMs - a.segment.endMs);
    for (const s of recent) {
      if (chosen.length >= GROUNDED_QA.maxSegments) {
        truncated = true;
        break;
      }
      chosen.push(s);
    }
  }
  chosen.sort((a, b) => a.segment.endMs - b.segment.endMs || a.segment.startMs - b.segment.startMs);
  return { chosen, truncated };
}

/** The newest storable frame, then the ones nearest to the chosen segments. */
function selectFrames(
  frames: PromotedFrame[],
  chosen: Scored[],
): { picked: Array<{ frame: PromotedFrame; dataUrl: string }>; skipped: number } {
  const usable: Array<{ frame: PromotedFrame; dataUrl: string }> = [];
  let skipped = 0;
  const byNewest = [...frames].sort((a, b) => b.capturedAt - a.capturedAt || b.seq - a.seq);
  for (const frame of byNewest) {
    const dataUrl = frameDataUrl(frame);
    if (dataUrl) usable.push({ frame, dataUrl });
    else skipped += 1;
  }
  if (usable.length === 0) return { picked: [], skipped };

  const picked = [usable[0]!];
  const anchors = [...chosen].sort(
    (a, b) => b.score - a.score || b.segment.endMs - a.segment.endMs,
  );
  for (const { segment } of anchors) {
    if (picked.length >= LIVE_LIMITS.qaFramesPerRequest) break;
    let best: (typeof usable)[number] | null = null;
    let bestGap = Infinity;
    for (const candidate of usable) {
      if (picked.includes(candidate)) continue;
      const gap = Math.abs(candidate.frame.capturedAt - segment.endMs);
      if (gap < bestGap) {
        best = candidate;
        bestGap = gap;
      }
    }
    if (best) picked.push(best);
  }
  picked.sort((a, b) => a.frame.capturedAt - b.frame.capturedAt || a.frame.seq - b.frame.seq);
  return { picked, skipped };
}

export const INSUFFICIENT_CONTEXT_ANSWER =
  "There is not enough context in the live buffer to answer that. The buffer only holds the last 60 seconds of this session.";

/** The response to show when no request was built. Never produced by a model. */
export function insufficientContextAnswer(): LiveAnswerResponse {
  return {
    answer: INSUFFICIENT_CONTEXT_ANSWER,
    grounding: "insufficient_context",
    model: null,
  };
}

/**
 * Build the grounded request for one question. Returns data and sends
 * nothing; every refusal says why instead of sending a thinner request.
 */
export function buildGroundedQuestion(input: GroundedQaInput): GroundedQaResult {
  const { promoted } = input;
  if (typeof input.question !== "string") return { ok: false, reason: "empty_question" };
  const question = input.question.trim();
  if (!question) return { ok: false, reason: "empty_question" };
  if (question.length > 2000) return { ok: false, reason: "question_too_long" };
  if (!isFiniteNumber(input.sessionStartedAtWallMs)) {
    throw new TypeError("sessionStartedAtWallMs must be a finite number");
  }

  // Same bound as the ring and the promotion: younger than the window, never in the future.
  const windowStart = promoted.promotedAt - promoted.windowMs;
  const slice = input.slice;
  if (slice) {
    if (!isFiniteNumber(slice.fromMs) || !isFiniteNumber(slice.toMs) || slice.fromMs > slice.toMs) {
      return { ok: false, reason: "invalid_slice" };
    }
    if (slice.fromMs <= windowStart || slice.toMs > promoted.promotedAt) {
      return { ok: false, reason: "slice_outside_window" };
    }
  }
  if (promoted.purged) return { ok: false, reason: "insufficient_context", cause: "purged" };

  const inRange = (t: number) =>
    slice ? t >= slice.fromMs && t <= slice.toMs : t > windowStart && t <= promoted.promotedAt;
  const frames = promoted.frames.filter((f) => inRange(f.capturedAt));
  const segments = promoted.transcript.filter((s) => inRange(s.endMs));
  if (frames.length === 0 && segments.length === 0) {
    return { ok: false, reason: "insufficient_context", cause: "empty_buffer" };
  }

  const q = analyzeQuestion(question);
  const { chosen, truncated } = selectSegments(
    segments,
    q,
    slice ? slice.toMs : promoted.promotedAt,
  );
  const { picked, skipped } = selectFrames(frames, chosen);
  if (chosen.length === 0 && picked.length === 0) {
    return { ok: false, reason: "insufficient_context", cause: "no_relevant_context" };
  }

  const ago = (at: number) => Math.max(0, promoted.promotedAt - at);
  const offset = (at: number) => Math.max(0, at - promoted.sessionStartedAt);
  const citations: QaCitation[] = [];
  const snippets: string[] = [];

  const frameLines: string[] = [];
  picked.forEach(({ frame }, i) => {
    const id = `F${i + 1}`;
    citations.push({
      id,
      kind: "frame",
      seq: frame.seq,
      capturedAt: frame.capturedAt,
      agoMs: ago(frame.capturedAt),
      sessionOffsetMs: offset(frame.capturedAt),
      ...(frame.meta.title !== undefined ? { title: frame.meta.title } : {}),
      ...(frame.meta.url !== undefined ? { url: frame.meta.url } : {}),
    });
    const page = [
      frame.meta.title ? `"${bounded(inert(frame.meta.title), GROUNDED_QA.maxLabelChars)}"` : null,
      frame.meta.url ? `(${bounded(inert(frame.meta.url), GROUNDED_QA.maxLabelChars)})` : null,
    ]
      .filter(Boolean)
      .join(" ");
    frameLines.push(
      `[${id}] frame, ${seconds(ago(frame.capturedAt))}, session ${clock(offset(frame.capturedAt))}${page ? `, page ${page}` : ""}`,
    );
  });
  if (frameLines.length > 0) {
    snippets.push(`Frames attached, oldest first:\n${frameLines.join("\n")}`);
  }

  chosen.forEach(({ segment, score }, i) => {
    const id = `T${i + 1}`;
    citations.push({
      id,
      kind: "transcript",
      channel: segment.channel,
      startMs: segment.startMs,
      endMs: segment.endMs,
      agoMs: ago(segment.endMs),
      sessionOffsetMs: offset(segment.endMs),
      matchedTerms: score,
    });
    snippets.push(
      `[${id}] ${CHANNEL_LABEL[segment.channel]}, ${seconds(ago(segment.endMs))}, session ${clock(offset(segment.endMs))}: ${inert(segment.text)}`,
    );
  });

  const newestMeta = [...picked].reverse().find(({ frame }) => frame.meta.url || frame.meta.title);
  const wall = (sessionMs: number) =>
    new Date(input.sessionStartedAtWallMs + (sessionMs - promoted.sessionStartedAt)).toISOString();

  const request: LiveAnswerRequest = {
    question,
    context: {
      // Metadata, not evidence: a title the ring kept but the API caps is cut,
      // a url the API would refuse is left out, instead of losing the question.
      url: apiUrl(newestMeta?.frame.meta.url),
      title: newestMeta?.frame.meta.title
        ? bounded(newestMeta.frame.meta.title, API_TITLE_CHARS)
        : null,
      frames: picked.map((p) => p.dataUrl),
      text_snippets: snippets,
      recent_qa: (input.recentQa ?? []).slice(-LIVE_LIMITS.maxQaExchanges),
      session_started_at: wall(promoted.sessionStartedAt),
    },
  };
  if (!liveAnswerRequestSchema.safeParse(request).success) {
    return { ok: false, reason: "schema_rejected" };
  }
  return {
    ok: true,
    request,
    citations,
    selection: {
      basis: chosen.length > 0 ? "transcript" : "frames_only",
      transcriptSegments: chosen.length,
      frames: picked.length,
      skippedFrames: skipped,
      truncated,
    },
  };
}

/**
 * The citations an answer actually points at, in the order first cited.
 * Ids the model invented, or that came from look-alike tags inside the
 * transcript, are not in the table and are dropped.
 */
export function resolveCitations(answer: string, citations: QaCitation[]): QaCitation[] {
  const byId = new Map(citations.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const out: QaCitation[] = [];
  for (const match of answer.matchAll(/\b([TF]\d{1,2})\b/g)) {
    const id = match[1]!;
    const hit = byId.get(id);
    if (hit && !seen.has(id)) {
      seen.add(id);
      out.push(hit);
    }
  }
  return out;
}
