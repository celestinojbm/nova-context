/**
 * Tab audio transcript planner for Live Context (docs/CONTEXT_BUFFER.md §3,
 * §4, §10; ROADMAP Horizonte 2: "60s buffer, 1 fps sampling + tab audio
 * transcript").
 *
 * Pure decision logic, the companion of frame-sampler.ts for the audio side
 * of the ring. It does not touch chrome.*, tabCapture, MediaRecorder, the
 * network, timers, or the wall clock: the clock is injected and the caller
 * does the actual capture (tab audio to PCM) and the actual ASR call.
 * Nothing imports it. The live session that ships today (utils/live.ts) has
 * no tab-audio transcript and is unchanged. This module decides WHEN an
 * accumulated slab of tab audio is worth sending to ASR, validates what ASR
 * sends back, and turns it into TranscriptSegment objects a ContextRing
 * accepts. It never holds a ContextRing itself (same boundary as ring-qa.ts
 * and ring-promotion.ts).
 *
 * Input. The caller feeds mono 16-bit PCM
 * (`TAB_AUDIO_TRANSCRIPT.sampleRateHz`) as it arrives, tagged with the
 * session-clock ms the slab started at. The slab must already have finished:
 * its end (start + sample count) cannot be in the future of the injected
 * clock. This module never decodes encoded audio and never sees a
 * MediaRecorder blob, so silence is a real RMS over linear PCM. A slab that
 * starts before the end of audio already accepted in this session (a
 * re-delivery, or an overlap of more than half a sample) is refused, across
 * chunks too, so the same audio is never sent to ASR twice.
 *
 * Chunking. Slabs accumulate into one chunk until it is due: either
 * `maxChunkDurationMs` of session clock since the chunk opened, or the byte
 * cap (`maxChunkBytes`). Each slab is written at its own offset on the
 * session clock: a gap between slabs is filled with zeros, so sample `n` of
 * a chunk is always `startMs + n / sampleRateHz` and the ASR offsets anchor
 * where the speech really happened. The gap counts against the byte cap.
 * The chunk lives in one buffer, grown by doubling up to the cap, so the
 * memory held is the cap plus a constant, however small the slabs are (a
 * list of one-sample slabs would cost ~200 bytes of V8 overhead each,
 * ~34 MiB for a 320 KiB chunk). A slab that would pass the cap is dropped whole,
 * never clipped, and the chunk already buffered becomes due immediately so
 * audio is not held while later slabs are refused. Due chunks are offered
 * through `tick()`, mirroring frame-sampler: `send` (run ASR) or `skip`
 * with a reason and, when a timer would help, `retryInMs`.
 *
 * No overlap, with a timeout. At most one ASR request is live. While it is
 * live, further ticks skip `in_flight` and audio keeps accumulating, bounded
 * by the byte cap: there is no second queue. A request that never reports
 * back is abandoned after `requestTimeoutMs`, so one hung promise cannot
 * silence the session. A late `offer()` or `fail()` for an abandoned id is
 * `stale_request`.
 *
 * Silence. A due chunk whose RMS never crossed `silenceRmsThreshold` is
 * dropped. No request, no cost, no transcript. CONTEXT_BUFFER.md §4 is
 * about "what did she just say", not dead air.
 *
 * Privacy (G1, G2, G3, G5). `setSessionActive(false)` is pause. `stop()` is
 * the session end. `purge()` is the buffer purge. `setSurfaceAllowed(false)`
 * is a secure surface or a denied origin. With either gate closed, or once
 * the session has stopped, expired, or been purged, no audio is buffered,
 * no chunk is sent, and no segment is produced: the module fails closed,
 * it does not buffer and filter later. The gates apply to when the audio
 * was captured, not only to when it is delivered: a slab that started
 * before the gates last reopened is refused (`captured_while_gated`), so
 * audio recorded during a pause or on a denied surface cannot slip in late
 * after a resume. Closing a gate, stopping, purging,
 * or hitting the 30-minute cap discards the pending chunk immediately
 * (owned copies are zeroized) and cancels the live ASR request. A late
 * result for that request id is rejected with the reason that cancelled it.
 * Cancelling does not block the next chunk: a resumed session can send
 * again without waiting out the abandoned request. One cancelled id is
 * remembered, so the memory of late results stays bounded.
 *
 * Segments. `offer(requestId, segments)` takes ASR output whose `startMs`
 * and `endMs` are offsets from the chunk's own start, and anchors them on
 * the session clock by adding the chunk start. A span outside the chunk,
 * a non-finite span, an end before a start, or empty text is rejected per
 * segment; the rest of the batch is still ingested. One overrun is
 * tolerated: ASR engines round timestamps to their own frame grid (Whisper
 * reports in 20 ms steps), so the last segment often ends a little past the
 * audio it was given. An `endMs` up to `asrEndToleranceMs` past the chunk
 * is clamped to the chunk end and counted in `segmentsClamped`; the start
 * still has to fall inside the chunk, and a larger overrun (a hallucinated
 * tail over padding) is still `invalid_span`. Text longer than
 * `CONTEXT_RING.maxSegmentChars` is split into several TranscriptSegment
 * values, never cutting a UTF-16 surrogate pair, and the time span is
 * divided across the pieces in proportion to their length. Pieces are
 * trimmed and a piece that is only whitespace is dropped, because the ring
 * would refuse it as `empty_transcript`. Every accepted
 * segment is `channel: "media"`. Every stored string is its own copy
 * (`structuredClone`): a one-line result sliced from a much larger parent
 * must not keep that parent alive in V8.
 *
 * Output. Accepted segments are plain TranscriptSegment objects, the shape
 * `ContextRing.pushTranscript(segment, now)` takes. This module never calls
 * pushTranscript. The caller decides which ring receives them.
 *
 * Expiry. The session ends at startedAt + LIVE_LIMITS.sessionMaxMs, the
 * same 30 minutes as CONTEXT_RING.sessionMaxMs and LIVE_SESSION.maxMs.
 * From that instant every tick is a terminal skip `session_expired`, the
 * pending chunk is discarded, and a live request is cancelled.
 *
 * Clock. The injected clock must be monotonic within a session
 * (performance.now-based, not Date.now). If it steps back, the module keeps
 * the newest value it has seen, so a rewinding clock can neither extend the
 * session nor resurrect a request past its timeout. A non-finite reading
 * throws.
 */

import { LIVE_LIMITS } from "@nova/schema";
import { CONTEXT_RING, type TranscriptChannel, type TranscriptSegment } from "./context-ring.js";

/** Same 30-minute hard cap as the ring, the frame sampler, and live-session. */
const SESSION_MAX_MS = LIVE_LIMITS.sessionMaxMs;

export const TAB_AUDIO_TRANSCRIPT = {
  /** Mono PCM16 sample rate assumed for every slab. */
  sampleRateHz: 16_000,
  /** A chunk is due once this much session time has passed since it opened. */
  defaultMaxChunkDurationMs: 8_000,
  /** Byte cap per chunk. 8 s at 16 kHz mono is 256000 bytes; this leaves headroom. */
  defaultMaxChunkBytes: 320 * 1024,
  /** An ASR request silent for this long is abandoned. */
  defaultRequestTimeoutMs: 10_000,
  /** RMS of the int16 range, 0 to 32767. At or below this, a slab is silence. */
  defaultSilenceRmsThreshold: 300,
  /**
   * An ASR `endMs` this far past the chunk is clamped to the chunk end, not
   * rejected. Covers frame-grid rounding (Whisper: 20 ms) with margin; a
   * larger overrun is a timestamp the audio cannot back, so it stays invalid.
   */
  defaultAsrEndToleranceMs: 250,
  /** Same cap the ring enforces. A longer ASR segment is split, not dropped. */
  maxSegmentChars: CONTEXT_RING.maxSegmentChars,
  /** Tab audio only ever lands on this channel. */
  channel: "media" as TranscriptChannel,
} as const;

export type SessionGateReason = "session_inactive" | "surface_denied";

export type ChunkSkipReason =
  | "stopped"
  | "purged"
  | "session_expired"
  | SessionGateReason
  | "in_flight"
  | "not_due"
  | "empty"
  | "silence";

export type SampleDropReason =
  | "stopped"
  | "purged"
  | "session_expired"
  | SessionGateReason
  | "empty_samples"
  | "before_session"
  | "outside_window"
  | "non_monotonic"
  | "captured_while_gated"
  | "chunk_full";

export type ChunkDropReason =
  | "stopped"
  | "purged"
  | "session_expired"
  | SessionGateReason
  | "stale_request";

export type SegmentRejectReason = "empty_text" | "invalid_span";

export interface AudioSampleInput {
  /** Mono PCM16 samples. Copied on accept; the caller keeps its own buffer. */
  samples: Int16Array;
  /** Session-clock ms this slab started at. The slab must already have ended. */
  capturedAt: number;
}

export type SampleAppendResult =
  | { action: "buffered"; chunkMs: number; chunkBytes: number }
  | { action: "dropped"; reason: SampleDropReason };

export interface PlannedChunk {
  /**
   * Owned PCM for [startMs, endMs]: the slabs at their own offsets, a gap
   * between them as zeros. Sample n was captured at startMs + n / sampleRateHz.
   */
  samples: Int16Array;
  sampleRateHz: number;
  /** Session-clock ms of the first sample. */
  startMs: number;
  /** Session-clock ms just past the last sample. */
  endMs: number;
}

export type ChunkDecision =
  | { action: "send"; requestId: number; chunk: PlannedChunk }
  | {
      action: "skip";
      reason: ChunkSkipReason;
      /** Poll again after this many ms, or null if a timer will not help. */
      retryInMs: number | null;
      /** No later tick can send again. */
      terminal: boolean;
    };

export interface AsrSegmentInput {
  text: string;
  /** Offset from the chunk's own start, ms. Not a session-clock value. */
  startMs: number;
  /** Offset from the chunk's own start, ms. */
  endMs: number;
}

export type AsrOfferResult =
  | {
      action: "ingested";
      segments: TranscriptSegment[];
      rejected: Array<{ index: number; reason: SegmentRejectReason }>;
    }
  | { action: "dropped"; reason: ChunkDropReason };

export interface TabAudioTranscriptStats {
  /** Chunks handed to the caller for ASR. */
  chunksSent: number;
  /** ASR calls reported failed through fail() while the request was still live. */
  chunksFailed: number;
  /** Live requests abandoned because they exceeded requestTimeoutMs. */
  chunksAbandoned: number;
  /** TranscriptSegment values produced, after splitting long text. */
  segmentsAccepted: number;
  /** ASR segments that produced nothing (empty or an invalid span). */
  segmentsRejected: number;
  /** ASR segments accepted after their endMs was clamped back to the chunk end. */
  segmentsClamped: number;
  /** Most recent fail() message or the timeout marker. Sticky until the next error. */
  lastError: string | null;
  skips: Record<ChunkSkipReason, number>;
}

export interface TabAudioTranscriptOptions {
  clock: () => number;
  /** Session start on the same clock. Defaults to clock() at construction. */
  startedAt?: number;
  /** G1: whether the live session is currently active. Default true. */
  sessionActive?: boolean;
  /** G5: whether the current surface or origin may hold audio. Default true. */
  surfaceAllowed?: boolean;
  maxChunkDurationMs?: number;
  maxChunkBytes?: number;
  requestTimeoutMs?: number;
  silenceRmsThreshold?: number;
  /** How far past the chunk an ASR endMs may run and still be clamped. 0 disables the tolerance. */
  asrEndToleranceMs?: number;
}

function emptySkips(): Record<ChunkSkipReason, number> {
  return {
    stopped: 0,
    purged: 0,
    session_expired: 0,
    session_inactive: 0,
    surface_denied: 0,
    in_flight: 0,
    not_due: 0,
    empty: 0,
    silence: 0,
  };
}

/**
 * A flat copy of `s` that shares no backing store with the caller.
 * structuredClone is what context-ring.ts uses; it writes the code units
 * into a new string, so a slice of a multi-megabyte ASR payload cannot pin
 * that payload for the life of the segment.
 */
function ownedString(s: string): string {
  return structuredClone(s);
}

/**
 * Pieces of at most `maxChars` UTF-16 units. If the cut would land between
 * a high surrogate and its low pair, it backs up one unit so the pair stays
 * intact. `maxChars` is the ring cap (2000); the fallback only prevents a
 * zero-length loop if a caller ever passed a smaller cap.
 */
function splitSafe(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + maxChars, text.length);
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    if (end <= i) end = Math.min(text.length, i + 2);
    parts.push(text.slice(i, end));
    i = end;
  }
  return parts;
}

interface TimedPart {
  text: string;
  startMs: number;
  endMs: number;
}

/**
 * Split `text` into pieces no longer than `maxChars`, dividing [startMs,
 * endMs] across them in proportion to UTF-16 length. Pieces stay in order,
 * each ends where the next starts, and the last one ends at `endMs`.
 */
function splitWithSpans(text: string, maxChars: number, startMs: number, endMs: number): TimedPart[] {
  const parts = splitSafe(text, maxChars);
  if (parts.length === 1) return [{ text: parts[0] as string, startMs, endMs }];
  const totalChars = parts.reduce((sum, part) => sum + part.length, 0) || 1;
  const duration = endMs - startMs;
  let cursor = startMs;
  let consumed = 0;
  const out: TimedPart[] = [];
  parts.forEach((part, index) => {
    const isLast = index === parts.length - 1;
    consumed += part.length;
    const proportional = startMs + Math.round((consumed / totalChars) * duration);
    const segEnd = isLast ? endMs : Math.max(cursor, Math.min(endMs, proportional));
    out.push({ text: part, startMs: cursor, endMs: segEnd });
    cursor = segEnd;
  });
  return out;
}

/** RMS of a PCM16 slab. 0 when the slab is empty. Pure arithmetic. */
function rms(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const value = samples[i] as number;
    sumSq += value * value;
  }
  return Math.sqrt(sumSq / samples.length);
}

function nonNegative(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be >= 0`);
  return value;
}

function positive(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be > 0`);
  return value;
}

interface LiveRequest {
  id: number;
  startedAt: number;
  startMs: number;
  endMs: number;
}

interface CancelledRequest {
  id: number;
  reason: ChunkDropReason;
}

/** Strongest lifecycle reason first. A later, quieter reason does not replace it. */
const CANCEL_PRIORITY: readonly ChunkDropReason[] = [
  "stopped",
  "purged",
  "session_expired",
  "surface_denied",
  "session_inactive",
];

function cancelRank(reason: ChunkDropReason): number {
  const index = CANCEL_PRIORITY.indexOf(reason);
  return index === -1 ? CANCEL_PRIORITY.length : index;
}

type TerminalReason = "stopped" | "purged";

/** Overlap below this is clock jitter, not a re-delivery. */
const HALF_SAMPLE_MS = 500 / TAB_AUDIO_TRANSCRIPT.sampleRateHz;

/** One second of mono PCM16. The buffer starts here and doubles up to the cap. */
const INITIAL_BUFFER_SAMPLES = TAB_AUDIO_TRANSCRIPT.sampleRateHz;

export class TabAudioTranscript {
  readonly startedAt: number;
  private readonly clock: () => number;
  private readonly maxChunkDurationMs: number;
  private readonly maxChunkBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly silenceRmsThreshold: number;
  private readonly asrEndToleranceMs: number;
  private sessionActive: boolean;
  private surfaceAllowed: boolean;
  private terminal: TerminalReason | null = null;
  private lastNow: number;

  private readonly maxChunkSamples: number;
  private chunkStartMs: number | null = null;
  private chunkEndMs = 0;
  /** Samples written into `buffer`, gap padding included. */
  private chunkSamples = 0;
  private sawVoice = false;
  /** Set when a slab was refused for size so the buffered chunk is sent without waiting out the cadence. */
  private flushForBytes = false;
  /** The pending chunk. Null when nothing is buffered. Never longer than maxChunkSamples. */
  private buffer: Int16Array | null = null;
  /** End of the newest slab accepted this session. Earlier audio is a re-delivery. */
  private acceptedUntilMs = Number.NEGATIVE_INFINITY;
  /** Session-clock ms the gates last went from closed to open. Earlier audio was captured gated. */
  private gatesOpenSinceMs: number;

  private inFlight: LiveRequest | null = null;
  /** The single most recently cancelled request. A late result for its id is rejected; older ids are stale. */
  private cancelled: CancelledRequest | null = null;
  private nextRequestId = 1;

  private counters = {
    chunksSent: 0,
    chunksFailed: 0,
    chunksAbandoned: 0,
    segmentsAccepted: 0,
    segmentsRejected: 0,
    segmentsClamped: 0,
  };
  private lastError: string | null = null;
  private skipCounters = emptySkips();

  constructor(options: TabAudioTranscriptOptions) {
    if (typeof options?.clock !== "function") {
      throw new TypeError("clock must be a function");
    }
    this.clock = options.clock;
    const now = this.read();
    const startedAt = options.startedAt ?? now;
    if (!Number.isFinite(startedAt)) {
      throw new TypeError("startedAt must be a finite number");
    }
    this.startedAt = startedAt;
    this.lastNow = Math.max(now, startedAt);
    this.sessionActive = options.sessionActive ?? true;
    this.surfaceAllowed = options.surfaceAllowed ?? true;
    this.maxChunkDurationMs = positive(
      options.maxChunkDurationMs ?? TAB_AUDIO_TRANSCRIPT.defaultMaxChunkDurationMs,
      "maxChunkDurationMs",
    );
    this.maxChunkBytes = positive(
      options.maxChunkBytes ?? TAB_AUDIO_TRANSCRIPT.defaultMaxChunkBytes,
      "maxChunkBytes",
    );
    this.maxChunkSamples = Math.floor(this.maxChunkBytes / Int16Array.BYTES_PER_ELEMENT);
    this.gatesOpenSinceMs = this.sessionActive && this.surfaceAllowed ? startedAt : Number.POSITIVE_INFINITY;
    this.requestTimeoutMs = positive(
      options.requestTimeoutMs ?? TAB_AUDIO_TRANSCRIPT.defaultRequestTimeoutMs,
      "requestTimeoutMs",
    );
    this.silenceRmsThreshold = nonNegative(
      options.silenceRmsThreshold ?? TAB_AUDIO_TRANSCRIPT.defaultSilenceRmsThreshold,
      "silenceRmsThreshold",
    );
    this.asrEndToleranceMs = nonNegative(
      options.asrEndToleranceMs ?? TAB_AUDIO_TRANSCRIPT.defaultAsrEndToleranceMs,
      "asrEndToleranceMs",
    );
  }

  /** G1. Closing the gate discards pending audio and cancels a live ASR request. */
  setSessionActive(active: boolean): void {
    this.advance();
    if (this.terminal || this.sessionActive === active) return;
    this.sessionActive = active;
    if (!active) {
      this.discardChunk();
      this.cancelInFlight("session_inactive");
    }
    this.noteGates();
  }

  /** G5. A secure surface or a denied origin discards pending audio and cancels a live request. */
  setSurfaceAllowed(allowed: boolean): void {
    this.advance();
    if (this.terminal || this.surfaceAllowed === allowed) return;
    this.surfaceAllowed = allowed;
    if (!allowed) {
      this.discardChunk();
      this.cancelInFlight("surface_denied");
    }
    this.noteGates();
  }

  /** Remember when both gates opened; audio captured before that instant is refused. */
  private noteGates(): void {
    if (this.gateReason()) {
      this.gatesOpenSinceMs = Number.POSITIVE_INFINITY;
    } else if (this.gatesOpenSinceMs === Number.POSITIVE_INFINITY) {
      this.gatesOpenSinceMs = this.lastNow;
    }
  }

  /** Session end (user stop, or a purge trigger the caller maps onto stop). Terminal. */
  stop(): void {
    this.end("stopped");
  }

  /** Buffer purge. Discards pending audio, rejects a late ASR result, and does not resume. */
  purge(): void {
    this.end("purged");
  }

  /** Whether the session has reached its 30-minute cap. Does not count as a tick. */
  expired(): boolean {
    return this.advance() >= this.startedAt + SESSION_MAX_MS;
  }

  stats(): TabAudioTranscriptStats {
    return {
      ...this.counters,
      lastError: this.lastError,
      skips: { ...this.skipCounters },
    };
  }

  /**
   * Buffer one finished slab of mono PCM16 captured at `input.capturedAt`.
   * Dropped while a gate is closed, the session is over, the slab is empty,
   * out of order, in the future, or would exceed the per-chunk byte cap.
   */
  offerSamples(input: AudioSampleInput): SampleAppendResult {
    const now = this.advance();
    if (!(input.samples instanceof Int16Array)) {
      throw new TypeError("samples must be an Int16Array");
    }
    const blocked = this.sampleBlockReason();
    if (blocked) return { action: "dropped", reason: blocked };
    if (input.samples.length === 0) return { action: "dropped", reason: "empty_samples" };
    if (!Number.isFinite(input.capturedAt)) {
      throw new TypeError("capturedAt must be a finite number");
    }
    if (input.capturedAt < this.startedAt) return { action: "dropped", reason: "before_session" };
    const slabEndMs =
      input.capturedAt + (input.samples.length / TAB_AUDIO_TRANSCRIPT.sampleRateHz) * 1000;
    if (input.capturedAt > now || slabEndMs > now) {
      return { action: "dropped", reason: "outside_window" };
    }
    if (input.capturedAt < this.gatesOpenSinceMs) {
      return { action: "dropped", reason: "captured_while_gated" };
    }
    if (input.capturedAt < this.acceptedUntilMs - HALF_SAMPLE_MS) {
      return { action: "dropped", reason: "non_monotonic" };
    }

    // Where the slab lands on the chunk timeline. A gap is zero padding; an
    // overlap of under half a sample is clock jitter and snaps to the end.
    const offset =
      this.chunkStartMs === null
        ? 0
        : Math.max(
            this.chunkSamples,
            Math.round(((input.capturedAt - this.chunkStartMs) * TAB_AUDIO_TRANSCRIPT.sampleRateHz) / 1000),
          );
    const needed = offset + input.samples.length;
    if (needed > this.maxChunkSamples) {
      // A non-empty chunk is flushed on the next tick. An empty chunk cannot
      // accept an oversized slab at all: dropping it is the bound.
      if (this.chunkStartMs !== null) this.flushForBytes = true;
      return { action: "dropped", reason: "chunk_full" };
    }

    const buffer = this.reserve(needed);
    buffer.set(input.samples, offset);
    if (this.chunkStartMs === null) this.chunkStartMs = input.capturedAt;
    this.chunkSamples = needed;
    this.chunkEndMs = slabEndMs;
    this.acceptedUntilMs = slabEndMs;
    if (rms(buffer.subarray(offset, needed)) > this.silenceRmsThreshold) this.sawVoice = true;
    return {
      action: "buffered",
      chunkMs: this.chunkEndMs - (this.chunkStartMs as number),
      chunkBytes: this.chunkSamples * Int16Array.BYTES_PER_ELEMENT,
    };
  }

  /** Decide whether a chunk is due to be sent for ASR right now. */
  tick(): ChunkDecision {
    const now = this.advance();
    if (this.terminal === "stopped") {
      return this.skipped({ reason: "stopped", retryInMs: null, terminal: true });
    }
    if (this.terminal === "purged") {
      return this.skipped({ reason: "purged", retryInMs: null, terminal: true });
    }
    if (now >= this.startedAt + SESSION_MAX_MS) {
      return this.skipped({ reason: "session_expired", retryInMs: null, terminal: true });
    }
    const gate = this.gateReason();
    if (gate) return this.skipped({ reason: gate, retryInMs: null, terminal: false });
    // A hung request must stay visible even when no new audio has arrived,
    // otherwise the caller never learns the timeout and the slot never frees.
    if (this.inFlight) {
      const left = this.inFlight.startedAt + this.requestTimeoutMs - now;
      return this.skipped({
        reason: "in_flight",
        retryInMs: Math.max(1, Math.ceil(left)),
        terminal: false,
      });
    }
    if (this.chunkStartMs === null) {
      return this.skipped({ reason: "empty", retryInMs: null, terminal: false });
    }
    const dueAt = this.chunkStartMs + this.maxChunkDurationMs;
    const bytesDue = this.flushForBytes || this.chunkSamples >= this.maxChunkSamples;
    if (!bytesDue && now < dueAt) {
      return this.skipped({
        reason: "not_due",
        retryInMs: Math.max(1, Math.ceil(dueAt - now)),
        terminal: false,
      });
    }
    if (!this.sawVoice) {
      this.discardChunk();
      return this.skipped({ reason: "silence", retryInMs: null, terminal: false });
    }

    const startMs = this.chunkStartMs;
    const endMs = this.chunkEndMs;
    const samples = this.concatChunk();
    this.discardChunk();
    const id = this.nextRequestId++;
    this.inFlight = { id, startedAt: now, startMs, endMs };
    this.counters.chunksSent += 1;
    return {
      action: "send",
      requestId: id,
      chunk: { samples, sampleRateHz: TAB_AUDIO_TRANSCRIPT.sampleRateHz, startMs, endMs },
    };
  }

  /**
   * ASR result for `requestId`. Offsets are relative to the chunk start.
   * Anchors them, splits oversized text, and rejects a bad segment without
   * dropping its siblings. A cancelled or unknown id rejects the whole batch.
   */
  offer(requestId: number, segments: readonly AsrSegmentInput[]): AsrOfferResult {
    this.advance();
    const settled = this.takeRequest(requestId);
    if (!settled) return { action: "dropped", reason: "stale_request" };
    if (settled.kind === "cancelled") return { action: "dropped", reason: settled.reason };
    const liveDrop = this.liveDropReason();
    if (liveDrop) return { action: "dropped", reason: liveDrop };

    const accepted: TranscriptSegment[] = [];
    const rejected: Array<{ index: number; reason: SegmentRejectReason }> = [];
    segments.forEach((raw, index) => {
      const result = this.normalizeSegment(raw, settled.request);
      if (result.ok) {
        accepted.push(...result.segments);
        if (result.clamped) this.counters.segmentsClamped += 1;
      } else {
        rejected.push({ index, reason: result.reason });
      }
    });
    this.counters.segmentsAccepted += accepted.length;
    this.counters.segmentsRejected += rejected.length;
    return { action: "ingested", segments: accepted, rejected };
  }

  /** The ASR call for a still-live `requestId` failed. A cancelled or unknown id is ignored. */
  fail(requestId: number, error?: string): void {
    this.advance();
    const settled = this.takeRequest(requestId);
    if (!settled || settled.kind === "cancelled") return;
    this.counters.chunksFailed += 1;
    this.lastError = error ?? "asr_request_failed";
  }

  private end(reason: TerminalReason): void {
    if (this.terminal) return;
    this.terminal = reason;
    this.discardChunk();
    this.cancelInFlight(reason);
  }

  private normalizeSegment(
    raw: AsrSegmentInput,
    request: LiveRequest,
  ):
    | { ok: true; segments: TranscriptSegment[]; clamped: boolean }
    | { ok: false; reason: SegmentRejectReason } {
    if (typeof raw?.text !== "string") return { ok: false, reason: "empty_text" };
    const text = raw.text.trim();
    if (!text) return { ok: false, reason: "empty_text" };
    const chunkDurationMs = request.endMs - request.startMs;
    if (
      !Number.isFinite(raw.startMs) ||
      !Number.isFinite(raw.endMs) ||
      raw.endMs < raw.startMs ||
      raw.startMs < 0 ||
      raw.startMs > chunkDurationMs ||
      raw.endMs > chunkDurationMs + this.asrEndToleranceMs
    ) {
      return { ok: false, reason: "invalid_span" };
    }
    // Frame-grid rounding: an end slightly past the audio is anchored at the
    // chunk end, never on session time the chunk did not cover.
    const clamped = raw.endMs > chunkDurationMs;
    const endMs = clamped ? chunkDurationMs : raw.endMs;
    const parts = splitWithSpans(
      text,
      TAB_AUDIO_TRANSCRIPT.maxSegmentChars,
      request.startMs + raw.startMs,
      request.startMs + endMs,
    );
    // The ring trims and refuses a blank segment, so a piece that is only
    // whitespace (a long run of spaces cut at the cap) is dropped here.
    const segments: TranscriptSegment[] = parts
      .map((part) => ({ ...part, text: part.text.trim() }))
      .filter((part) => part.text.length > 0)
      .map((part) => ({
        text: ownedString(part.text),
        startMs: part.startMs,
        endMs: part.endMs,
        channel: TAB_AUDIO_TRANSCRIPT.channel,
      }));
    if (segments.length === 0) return { ok: false, reason: "empty_text" };
    return { ok: true, segments, clamped };
  }

  /** Read the clock. The newest value seen never goes down. */
  private advance(): number {
    const now = this.read();
    if (now > this.lastNow) this.lastNow = now;
    this.expireInFlight(this.lastNow);
    if (!this.terminal && this.lastNow >= this.startedAt + SESSION_MAX_MS) {
      this.discardChunk();
      this.cancelInFlight("session_expired");
    }
    return this.lastNow;
  }

  private read(): number {
    const now = this.clock();
    if (typeof now !== "number" || !Number.isFinite(now)) {
      throw new TypeError("clock must return a finite number");
    }
    return now;
  }

  private expireInFlight(now: number): void {
    if (!this.inFlight) return;
    if (now - this.inFlight.startedAt < this.requestTimeoutMs) return;
    this.inFlight = null;
    this.counters.chunksAbandoned += 1;
    this.lastError = "asr_request_timeout";
  }

  /** Why a slab cannot be buffered, ignoring per-slab problems. Null when it can. */
  private sampleBlockReason(): SampleDropReason | null {
    if (this.terminal) return this.terminal;
    if (this.lastNow >= this.startedAt + SESSION_MAX_MS) return "session_expired";
    return this.gateReason();
  }

  /** G5 before G1: a denied surface is the stronger fact when both gates are closed. */
  private gateReason(): SessionGateReason | null {
    if (!this.surfaceAllowed) return "surface_denied";
    if (!this.sessionActive) return "session_inactive";
    return null;
  }

  /** Why a result that is still live (not cancelled, not stale) must be dropped. */
  private liveDropReason(): ChunkDropReason | null {
    if (this.terminal) return this.terminal;
    if (this.lastNow >= this.startedAt + SESSION_MAX_MS) return "session_expired";
    return this.gateReason();
  }

  private cancelInFlight(reason: ChunkDropReason): void {
    if (this.inFlight) {
      this.cancelled = { id: this.inFlight.id, reason };
      this.inFlight = null;
      return;
    }
    if (this.cancelled && cancelRank(reason) < cancelRank(this.cancelled.reason)) {
      this.cancelled = { id: this.cancelled.id, reason };
    }
  }

  private takeRequest(
    requestId: number,
  ): { kind: "live"; request: LiveRequest } | { kind: "cancelled"; reason: ChunkDropReason } | null {
    if (this.inFlight?.id === requestId) {
      const request = this.inFlight;
      this.inFlight = null;
      return { kind: "live", request };
    }
    if (this.cancelled?.id === requestId) {
      const reason = this.cancelled.reason;
      this.cancelled = null;
      return { kind: "cancelled", reason };
    }
    return null;
  }

  /**
   * The chunk buffer, with room for at least `samples`. Grows by doubling up
   * to maxChunkSamples; the old buffer is zeroized. New storage is zero, which
   * is the padding for a gap between slabs.
   */
  private reserve(samples: number): Int16Array {
    const current = this.buffer;
    if (current && current.length >= samples) return current;
    const grown = Math.min(
      this.maxChunkSamples,
      Math.max(samples, current ? current.length * 2 : INITIAL_BUFFER_SAMPLES),
    );
    const next = new Int16Array(grown);
    if (current) {
      next.set(current.subarray(0, this.chunkSamples));
      current.fill(0);
    }
    this.buffer = next;
    return next;
  }

  private concatChunk(): Int16Array {
    return (this.buffer as Int16Array).slice(0, this.chunkSamples);
  }

  /** Zeroize and drop whatever PCM this module owns. Idempotent. */
  private discardChunk(): void {
    this.buffer?.fill(0);
    this.buffer = null;
    this.chunkSamples = 0;
    this.chunkStartMs = null;
    this.chunkEndMs = 0;
    this.sawVoice = false;
    this.flushForBytes = false;
  }

  private skipped(blocked: {
    reason: ChunkSkipReason;
    retryInMs: number | null;
    terminal: boolean;
  }): ChunkDecision {
    this.skipCounters[blocked.reason] += 1;
    return { action: "skip", ...blocked };
  }
}
