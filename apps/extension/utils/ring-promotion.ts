import {
  createContextMomentRequestSchema,
  LIVE_LIMITS,
  liveSessionMetaSchema,
  type CreateContextMomentRequest,
  type LiveQaExchange,
} from "@nova/schema";
import type { PromotedContext, PromotedFrame, TranscriptSegment } from "./context-ring.js";

/**
 * The promotion boundary for the Live Context ring (docs/CONTEXT_BUFFER.md
 * §5): the one function that turns a user-confirmed slice of the ring into
 * a Context Moment request. Everything not promoted here stays in the ring
 * and dies with it.
 *
 * Pure, like the ring. No chrome.*, no fetch, no clock: the caller passes
 * the ring's promote() copy, the slice the user picked, and the wall-clock
 * time the session started (the ring runs on a monotonic session clock,
 * the API stores ISO datetimes). Live Mode calls
 * it only behind the LIVE_FREEZE_AND_SUMMARY flag (utils/flags.ts, off by
 * default).
 *
 * Fail closed. A purged ring, a slice outside the promoted window, an empty
 * slice, a request without explicit confirmation, or a slice whose text does
 * not fit the API limits is refused with a reason — never truncated, never
 * sent half-built. The frame becomes the moment's screenshot only if its
 * bytes are a JPEG, PNG or WebP; anything else is left out rather than
 * labelled with a type it does not have.
 *
 * Schema. No schema change: the transcript travels as `extracted_text`
 * (one line per segment, channel-tagged) and the session metadata as
 * `payload.live_session`, which the API already accepts for live moments.
 */

export interface PromotionSlice {
  /** Session-clock ms, inclusive. */
  fromMs: number;
  /** Session-clock ms, inclusive. */
  toMs: number;
}

export interface PromotionInput {
  promoted: PromotedContext;
  /** Must be literally `true`: the user said "save this". */
  confirmed: boolean;
  /** Wall-clock epoch ms matching `promoted.sessionStartedAt`. */
  sessionStartedAtWallMs: number;
  /** Defaults to the whole promoted window. */
  slice?: PromotionSlice;
  note?: string;
  projectId?: string | null;
  qa?: LiveQaExchange[];
}

export type PromotionRejectReason =
  | "not_confirmed"
  | "purged"
  | "invalid_slice"
  | "slice_outside_window"
  | "empty_slice"
  | "text_too_large"
  | "schema_rejected";

export type PromotionResult =
  | {
      ok: true;
      request: CreateContextMomentRequest;
      /** What was kept, for the confirmation UI. */
      kept: { frames: number; transcriptSegments: number; screenshot: boolean };
    }
  | { ok: false; reason: PromotionRejectReason };

/** API caps (packages/schema context-moment.ts), restated for the checks. */
export const PROMOTION_LIMITS = {
  extractedTextChars: 200_000,
  intentTextChars: 10_000,
  titleChars: 1_024,
  appChars: 256,
  urlChars: 4_096,
  screenshotDataUrlChars: 1_500_000,
} as const;

const DEFAULT_INTENT = "Save this live moment";
const DEFAULT_TITLE = "Live session moment";

type ImageMime = "image/jpeg" | "image/png" | "image/webp";

/** Magic-byte sniff. The ring stores raw bytes and does not know the type. */
export function sniffImageMime(bytes: Uint8Array): ImageMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= png.length && png.every((b, i) => bytes[i] === b)) {
    return "image/png";
  }
  // RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function frameDataUrl(frame: PromotedFrame): string | null {
  const mime = sniffImageMime(frame.bytes);
  if (!mime) return null;
  const url = `data:${mime};base64,${toBase64(frame.bytes)}`;
  return url.length <= PROMOTION_LIMITS.screenshotDataUrlChars ? url : null;
}

/**
 * The newest keyframe in the slice that is a storable image, else the
 * newest storable frame. A keyframe whose bytes are not an image does not
 * hide a usable frame behind it.
 */
function pickScreenshot(frames: PromotedFrame[]): string | null {
  const ranked = [...frames].sort(
    (a, b) => Number(b.isKeyframe) - Number(a.isKeyframe) || b.capturedAt - a.capturedAt,
  );
  for (const f of ranked) {
    const url = frameDataUrl(f);
    if (url) return url;
  }
  return null;
}

/**
 * Lone UTF-16 surrogates become U+FFFD. source_meta, payload and
 * intent_parsed are stored as jsonb, and Postgres rejects the `\ud83d`-style
 * escape JSON.stringify writes for a lone surrogate: the request would pass
 * the schema and fail on insert.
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

function safeUrl(raw: string | undefined): string | undefined {
  if (!raw || raw.length > PROMOTION_LIMITS.urlChars) return undefined;
  const url = wellFormed(raw);
  try {
    new URL(url);
    return url;
  } catch {
    return undefined;
  }
}

function transcriptText(segments: TranscriptSegment[]): string {
  return segments.map((s) => `[${s.channel}] ${s.text}`).join("\n");
}

function isFiniteNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/**
 * Build the Context Moment request for a confirmed slice. The only path
 * from the ring to storage; it returns data and sends nothing.
 */
export function promoteSlice(input: PromotionInput): PromotionResult {
  const { promoted } = input;
  if (input.confirmed !== true) return { ok: false, reason: "not_confirmed" };
  if (promoted.purged) return { ok: false, reason: "purged" };
  if (!isFiniteNumber(input.sessionStartedAtWallMs)) {
    throw new TypeError("sessionStartedAtWallMs must be a finite number");
  }

  // Same bound as the ring: younger than the window, never in the future.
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

  const inSlice = (t: number) =>
    slice
      ? t >= slice.fromMs && t <= slice.toMs
      : t > windowStart && t <= promoted.promotedAt;
  const frames = promoted.frames.filter((f) => inSlice(f.capturedAt));
  const transcript = promoted.transcript.filter((s) => inSlice(s.endMs));
  if (frames.length === 0 && transcript.length === 0) {
    return { ok: false, reason: "empty_slice" };
  }

  const screenshot = pickScreenshot(frames);
  // Page metadata comes from the newest frame that has it.
  const metaFrame = [...frames].reverse().find((f) => f.meta.url || f.meta.title);
  const pageTitle = metaFrame?.meta.title
    ? bounded(metaFrame.meta.title, PROMOTION_LIMITS.titleChars)
    : "";
  const title = pageTitle || DEFAULT_TITLE;
  const url = safeUrl(metaFrame?.meta.url);

  const body = transcriptText(transcript);
  // The bounded title, not the raw one: the ring keeps titles up to 4096
  // chars and promoted input need not come from the ring, so a page title
  // alone must not push the text over the cap and lose the save.
  const extracted = [pageTitle, body].filter(Boolean).join("\n");
  if (extracted.length > PROMOTION_LIMITS.extractedTextChars) {
    return { ok: false, reason: "text_too_large" };
  }
  // Frames whose bytes are not an image and carry no page metadata leave
  // nothing to store: refuse rather than save an empty moment.
  if (!screenshot && !extracted && !url) {
    return { ok: false, reason: "empty_slice" };
  }
  // intent_text is a text column, but the server copies the note into
  // intent_parsed (jsonb, e.g. summary), so a lone surrogate there would fail
  // the insert just the same. Same repair; length unchanged.
  const note = wellFormed(input.note?.trim() ?? "");
  if (note.length > PROMOTION_LIMITS.intentTextChars) {
    return { ok: false, reason: "text_too_large" };
  }

  const wall = (sessionMs: number) =>
    new Date(input.sessionStartedAtWallMs + (sessionMs - promoted.sessionStartedAt)).toISOString();
  // Q&A lands in the payload jsonb column, so it needs the same lone-surrogate
  // repair as source_meta. Lengths are unchanged (one unit for one unit), so
  // an overlong exchange is still refused by the schema check below.
  const qa = (input.qa ?? []).slice(-LIVE_LIMITS.maxQaExchanges).map((x) =>
    typeof x?.question === "string" && typeof x.answer === "string"
      ? { ...x, question: wellFormed(x.question), answer: wellFormed(x.answer) }
      : x,
  );

  const request: CreateContextMomentRequest = {
    source_mode: "live_context",
    source_meta: {
      title,
      ...(url ? { url } : {}),
      // Bounded like the title: promoted input need not come from the ring
      // (which caps app at 256), and an overlong app name must not cost the
      // user the whole save.
      app: bounded(
        metaFrame?.meta.app ?? frames[frames.length - 1]?.meta.app ?? "browser",
        PROMOTION_LIMITS.appChars,
      ),
    },
    payload: {
      ...(screenshot ? { screenshot_data_url: screenshot } : {}),
      live_session: {
        started_at: wall(promoted.sessionStartedAt),
        saved_at: wall(promoted.promotedAt),
        duration_ms: Math.max(0, Math.round(promoted.durationMs)),
        frame_count: frames.length,
        qa,
      },
    },
    extracted_text: extracted || null,
    intent_text: note || DEFAULT_INTENT,
    project_id: input.projectId ?? null,
  };

  // The request schema only checks payload.live_session loosely (it cannot
  // import live.ts); the strict shape is liveSessionMetaSchema. Check both so
  // a malformed Q&A exchange is refused here, not stored.
  if (
    !createContextMomentRequestSchema.safeParse(request).success ||
    !liveSessionMetaSchema.safeParse(request.payload?.live_session).success
  ) {
    return { ok: false, reason: "schema_rejected" };
  }
  return {
    ok: true,
    request,
    kept: {
      frames: frames.length,
      transcriptSegments: transcript.length,
      screenshot: screenshot !== null,
    },
  };
}
