/**
 * Frame sampler for Live Context (docs/CONTEXT_BUFFER.md §3, §5; ROADMAP
 * Horizonte 2: "60s buffer, 1 fps sampling + tab audio transcript").
 *
 * Pure decision logic. It does not touch chrome.*, captureVisibleTab, the
 * side panel, the network, timers, or the wall clock: the clock is injected
 * and the caller does the actual capture. Nothing imports it. The live
 * session that ships today (utils/live.ts) keeps sampling every 5 s and is
 * unchanged. This is the companion of context-ring.ts: the ring stores
 * frames, live-session.ts decides when a session starts and stops, and this
 * module decides WHEN the next frame is worth capturing for the ring and
 * whether a captured frame is worth keeping.
 *
 * Protocol. The caller polls `tick()`. A `capture` answer means "call
 * captureVisibleTab now" and carries a `captureId`. When the capture ends,
 * the caller reports it exactly once:
 *   - `offer(captureId, frame)` with the bytes (or data URL) it got, or
 *   - `fail(captureId)` if the capture threw.
 * `offer` answers `keep` (push to the ring with the returned `capturedAt`)
 * or `drop` (do not). A `skip` answer says why nothing is due and, for
 * time-based reasons, when to poll again (`retryInMs`).
 *
 * Cadence. One capture every `CONTEXT_RING.frameIntervalMs` (1000 ms),
 * anchored to a fixed grid so a timer that fires a few ms late does not
 * make the rate drift down. A tick up to `jitterToleranceMs` early still
 * counts as due, so setInterval(1000) does not alternate between capturing
 * and skipping (which would be 0.5 fps). There is no catch-up: after a
 * pause, or a stall, the next capture is one frame now, never a burst.
 *
 * No overlap. At most one capture is in flight. A tick that finds one
 * running is skipped, not queued: a slow encoder must not build a backlog
 * that fires later in a burst. A capture that never reports back is
 * abandoned after `inFlightTimeoutMs` so one hung promise cannot silence the
 * session; a late report for an abandoned capture is dropped as
 * "stale_capture".
 *
 * Quota. Chrome limits captureVisibleTab to
 * MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND calls per second for the whole
 * extension, and refuses the rest. The sampler never starts a capture that
 * would be the (N+1)th in any 1000 ms window, counting the calls it
 * granted and those the caller reports through noteExternalCapture() (an
 * instant capture during the session spends the same quota). At 1 fps it
 * is a safety net, not a throttle.
 *
 * Pause. While the tab is hidden (`setTabVisible(false)`) or the capture
 * mode does not allow frames (`framesAllowed`, so "text_only"), nothing is
 * captured and the session clock keeps running. The state is also checked
 * for the whole flight of a capture: a frame requested while the tab was
 * visible may show a different tab if the tab was hidden at any moment
 * before it came back, and one in flight while the mode was "text_only"
 * must not exist. Both are dropped, never kept, even if the tab is visible
 * again or the mode allows frames again by the time the frame arrives.
 *
 * Duplicates. A frame whose signature equals the last KEPT frame is dropped
 * ("duplicate") so a static screen does not fill the ring with copies. The
 * signature is a cheap 64-bit-ish checksum of the bytes (frameSignature),
 * not a cryptographic hash and not a perceptual hash: it only catches
 * byte-identical frames, which is what a deterministic JPEG encoder yields
 * for an unchanged screen. A wrong match would drop one frame out of a
 * stream, so a checksum is enough. One duplicate is still kept every
 * `duplicateKeepAliveMs` (default 5 s): the ring evicts a frame after 60 s,
 * and a screen that did not change for a minute must not leave "save this"
 * with no image at all.
 *
 * Expiry. The session ends at startedAt + LIVE_LIMITS.sessionMaxMs (the
 * same 30 minutes as CONTEXT_RING.sessionMaxMs and LIVE_SESSION.maxMs).
 * From that instant every answer is a terminal skip "session_expired" and
 * any frame still in flight is dropped. stop() ends it earlier, for the
 * stops live-session.ts decides (user, indicator failure, screen lock...).
 *
 * Clock. The injected clock must be monotonic within a session
 * (performance.now-based, not Date.now). If it steps back, the sampler
 * keeps the newest value it has seen, so a rewinding clock can neither
 * extend the session nor re-open the quota. A non-finite reading throws.
 */

import { framesAllowed, type CaptureMode } from "@nova/context-engine";
import { LIVE_LIMITS } from "@nova/schema";
import { CONTEXT_RING } from "./context-ring.js";

/**
 * Mirror of chrome.tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND (2, since
 * Chrome 92). This module may not read chrome.*, so the value is copied; a
 * test pins it to the documented one.
 */
export const MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND = 2;

export const FRAME_SAMPLER = {
  /** 1 fps: the ring's bucket width, not a second constant. */
  intervalMs: CONTEXT_RING.frameIntervalMs,
  /** Hard stop. Same 30 minutes as CONTEXT_RING.sessionMaxMs. */
  sessionMaxMs: LIVE_LIMITS.sessionMaxMs,
  /** Width of the window the Chrome quota is counted over. */
  quotaWindowMs: 1_000,
  maxCallsPerQuotaWindow: MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND,
  /** A tick this early is still on time (timer jitter). */
  defaultJitterToleranceMs: 25,
  /** A capture silent for this long is abandoned. */
  defaultInFlightTimeoutMs: 5_000,
  /** At least one frame this often even if the screen never changes. */
  defaultDuplicateKeepAliveMs: 5_000,
} as const;

export type SkipReason =
  | "stopped"
  | "session_expired"
  | "frames_not_allowed"
  | "tab_hidden"
  | "in_flight"
  | "not_due"
  | "quota";

export type DropReason =
  | "stopped"
  | "session_expired"
  | "frames_not_allowed"
  | "tab_hidden"
  | "stale_capture"
  | "empty_frame"
  | "duplicate";

export type KeepReason = "first" | "changed" | "keepalive";

export type SamplerDecision =
  | { action: "capture"; captureId: number; at: number }
  | {
      action: "skip";
      reason: SkipReason;
      /**
       * Poll again after this many ms. `null`: no timer will help — the
       * session is over, or the sampler waits for setTabVisible /
       * setCaptureMode.
       */
      retryInMs: number | null;
      /** No later tick can capture again. */
      terminal: boolean;
    };

export type OfferResult =
  | {
      action: "keep";
      reason: KeepReason;
      /** Session-clock ms when the capture started. Pass as RingFrameInput.capturedAt. */
      capturedAt: number;
      signature: string;
    }
  | { action: "drop"; reason: DropReason };

export interface FrameSamplerStats {
  captures: number;
  kept: number;
  droppedDuplicate: number;
  /** Frames dropped for any reason other than "duplicate". */
  droppedOther: number;
  failed: number;
  abandoned: number;
  skips: Record<SkipReason, number>;
}

export interface FrameSamplerOptions {
  clock: () => number;
  /** Session start on the same clock. Defaults to clock() at construction. */
  startedAt?: number;
  captureMode?: CaptureMode;
  tabVisible?: boolean;
  jitterToleranceMs?: number;
  inFlightTimeoutMs?: number;
  duplicateKeepAliveMs?: number;
}

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * Cheap checksum of a frame: two independent 32-bit hashes (FNV-1a and a
 * multiplicative one) over every byte, plus the length. One pass, no
 * allocation, no crypto. Accepts the encoded bytes or a data URL string.
 * Equal inputs give equal signatures; different inputs collide with
 * probability about 2^-64 for the same length.
 */
export function frameSignature(frame: Uint8Array | string): string {
  let a = FNV_OFFSET;
  let b = 5381;
  let length: number;
  if (typeof frame === "string") {
    length = frame.length;
    for (let i = 0; i < length; i++) {
      const c = frame.charCodeAt(i);
      a = Math.imul(a ^ c, FNV_PRIME);
      b = (Math.imul(b, 33) + c) | 0;
    }
  } else {
    length = frame.byteLength;
    for (let i = 0; i < length; i++) {
      const c = frame[i] as number;
      a = Math.imul(a ^ c, FNV_PRIME);
      b = (Math.imul(b, 33) + c) | 0;
    }
  }
  return `${length}:${(a >>> 0).toString(16).padStart(8, "0")}${(b >>> 0).toString(16).padStart(8, "0")}`;
}

interface InFlight {
  id: number;
  startedAt: number;
  /**
   * Set when the tab was hidden or frames were disallowed at some moment
   * while this capture was in flight. A later return to a capturable state
   * does not clear it: the frame may already show another tab, or have
   * been taken while the user allowed no frames.
   */
  tainted: "tab_hidden" | "frames_not_allowed" | null;
}

function emptySkips(): Record<SkipReason, number> {
  return {
    stopped: 0,
    session_expired: 0,
    frames_not_allowed: 0,
    tab_hidden: 0,
    in_flight: 0,
    not_due: 0,
    quota: 0,
  };
}

export class FrameSampler {
  readonly startedAt: number;
  private readonly clock: () => number;
  private readonly jitterToleranceMs: number;
  private readonly inFlightTimeoutMs: number;
  private readonly duplicateKeepAliveMs: number;
  private captureMode: CaptureMode;
  private tabVisible: boolean;
  private stopped = false;
  private lastNow: number;
  /** Next grid slot a capture is due at. */
  private nextDueAt: number;
  /** Start times of recent captureVisibleTab calls, oldest first. */
  private calls: number[] = [];
  private inFlight: InFlight | null = null;
  private nextCaptureId = 1;
  private lastKeptSignature: string | null = null;
  private lastKeptAt: number | null = null;
  private counters = {
    captures: 0,
    kept: 0,
    droppedDuplicate: 0,
    droppedOther: 0,
    failed: 0,
    abandoned: 0,
  };
  private skipCounters = emptySkips();

  constructor(options: FrameSamplerOptions) {
    this.clock = options.clock;
    const now = this.read();
    const startedAt = options.startedAt ?? now;
    if (!Number.isFinite(startedAt)) {
      throw new TypeError("startedAt must be a finite number");
    }
    this.startedAt = startedAt;
    this.lastNow = Math.max(now, startedAt);
    this.nextDueAt = startedAt;
    this.captureMode = options.captureMode ?? "full";
    this.tabVisible = options.tabVisible ?? true;
    this.jitterToleranceMs = nonNegative(
      options.jitterToleranceMs ?? FRAME_SAMPLER.defaultJitterToleranceMs,
      "jitterToleranceMs",
    );
    this.inFlightTimeoutMs = positive(
      options.inFlightTimeoutMs ?? FRAME_SAMPLER.defaultInFlightTimeoutMs,
      "inFlightTimeoutMs",
    );
    this.duplicateKeepAliveMs = positive(
      options.duplicateKeepAliveMs ?? FRAME_SAMPLER.defaultDuplicateKeepAliveMs,
      "duplicateKeepAliveMs",
    );
    if (this.jitterToleranceMs >= FRAME_SAMPLER.intervalMs) {
      throw new RangeError("jitterToleranceMs must be below the sampling interval");
    }
  }

  setTabVisible(visible: boolean): void {
    this.tabVisible = visible;
    if (!visible) this.taintInFlight("tab_hidden");
  }

  setCaptureMode(mode: CaptureMode): void {
    this.captureMode = mode;
    if (!framesAllowed(mode)) this.taintInFlight("frames_not_allowed");
  }

  /** The session was ended by something else (live-session.ts). Terminal. */
  stop(): void {
    this.stopped = true;
  }

  /** Whether the session has reached its 30-minute cap at the injected clock. Does not count as a tick. */
  expired(): boolean {
    return this.advance() >= this.startedAt + FRAME_SAMPLER.sessionMaxMs;
  }

  /**
   * Record a captureVisibleTab call made outside this sampler (an instant
   * capture during the session). It spends the same Chrome quota.
   */
  noteExternalCapture(): void {
    const now = this.advance();
    this.prune(now);
    this.calls.push(now);
  }

  /** Decide whether to capture a frame now. Granting a capture marks it in flight. */
  tick(): SamplerDecision {
    const now = this.advance();
    const skip = this.blockedAt(now);
    if (skip) return this.skipped(skip);

    this.prune(now);
    this.calls.push(now);
    const id = this.nextCaptureId++;
    this.inFlight = { id, startedAt: now, tainted: null };
    this.counters.captures += 1;
    // Fixed grid, no catch-up: if the tick is more than one interval late,
    // re-anchor on now instead of scheduling a burst of overdue frames.
    const slot = this.nextDueAt + FRAME_SAMPLER.intervalMs;
    this.nextDueAt = slot > now ? slot : now + FRAME_SAMPLER.intervalMs;
    return { action: "capture", captureId: id, at: now };
  }

  /** The capture `captureId` came back with `frame`. Keep it or drop it. */
  offer(captureId: number, frame: Uint8Array | string): OfferResult {
    const now = this.advance();
    const inFlight = this.takeInFlight(captureId);
    if (!inFlight) return this.dropped("stale_capture");
    if (this.stopped) return this.dropped("stopped");
    if (now >= this.startedAt + FRAME_SAMPLER.sessionMaxMs) return this.dropped("session_expired");
    if (!framesAllowed(this.captureMode)) return this.dropped("frames_not_allowed");
    if (!this.tabVisible) return this.dropped("tab_hidden");
    if (inFlight.tainted) return this.dropped(inFlight.tainted);
    const empty = typeof frame === "string" ? frame.length === 0 : frame.byteLength === 0;
    if (empty) return this.dropped("empty_frame");

    const signature = frameSignature(frame);
    let reason: KeepReason;
    if (this.lastKeptSignature === null || this.lastKeptAt === null) {
      reason = "first";
    } else if (signature !== this.lastKeptSignature) {
      reason = "changed";
    } else if (inFlight.startedAt - this.lastKeptAt >= this.duplicateKeepAliveMs) {
      reason = "keepalive";
    } else {
      this.counters.droppedDuplicate += 1;
      return { action: "drop", reason: "duplicate" };
    }
    this.lastKeptSignature = signature;
    this.lastKeptAt = inFlight.startedAt;
    this.counters.kept += 1;
    return { action: "keep", reason, capturedAt: inFlight.startedAt, signature };
  }

  /** The capture `captureId` threw. Frees the slot; the failed call still counted against the quota. */
  fail(captureId: number): void {
    this.advance();
    if (this.takeInFlight(captureId)) this.counters.failed += 1;
  }

  stats(): FrameSamplerStats {
    return { ...this.counters, skips: { ...this.skipCounters } };
  }

  /** Read the clock; the newest value seen never goes down. */
  private advance(): number {
    const now = this.read();
    if (now > this.lastNow) this.lastNow = now;
    this.expireInFlight(this.lastNow);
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
    if (this.inFlight && now - this.inFlight.startedAt >= this.inFlightTimeoutMs) {
      this.inFlight = null;
      this.counters.abandoned += 1;
    }
  }

  private taintInFlight(reason: "tab_hidden" | "frames_not_allowed"): void {
    // frames_not_allowed is the stronger reason (consent), so it wins.
    if (this.inFlight && this.inFlight.tainted !== "frames_not_allowed") {
      this.inFlight.tainted = reason;
    }
  }

  private takeInFlight(captureId: number): InFlight | null {
    const current = this.inFlight;
    if (!current || current.id !== captureId) return null;
    this.inFlight = null;
    return current;
  }

  private prune(now: number): void {
    const edge = now - FRAME_SAMPLER.quotaWindowMs;
    let drop = 0;
    while (drop < this.calls.length && (this.calls[drop] as number) <= edge) drop += 1;
    if (drop > 0) this.calls.splice(0, drop);
  }

  /** Why nothing may be captured at `now`, or null if a capture is allowed. */
  private blockedAt(now: number): Omit<Extract<SamplerDecision, { action: "skip" }>, "action"> | null {
    if (this.stopped) return { reason: "stopped", retryInMs: null, terminal: true };
    if (now >= this.startedAt + FRAME_SAMPLER.sessionMaxMs) {
      return { reason: "session_expired", retryInMs: null, terminal: true };
    }
    if (!framesAllowed(this.captureMode)) {
      return { reason: "frames_not_allowed", retryInMs: null, terminal: false };
    }
    if (!this.tabVisible) return { reason: "tab_hidden", retryInMs: null, terminal: false };
    if (this.inFlight) {
      const left = this.inFlight.startedAt + this.inFlightTimeoutMs - now;
      return { reason: "in_flight", retryInMs: Math.max(1, Math.ceil(left)), terminal: false };
    }
    const wait = this.nextDueAt - this.jitterToleranceMs - now;
    if (wait > 0) return { reason: "not_due", retryInMs: Math.ceil(wait), terminal: false };
    this.prune(now);
    if (this.calls.length >= FRAME_SAMPLER.maxCallsPerQuotaWindow) {
      const oldest = this.calls[this.calls.length - FRAME_SAMPLER.maxCallsPerQuotaWindow] as number;
      const until = oldest + FRAME_SAMPLER.quotaWindowMs - now;
      return { reason: "quota", retryInMs: Math.max(1, Math.ceil(until)), terminal: false };
    }
    return null;
  }

  private skipped(
    blocked: Omit<Extract<SamplerDecision, { action: "skip" }>, "action">,
  ): SamplerDecision {
    this.skipCounters[blocked.reason] += 1;
    return { action: "skip", ...blocked };
  }

  private dropped(reason: DropReason): OfferResult {
    this.counters.droppedOther += 1;
    return { action: "drop", reason };
  }
}

function nonNegative(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be >= 0`);
  return value;
}

function positive(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be > 0`);
  return value;
}
