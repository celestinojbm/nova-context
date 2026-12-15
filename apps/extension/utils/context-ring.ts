/**
 * Circular ring for Live Context Mode (docs/CONTEXT_BUFFER.md §3–§5).
 *
 * Pure data structure. It does not touch chrome.*, the side panel, the
 * network, or the clock: every method takes `now`. Nothing imports it.
 * The live session that ships today (utils/live.ts) keeps using LiveBuffer
 * — a 90s / 12-frame DOM-text buffer sampled every 5s. This ring is the
 * bounded cut that buffer is not: 60 one-second buckets, transcript
 * segments with their own timestamps, a 30-minute hard stop, and a
 * promote() copy for "save this".
 *
 * Clock. `now` must be monotonic within a session (performance.now-based,
 * not Date.now). If it steps back, buckets newer than `now` are zeroized:
 * the ring fails closed and loses context rather than keeping data it can
 * no longer place in the window.
 *
 * Window. Capacity is 60 slots, allocated once. A sample falls in bucket
 * `floor((at - startedAt) / 1000)` and is stored at `seq % 60`. The live
 * range is the 60 newest buckets. Overwrite of that slot is what deletes
 * the previous occupant, and advance() drops a bucket as soon as it slides
 * out of the range, even if nothing new was written (a sampling gap).
 * Because a bucket is one second wide, a sample near the end of a bucket
 * can leave up to 999ms before its age hits 60s. Nothing that is already
 * 60s old is ever returned. That is the ring in CONTEXT_BUFFER.md, not a
 * 61st slot.
 *
 * Same second. Several frames in one bucket collapse to the one with the
 * newest `capturedAt`, not the one that arrived last: async encoders can
 * deliver out of order, and an older frame that lands late is rejected as
 * `stale_frame`. On a tie the later arrival replaces the earlier one.
 *
 * Memory. The ring is bounded by construction, not by caller discipline,
 * and the bound covers everything a slot holds, not just frame bytes: one
 * frame of at most `maxFrameBytes`, at most `maxSegmentsPerSlot` segments
 * of `maxSegmentChars`, and three metadata strings of `maxMetaFieldChars`,
 * with strings counted at 2 bytes per UTF-16 code unit. That sums to 1 MiB
 * per slot and `maxRingBytes` (60 MiB, the Android budget in
 * CONTEXT_BUFFER.md §8) for the ring. Oversized frames and segments are
 * rejected, never truncated, so nothing half-written ends up in a
 * promotion. An oversized or non-string metadata field is dropped (the
 * frame is worth more than its title) and the frame is kept.
 *
 * Session. Writes are accepted on [startedAt, startedAt + 30min). At the
 * cap the ring purges and stays purged; a new session is a new instance.
 * promote() copies whatever is still inside the window and does not clear
 * it. purge() zeroizes owned frame bytes and is idempotent. The recorded
 * duration is when the purge happened, whatever its reason, clamped to the
 * cap.
 */

export const CONTEXT_RING = {
  windowMs: 60_000,
  frameIntervalMs: 1_000,
  capacity: 60,
  sessionMaxMs: 30 * 60 * 1000,
  /** Whole ring, worst case: frames + transcript + metadata. */
  maxRingBytes: 60 * 1024 * 1024,
  /**
   * Per frame. What is left of a 1 MiB slot once transcript (32 × 2000 × 2 B
   * = 125 KiB) and metadata (3 × 4096 × 2 B = 24 KiB) are reserved.
   */
  maxFrameBytes: 875 * 1024,
  /** Per one-second bucket. A 33rd segment in the same second is refused. */
  maxSegmentsPerSlot: 32,
  /** Per segment, after trimming, in UTF-16 code units (String#length). */
  maxSegmentChars: 2_000,
  /** Per metadata field (app, url, title), after trimming. Longer is dropped. */
  maxMetaFieldChars: 4_096,
} as const;

export type TranscriptChannel = "user" | "media";

export interface TranscriptSegment {
  text: string;
  /** Session-clock ms when the utterance started. May precede the window. */
  startMs: number;
  /** Session-clock ms when the segment closed. This anchors the bucket. */
  endMs: number;
  channel: TranscriptChannel;
}

export interface RingFrameMeta {
  app?: string;
  url?: string;
  title?: string;
}

export interface RingFrameInput {
  capturedAt: number;
  bytes: Uint8Array;
  isKeyframe?: boolean;
  meta?: RingFrameMeta;
}

export type PurgeReason =
  | "session_cap"
  | "session_end"
  | "surface_close"
  | "screen_lock"
  | "inactivity"
  | "panic"
  | "watchdog";

export type RingRejectReason =
  | "purged"
  | "session_cap"
  | "before_session"
  | "outside_window"
  | "empty_frame"
  | "frame_too_large"
  | "stale_frame"
  | "empty_transcript"
  | "transcript_overflow"
  | "invalid_channel"
  | "invalid_span";

export type RingWriteResult = { accepted: true } | { accepted: false; reason: RingRejectReason };

export interface PromotedFrame {
  seq: number;
  capturedAt: number;
  bytes: Uint8Array;
  isKeyframe: boolean;
  meta: { app: string; url?: string; title?: string };
}

/** Deep copy of the ring contents a "save this" would keep. */
export interface PromotedContext {
  sessionStartedAt: number;
  promotedAt: number;
  windowMs: number;
  /** Elapsed session time. Clamped to the cap once the session has ended. */
  durationMs: number;
  frames: PromotedFrame[];
  transcript: TranscriptSegment[];
  purged: boolean;
  purgeReason: PurgeReason | null;
}

export interface ContextRingStatus {
  state: "buffering" | "purged";
  startedAt: number;
  capacity: number;
  windowMs: number;
  frameIntervalMs: number;
  sessionMaxMs: number;
  remainingMs: number;
  occupiedSlots: number;
  frameCount: number;
  transcriptCount: number;
  frameBytes: number;
  /** Frame bytes plus transcript and metadata at 2 bytes per code unit. */
  heldBytes: number;
  purgeReason: PurgeReason | null;
}

interface SlotMeta {
  app: string;
  url?: string;
  title?: string;
}

interface RingSlot {
  seq: number;
  frame: Uint8Array | null;
  frameCapturedAt: number;
  isKeyframe: boolean;
  meta: SlotMeta;
  transcript: TranscriptSegment[];
}

function assertFinite(now: number): void {
  if (!Number.isFinite(now)) {
    throw new TypeError("now must be a finite number");
  }
}

/** A trimmed metadata string, or undefined if missing, not a string, or too long. */
function metaField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > CONTEXT_RING.maxMetaFieldChars) return undefined;
  return trimmed;
}

function copyMeta(meta: RingFrameMeta | undefined): SlotMeta {
  const app = metaField(meta?.app) ?? "browser";
  const url = metaField(meta?.url);
  const title = metaField(meta?.title);
  return {
    app,
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
  };
}

function publicMeta(meta: SlotMeta): PromotedFrame["meta"] {
  return {
    app: meta.app,
    ...(meta.url !== undefined ? { url: meta.url } : {}),
    ...(meta.title !== undefined ? { title: meta.title } : {}),
  };
}

export class ContextRing {
  readonly startedAt: number;
  private readonly slots: Array<RingSlot | null>;
  private state: "buffering" | "purged" = "buffering";
  private purgeReason: PurgeReason | null = null;
  private endedAt: number | null = null;
  /** Latest clock seen. Default end stamp for a purge that names no time. */
  private lastNow: number;

  constructor(startedAt: number) {
    if (!Number.isFinite(startedAt)) {
      throw new TypeError("startedAt must be a finite number");
    }
    this.startedAt = startedAt;
    this.lastNow = startedAt;
    this.slots = new Array<RingSlot | null>(CONTEXT_RING.capacity).fill(null);
  }

  /** Time left until the hard cap. Does not purge and does not read the wall clock. */
  remainingMs(now: number): number {
    assertFinite(now);
    if (this.state === "purged") return 0;
    if (now <= this.startedAt) return CONTEXT_RING.sessionMaxMs;
    return Math.max(0, CONTEXT_RING.sessionMaxMs - (now - this.startedAt));
  }

  /**
   * Drop buckets that have left the window, or purge if `now` is at the cap.
   * A caller that samples nothing still has to advance, or a gap would keep
   * stale buckets until the next write.
   */
  advance(now: number): void {
    const blocked = this.open(now);
    if (blocked === "before_session") {
      throw new RangeError("now is before the session start");
    }
  }

  /** Apply the clock and report what the ring currently holds. */
  status(now: number): ContextRingStatus {
    const blocked = this.open(now);
    if (blocked === "before_session") {
      throw new RangeError("now is before the session start");
    }
    let occupiedSlots = 0;
    let frameCount = 0;
    let transcriptCount = 0;
    let frameBytes = 0;
    let stringUnits = 0;
    for (const slot of this.slots) {
      if (!slot) continue;
      occupiedSlots += 1;
      transcriptCount += slot.transcript.length;
      for (const seg of slot.transcript) stringUnits += seg.text.length;
      if (slot.frame) {
        frameCount += 1;
        frameBytes += slot.frame.byteLength;
        stringUnits +=
          slot.meta.app.length + (slot.meta.url?.length ?? 0) + (slot.meta.title?.length ?? 0);
      }
    }
    return {
      state: this.state,
      startedAt: this.startedAt,
      capacity: CONTEXT_RING.capacity,
      windowMs: CONTEXT_RING.windowMs,
      frameIntervalMs: CONTEXT_RING.frameIntervalMs,
      sessionMaxMs: CONTEXT_RING.sessionMaxMs,
      remainingMs: this.remainingMs(now),
      occupiedSlots,
      frameCount,
      transcriptCount,
      frameBytes,
      heldBytes: frameBytes + stringUnits * 2,
      purgeReason: this.purgeReason,
    };
  }

  pushFrame(input: RingFrameInput, now: number): RingWriteResult {
    const blocked = this.open(now);
    if (blocked) return { accepted: false, reason: blocked };
    if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength === 0) {
      return { accepted: false, reason: "empty_frame" };
    }
    // Checked before the defensive copy, so an oversized frame is never duplicated.
    if (input.bytes.byteLength > CONTEXT_RING.maxFrameBytes) {
      return { accepted: false, reason: "frame_too_large" };
    }
    if (!Number.isFinite(input.capturedAt) || input.capturedAt < this.startedAt) {
      return { accepted: false, reason: "before_session" };
    }
    if (input.capturedAt > now) return { accepted: false, reason: "outside_window" };
    const seq = this.bucketSeq(input.capturedAt);
    const sameSecond = this.liveSlot(seq);
    if (sameSecond?.frame && sameSecond.frameCapturedAt > input.capturedAt) {
      return { accepted: false, reason: "stale_frame" };
    }
    const bytes = new Uint8Array(input.bytes);
    const isKeyframe = input.isKeyframe === true;
    const meta = copyMeta(input.meta);
    const placed = this.writeSlot(seq, now, (slot) => {
      if (slot.frame) slot.frame.fill(0);
      slot.frame = bytes;
      slot.frameCapturedAt = input.capturedAt;
      slot.isKeyframe = isKeyframe;
      slot.meta = meta;
    });
    return placed ? { accepted: false, reason: placed } : { accepted: true };
  }

  pushTranscript(segment: TranscriptSegment, now: number): RingWriteResult {
    const blocked = this.open(now);
    if (blocked) return { accepted: false, reason: blocked };
    if (segment.channel !== "user" && segment.channel !== "media") {
      return { accepted: false, reason: "invalid_channel" };
    }
    if (
      !Number.isFinite(segment.startMs) ||
      !Number.isFinite(segment.endMs) ||
      segment.endMs < segment.startMs
    ) {
      return { accepted: false, reason: "invalid_span" };
    }
    if (typeof segment.text !== "string") return { accepted: false, reason: "empty_transcript" };
    const text = segment.text.trim();
    if (!text) return { accepted: false, reason: "empty_transcript" };
    if (text.length > CONTEXT_RING.maxSegmentChars) {
      return { accepted: false, reason: "transcript_overflow" };
    }
    if (segment.endMs < this.startedAt) return { accepted: false, reason: "before_session" };
    if (segment.endMs > now) return { accepted: false, reason: "outside_window" };
    const stored: TranscriptSegment = {
      text,
      startMs: segment.startMs,
      endMs: segment.endMs,
      channel: segment.channel,
    };
    const seq = this.bucketSeq(segment.endMs);
    const sameSecond = this.liveSlot(seq);
    if (sameSecond && sameSecond.transcript.length >= CONTEXT_RING.maxSegmentsPerSlot) {
      return { accepted: false, reason: "transcript_overflow" };
    }
    const placed = this.writeSlot(seq, now, (slot) => {
      slot.transcript.push(stored);
    });
    return placed ? { accepted: false, reason: placed } : { accepted: true };
  }

  /**
   * Copy the current window for "save this". The ring keeps running; the
   * copy is independent, so a later purge cannot wipe what was promoted.
   */
  promote(now: number): PromotedContext {
    const blocked = this.open(now);
    if (blocked === "before_session") {
      throw new RangeError("now is before the session start");
    }
    const frames: PromotedFrame[] = [];
    const transcript: TranscriptSegment[] = [];
    if (this.state !== "purged") {
      for (const slot of this.slots) {
        if (!slot) continue;
        if (
          slot.frame &&
          slot.frameCapturedAt <= now &&
          now - slot.frameCapturedAt < CONTEXT_RING.windowMs
        ) {
          frames.push({
            seq: slot.seq,
            capturedAt: slot.frameCapturedAt,
            bytes: new Uint8Array(slot.frame),
            isKeyframe: slot.isKeyframe,
            meta: publicMeta(slot.meta),
          });
        }
        for (const seg of slot.transcript) {
          if (seg.endMs <= now && now - seg.endMs < CONTEXT_RING.windowMs) {
            transcript.push({ ...seg });
          }
        }
      }
    }
    frames.sort((a, b) => a.seq - b.seq || a.capturedAt - b.capturedAt);
    transcript.sort((a, b) => a.endMs - b.endMs || a.startMs - b.startMs);
    return {
      sessionStartedAt: this.startedAt,
      promotedAt: now,
      windowMs: CONTEXT_RING.windowMs,
      durationMs:
        this.endedAt != null
          ? this.endedAt - this.startedAt
          : Math.max(0, now - this.startedAt),
      frames,
      transcript,
      purged: this.state === "purged",
      purgeReason: this.purgeReason,
    };
  }

  /**
   * Zeroize every slot. Idempotent: the first reason sticks, so a late
   * watchdog sweep cannot rewrite a panic as something quieter.
   */
  purge(reason: PurgeReason, at?: number): void {
    if (this.state === "purged") return;
    for (let i = 0; i < this.slots.length; i++) this.zeroizeIndex(i);
    this.state = "purged";
    this.purgeReason = reason;
    // Every reason, session_cap included, ends the session when the purge
    // happens. A manual session_cap at minute 5 lasted 5 minutes, not 30.
    // The automatic cap in open() already moved lastNow to >= capAt.
    const capAt = this.startedAt + CONTEXT_RING.sessionMaxMs;
    const stamp = at ?? this.lastNow;
    this.endedAt = Number.isFinite(stamp)
      ? Math.min(capAt, Math.max(this.startedAt, stamp))
      : this.startedAt;
  }

  /**
   * Move the clock to `now`. Returns a reject reason when the ring cannot
   * accept a write; `null` means the window was evicted and writes may proceed.
   */
  private open(now: number): RingRejectReason | null {
    assertFinite(now);
    if (this.state === "purged") return "purged";
    if (now < this.startedAt) return "before_session";
    if (now > this.lastNow) this.lastNow = now;
    if (now >= this.startedAt + CONTEXT_RING.sessionMaxMs) {
      this.purge("session_cap");
      return "session_cap";
    }
    this.evict(now);
    return null;
  }

  /** The slot holding bucket `seq`, if that exact bucket is stored. */
  private liveSlot(seq: number): RingSlot | null {
    const slot = this.slots[seq % CONTEXT_RING.capacity];
    return slot && slot.seq === seq ? slot : null;
  }

  private bucketSeq(at: number): number {
    return Math.floor((at - this.startedAt) / CONTEXT_RING.frameIntervalMs);
  }

  private evict(now: number): void {
    const current = this.bucketSeq(now);
    const oldest = current - CONTEXT_RING.capacity + 1;
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (!slot) continue;
      if (slot.seq < oldest || slot.seq > current) this.zeroizeIndex(i);
    }
  }

  private writeSlot(
    seq: number,
    now: number,
    fill: (slot: RingSlot) => void,
  ): RingRejectReason | null {
    const current = this.bucketSeq(now);
    const oldest = current - CONTEXT_RING.capacity + 1;
    if (seq < oldest || seq > current) return "outside_window";
    const index = seq % CONTEXT_RING.capacity;
    const existing = this.slots[index];
    if (existing && existing.seq === seq) {
      fill(existing);
      return null;
    }
    // A newer occupant of this index is a later lap of the ring. The sample
    // that maps here is already outside the 60-bucket window.
    if (existing && existing.seq > seq) return "outside_window";
    if (existing) this.zeroizeIndex(index);
    const slot: RingSlot = {
      seq,
      frame: null,
      frameCapturedAt: 0,
      isKeyframe: false,
      meta: { app: "browser" },
      transcript: [],
    };
    fill(slot);
    this.slots[index] = slot;
    return null;
  }

  private zeroizeIndex(index: number): void {
    const slot = this.slots[index];
    if (!slot) return;
    if (slot.frame) slot.frame.fill(0);
    slot.transcript.length = 0;
    slot.frame = null;
    this.slots[index] = null;
  }
}
