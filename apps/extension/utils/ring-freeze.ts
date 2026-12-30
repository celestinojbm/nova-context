/**
 * Freeze cycle for Live Context invocation (docs/CONTEXT_BUFFER.md §5).
 *
 * Pure and deterministic. It does not touch chrome.*, the side panel, the
 * network, timers, or the wall clock: every method takes `now`. The live
 * session holds one only behind the LIVE_FREEZE_AND_SUMMARY flag
 * (utils/flags.ts, off by default). context-ring.ts promote() copies the
 * current window and leaves the ring running; this holder is what keeps
 * that copy stable while the ring keeps writing.
 *
 * Invocation. freeze(ring, now) calls ring.promote(now) and retains an
 * owned copy of that PromotedContext. The intermediate promote() copy is
 * zeroized right away, so the held snapshot is the only one left to wipe.
 * Later ring writes do not change what
 * presented() returns. The question (ring-qa.ts) and "save this"
 * (ring-promotion.ts) both read that same snapshot. This module does not
 * promote, does not build a Context Moment, and does not open a second
 * path from the buffer into storage.
 *
 * One snapshot. A second freeze() while a snapshot is held is rejected
 * with `already_frozen`. The first snapshot stays. Memory is bounded to
 * one copy: frames, transcript and metadata of a single promote(). The
 * caller must release() (or the session must purge) before freezing again.
 *
 * Release. User dismiss calls release(): frame bytes are filled with
 * zeros, transcript and metadata are dropped, and the snapshot cannot be
 * read again. release() is idempotent. After a dismiss the session may
 * still be buffering, so a later freeze() is allowed.
 *
 * Session purge. discard(reason) uses the same zeroize and runs even if
 * the user never dismissed. Reasons are the ring's PurgeReason values:
 * session end, the 30-minute cap, surface close, screen lock, inactivity,
 * panic ("Nova forget"), indicator failure, and the watchdog. After a
 * discard, freeze() is refused with `session_discarded`. Panic never
 * leaves the snapshot readable. The first discard reason sticks, matching
 * ContextRing.purge().
 *
 * Strings. Copied fields are repaired if they contain a lone UTF-16
 * surrogate and stored with structuredClone so a short title sliced from
 * a large page cannot pin that page in V8.
 */

import {
  CONTEXT_RING,
  ContextRing,
  type PromotedContext,
  type PromotedFrame,
  type PurgeReason,
  type TranscriptSegment,
} from "./context-ring.js";

export const RING_FREEZE = {
  windowMs: CONTEXT_RING.windowMs,
  sessionMaxMs: CONTEXT_RING.sessionMaxMs,
  /** At most one frozen snapshot is retained. */
  maxSnapshots: 1,
} as const;

/** Same reasons ContextRing.purge() records. */
export const RING_FREEZE_PURGE_REASONS = [
  "session_cap",
  "session_end",
  "surface_close",
  "screen_lock",
  "inactivity",
  "panic",
  "indicator_failure",
  "watchdog",
] as const satisfies readonly PurgeReason[];

/**
 * Compile-time check: every PurgeReason is listed above. A reason added to
 * context-ring.ts and missing here fails typecheck instead of being thrown
 * as "unknown purge reason" at runtime.
 */
type UnlistedPurgeReason = Exclude<PurgeReason, (typeof RING_FREEZE_PURGE_REASONS)[number]>;
const allPurgeReasonsListed: [UnlistedPurgeReason] extends [never] ? true : UnlistedPurgeReason =
  true;
void allPurgeReasonsListed;

export type RingFreezeState = "idle" | "frozen" | "released" | "discarded";

export type FreezeRejectReason = "already_frozen" | "purged" | "session_discarded";

export type PresentRejectReason = "not_frozen" | "released" | "discarded";

export type FreezeResult =
  | { ok: true; snapshot: PromotedContext; generation: number }
  | { ok: false; reason: FreezeRejectReason };

export type PresentResult =
  | { ok: true; snapshot: PromotedContext; generation: number }
  | { ok: false; reason: PresentRejectReason; purgeReason: PurgeReason | null };

export interface RingFreezeStatus {
  state: RingFreezeState;
  generation: number;
  frozenAt: number | null;
  /** 0 or 1. Never more: a second freeze is rejected. */
  heldSnapshots: 0 | 1;
  heldBytes: number;
  discardReason: PurgeReason | null;
}

function assertFinite(now: number): void {
  if (!Number.isFinite(now)) {
    throw new TypeError("now must be a finite number");
  }
}

function isPurgeReason(value: unknown): value is PurgeReason {
  return (
    typeof value === "string" && (RING_FREEZE_PURGE_REASONS as readonly string[]).includes(value)
  );
}

/**
 * A flat copy of `s` that shares no memory with the caller's string. The
 * structured-clone round trip writes the code units into a new string, so
 * a view into a larger parent cannot pin that parent.
 */
function ownedString(s: string): string {
  return structuredClone(s);
}

/**
 * Lone UTF-16 surrogates become U+FFFD. Length is unchanged (one unit for
 * one unit). Promotion and Q&A already repair at their boundary; the
 * frozen snapshot is repaired here so a leftover reference cannot carry a
 * lone surrogate into those paths.
 */
function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

function ownedText(s: string): string {
  return ownedString(wellFormed(s));
}

function copyMeta(meta: PromotedFrame["meta"]): PromotedFrame["meta"] {
  return {
    app: ownedText(meta.app),
    ...(meta.url !== undefined ? { url: ownedText(meta.url) } : {}),
    ...(meta.title !== undefined ? { title: ownedText(meta.title) } : {}),
  };
}

function copyFrame(frame: PromotedFrame): PromotedFrame {
  return {
    seq: frame.seq,
    capturedAt: frame.capturedAt,
    bytes: new Uint8Array(frame.bytes),
    isKeyframe: frame.isKeyframe,
    meta: copyMeta(frame.meta),
  };
}

function copySegment(segment: TranscriptSegment): TranscriptSegment {
  return {
    text: ownedText(segment.text),
    startMs: segment.startMs,
    endMs: segment.endMs,
    channel: segment.channel === "user" ? "user" : "media",
  };
}

/** Owned deep copy. Mutating the promote() return cannot change this. */
function copySnapshot(src: PromotedContext): PromotedContext {
  return {
    sessionStartedAt: src.sessionStartedAt,
    promotedAt: src.promotedAt,
    windowMs: src.windowMs,
    durationMs: src.durationMs,
    frames: src.frames.map(copyFrame),
    transcript: src.transcript.map(copySegment),
    purged: src.purged,
    purgeReason: src.purgeReason,
  };
}

/**
 * Zero frame bytes in place, then drop frames, transcript and metadata.
 * A caller who still holds the object sees zeros and empty arrays.
 * `purged` is set so a leftover reference cannot be saved or answered.
 */
function zeroizeSnapshot(snapshot: PromotedContext, purgeReason: PurgeReason | null): void {
  for (const frame of snapshot.frames) {
    frame.bytes.fill(0);
    frame.meta.app = "";
    if (frame.meta.url !== undefined) frame.meta.url = "";
    if (frame.meta.title !== undefined) frame.meta.title = "";
  }
  snapshot.frames.length = 0;
  for (const segment of snapshot.transcript) {
    segment.text = "";
  }
  snapshot.transcript.length = 0;
  snapshot.purged = true;
  snapshot.purgeReason = purgeReason;
}

function heldBytesOf(snapshot: PromotedContext | null): number {
  if (!snapshot) return 0;
  let frameBytes = 0;
  let units = 0;
  for (const frame of snapshot.frames) {
    frameBytes += frame.bytes.byteLength;
    units += frame.meta.app.length + (frame.meta.url?.length ?? 0) + (frame.meta.title?.length ?? 0);
  }
  for (const segment of snapshot.transcript) units += segment.text.length;
  return frameBytes + units * 2;
}

export class RingFreeze {
  private state: RingFreezeState = "idle";
  private held: PromotedContext | null = null;
  private frozenAt: number | null = null;
  private generation = 0;
  private discardReason: PurgeReason | null = null;

  /**
   * Take the ring's promote() copy at invocation and retain it. The ring
   * keeps running. A second call while frozen is rejected.
   */
  freeze(ring: ContextRing, now: number): FreezeResult {
    assertFinite(now);
    if (!(ring instanceof ContextRing)) {
      throw new TypeError("ring must be a ContextRing");
    }
    if (this.state === "discarded") return { ok: false, reason: "session_discarded" };
    if (this.state === "frozen") return { ok: false, reason: "already_frozen" };

    const promoted = ring.promote(now);
    if (promoted.purged) return { ok: false, reason: "purged" };

    try {
      this.held = copySnapshot(promoted);
    } finally {
      // promote() handed over a full copy of the window. Left to the garbage
      // collector, its bytes would outlive release() and discard().
      zeroizeSnapshot(promoted, null);
    }
    this.frozenAt = now;
    this.generation += 1;
    this.state = "frozen";
    return { ok: true, snapshot: this.held, generation: this.generation };
  }

  /**
   * The snapshot the question and "save this" must use. Returns the held
   * object, not a fresh copy: release() and discard() zeroize that object.
   */
  presented(): PresentResult {
    if (this.state === "frozen" && this.held) {
      return { ok: true, snapshot: this.held, generation: this.generation };
    }
    if (this.state === "released") {
      return { ok: false, reason: "released", purgeReason: null };
    }
    if (this.state === "discarded") {
      return { ok: false, reason: "discarded", purgeReason: this.discardReason };
    }
    return { ok: false, reason: "not_frozen", purgeReason: null };
  }

  /**
   * User dismiss. Zeroize the snapshot and drop it. Idempotent. Does not
   * purge the ring: unpromoted data continues the normal overwrite cycle.
   */
  release(): void {
    if (this.state === "discarded") {
      this.wipeHeld(this.discardReason);
      return;
    }
    this.wipeHeld(null);
    if (this.state === "frozen" || this.state === "released") {
      this.state = "released";
    }
  }

  /**
   * Session purge. Zeroize the frozen snapshot even if the user did not
   * dismiss. Idempotent: the first reason sticks. Panic always wipes.
   */
  discard(reason: PurgeReason): void {
    if (!isPurgeReason(reason)) {
      throw new TypeError(`unknown purge reason: ${String(reason)}`);
    }
    const kept = this.discardReason ?? reason;
    this.wipeHeld(kept);
    this.state = "discarded";
    this.discardReason = kept;
  }

  status(): RingFreezeStatus {
    return {
      state: this.state,
      generation: this.generation,
      frozenAt: this.frozenAt,
      heldSnapshots: this.held ? 1 : 0,
      heldBytes: heldBytesOf(this.held),
      discardReason: this.discardReason,
    };
  }

  private wipeHeld(purgeReason: PurgeReason | null): void {
    if (this.held) zeroizeSnapshot(this.held, purgeReason);
    this.held = null;
    this.frozenAt = null;
  }
}
