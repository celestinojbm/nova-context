/**
 * Lifecycle of a Live Context session (docs/CONTEXT_BUFFER.md §2, §5, §6).
 *
 * Pure state machine. It does not touch chrome.*, tabCapture, the side
 * panel, the network, or the wall clock: the clock is injected. The state
 * machine does not drive the live session (utils/live.ts), which only uses
 * purgeReasonFor() behind the LIVE_FREEZE_AND_SUMMARY flag (utils/flags.ts).
 * This is the companion of context-ring.ts (PR #57): the ring
 * holds the data, this module decides when a session starts, when it must
 * warn, and when it must stop.
 *
 * States.
 *   idle      no session. Also the state after reset().
 *   active    capturing. Whether it is about to expire is derived from the
 *             clock, not a separate state.
 *   stopping  a stop was decided (user, or the hard cap) and the caller has
 *             yet to confirm the purge/teardown. Capturing is over.
 *   ended     the stop is confirmed. A new session may start from here.
 *
 *   idle ──start──▶ active ──stop / cap──▶ stopping ──confirmStopped──▶ ended
 *     ▲                                                                   │
 *     └──────────────────────────── reset ────────────────────────────────┤
 *                       start (new session, fresh clock) ◀────────────────┘
 *
 * Cap. The hard cap is 30 minutes, the same value as
 * CONTEXT_RING.sessionMaxMs. A session is active on [startedAt, startedAt +
 * 30min); at exactly 30:00.000 it is stopping with reason "limit". The cap
 * wins over a manual stop issued at or after it: the recorded reason is
 * what actually ended the session.
 *
 * Warning. `warnBeforeMs` (default 60 s) is how long before the cap the
 * indicator moves from "active" to "expiring". The warning is inclusive:
 * with 60 s it starts at 29:00.000. It is a presentation hint only and
 * never changes what the session accepts.
 *
 * Clock. The injected clock must be monotonic within a session
 * (performance.now-based, not Date.now). If it steps back, the session
 * keeps the newest value it has seen: a clock that rewinds cannot extend a
 * session past the cap. Time is only read when a method is called; nothing
 * is scheduled, so a caller that never polls still gets the right answer
 * the next time it asks.
 *
 * Stop reasons. CONTEXT_BUFFER.md §6 lists the purge triggers. The cap is
 * decided here, from the clock ("limit"). Every other trigger is detected
 * by the caller and passed to stop(reason): "manual" (user stop), and
 * "surface_close", "screen_lock", "inactivity", "panic". §3 adds one more:
 * "indicator_failure" — if the indicator cannot render, the buffer must
 * not run. The reason is kept so purgeReason matches what actually ended
 * the session; a screen lock must not be audited as a plain "session_end",
 * and an indicator that failed must not be audited as a user stop.
 *
 * Watchdog. §6: a trigger that fired without the purge being confirmed
 * within 2 s must be swept again. While stopping, `purgeOverdue` turns true
 * once the clock is LIVE_SESSION.purgeConfirmMs past the stop; the caller
 * then calls ContextRing.purge("watchdog") (idempotent: the first reason
 * sticks) and confirmStopped(). A cap noticed late is overdue at once,
 * because the purge was due at the cap, not when it was noticed.
 *
 * Indicator. CONTEXT_BUFFER.md §2: the indicator is a commitment to
 * bystanders, not a preference. It has no "silent" mode: it is invisible
 * only when no session has ever been started (or after reset()), and a
 * session that stopped keeps showing why, until reset() or a new start().
 */

import type { PurgeReason } from "./context-ring.js";

export const LIVE_SESSION = {
  /** Same value as CONTEXT_RING.sessionMaxMs. */
  maxMs: 30 * 60 * 1000,
  defaultWarnBeforeMs: 60 * 1000,
  /** §6 watchdog: a stop must be confirmed (purged) within this. */
  purgeConfirmMs: 2 * 1000,
} as const;

export type LiveSessionState = "idle" | "active" | "stopping" | "ended";

/** Triggers the caller detects and passes to stop(). The cap ("limit") is not one: the clock decides it. */
export type ExternalStopReason =
  | "manual"
  | "surface_close"
  | "screen_lock"
  | "inactivity"
  | "panic"
  | "indicator_failure";

export type StopReason = ExternalStopReason | "limit";

const EXTERNAL_STOP_REASONS: readonly ExternalStopReason[] = [
  "manual",
  "surface_close",
  "screen_lock",
  "inactivity",
  "panic",
  "indicator_failure",
];

/** What the visible indicator must show. Text is the UI's job, not ours. */
export type IndicatorKind =
  | "off"
  | "active"
  | "expiring"
  | "stopping_manual"
  | "stopping_limit"
  | "stopped_manual"
  | "stopped_limit";

export interface LiveIndicator {
  kind: IndicatorKind;
  /** False only for "off". A stopped session still has to say it stopped. */
  visible: boolean;
  /**
   * Why the session stopped. Null while idle or active. The "_manual" kinds
   * cover every stop that was not the cap; this field tells them apart.
   */
  reason: StopReason | null;
  /** Time left to the cap. 0 once the session is stopping or ended. */
  remainingMs: number;
  /** Elapsed session time, clamped to the cap. */
  elapsedMs: number;
}

export interface LiveSessionSnapshot {
  state: LiveSessionState;
  /** Clock value at start(). Null until the first session starts. */
  startedAt: number | null;
  /** Null while idle or active. */
  stopReason: StopReason | null;
  /** When the stop was decided. Null while idle or active. */
  stoppedAt: number | null;
  /** Elapsed time, clamped to the cap. Frozen once the session stops. */
  elapsedMs: number;
  remainingMs: number;
  /** Active and inside the warning window. */
  warning: boolean;
  /** Reason to hand to ContextRing.purge() once stopping. */
  purgeReason: PurgeReason | null;
  /** Stopping for at least LIVE_SESSION.purgeConfirmMs: run the watchdog purge. */
  purgeOverdue: boolean;
  indicator: LiveIndicator;
}

export type LiveSessionTransitionReason = "invalid_transition";

export type LiveSessionResult =
  | { ok: true; snapshot: LiveSessionSnapshot }
  | { ok: false; reason: LiveSessionTransitionReason; from: LiveSessionState; snapshot: LiveSessionSnapshot };

export interface LiveSessionOptions {
  /** Injected clock, in ms. Required: this module never reads one itself. */
  clock: () => number;
  /** Warning lead time. Finite, > 0 and < the cap. Default 60 s. */
  warnBeforeMs?: number;
}

export function purgeReasonFor(reason: StopReason): PurgeReason {
  switch (reason) {
    case "limit":
      return "session_cap";
    case "manual":
      return "session_end";
    default:
      return reason;
  }
}

export class LiveSession {
  readonly warnBeforeMs: number;
  private readonly clock: () => number;
  private state: LiveSessionState = "idle";
  private startedAt: number | null = null;
  private stopReason: StopReason | null = null;
  private stoppedAt: number | null = null;
  /** Newest clock value seen in this session. */
  private lastNow = 0;

  constructor(options: LiveSessionOptions) {
    if (typeof options?.clock !== "function") {
      throw new TypeError("clock must be a function");
    }
    const warn = options.warnBeforeMs ?? LIVE_SESSION.defaultWarnBeforeMs;
    if (!Number.isFinite(warn) || warn <= 0 || warn >= LIVE_SESSION.maxMs) {
      throw new RangeError("warnBeforeMs must be finite, > 0 and < the session cap");
    }
    this.clock = options.clock;
    this.warnBeforeMs = warn;
  }

  /** Apply the clock and report the session. Never changes state except by the cap. */
  snapshot(): LiveSessionSnapshot {
    const now = this.read();
    this.applyCap(now);
    return this.build();
  }

  /** idle or ended → active. A new session always starts from a fresh clock. */
  start(): LiveSessionResult {
    const now = this.read();
    if (this.state !== "idle" && this.state !== "ended") {
      this.applyCap(now);
      return this.rejected();
    }
    this.state = "active";
    this.startedAt = now;
    this.lastNow = now;
    this.stopReason = null;
    this.stoppedAt = null;
    return this.accepted();
  }

  /**
   * active → stopping, for a trigger the caller detected (default "manual").
   * At or after the cap the stop is "limit" and this is rejected.
   */
  stop(reason: ExternalStopReason = "manual"): LiveSessionResult {
    if (!EXTERNAL_STOP_REASONS.includes(reason)) {
      throw new TypeError(`unknown stop reason: ${String(reason)}`);
    }
    const now = this.read();
    this.applyCap(now);
    if (this.state !== "active") return this.rejected();
    this.state = "stopping";
    this.stopReason = reason;
    this.stoppedAt = this.lastNow;
    return this.accepted();
  }

  /** stopping → ended. Call it once the ring is purged and capture is torn down. */
  confirmStopped(): LiveSessionResult {
    const now = this.read();
    this.applyCap(now);
    if (this.state !== "stopping") return this.rejected();
    this.state = "ended";
    return this.accepted();
  }

  /** ended → idle. The indicator goes off. Rejected anywhere else: a live session is never hidden. */
  reset(): LiveSessionResult {
    const now = this.read();
    this.applyCap(now);
    if (this.state !== "ended") return this.rejected();
    this.state = "idle";
    this.startedAt = null;
    this.stopReason = null;
    this.stoppedAt = null;
    this.lastNow = 0;
    return this.accepted();
  }

  private read(): number {
    const now = this.clock();
    if (!Number.isFinite(now)) {
      throw new TypeError("clock must return a finite number");
    }
    const running = this.state === "active" || this.state === "stopping";
    if (running && this.startedAt !== null && now < this.startedAt) {
      throw new RangeError("clock is before the session start");
    }
    return now;
  }

  private applyCap(now: number): void {
    if (this.startedAt === null) return;
    // The clock keeps moving while stopping, so the watchdog can see an
    // unconfirmed purge. It never moves stoppedAt or the frozen duration.
    if ((this.state === "active" || this.state === "stopping") && now > this.lastNow) {
      this.lastNow = now;
    }
    if (this.state !== "active") return;
    if (this.lastNow - this.startedAt >= LIVE_SESSION.maxMs) {
      this.state = "stopping";
      this.stopReason = "limit";
      this.stoppedAt = this.startedAt + LIVE_SESSION.maxMs;
    }
  }

  private elapsed(): number {
    if (this.startedAt === null || this.state === "idle") return 0;
    const end = this.stoppedAt ?? this.lastNow;
    return Math.min(LIVE_SESSION.maxMs, Math.max(0, end - this.startedAt));
  }

  private accepted(): LiveSessionResult {
    return { ok: true, snapshot: this.build() };
  }

  private rejected(): LiveSessionResult {
    return {
      ok: false,
      reason: "invalid_transition",
      from: this.state,
      snapshot: this.build(),
    };
  }

  private build(): LiveSessionSnapshot {
    const elapsedMs = this.elapsed();
    const live = this.state === "active";
    const remainingMs = live ? LIVE_SESSION.maxMs - elapsedMs : 0;
    const warning = live && remainingMs <= this.warnBeforeMs;
    const purgeOverdue =
      this.state === "stopping" &&
      this.stoppedAt !== null &&
      this.lastNow - this.stoppedAt >= LIVE_SESSION.purgeConfirmMs;
    return {
      state: this.state,
      startedAt: this.startedAt,
      stopReason: this.stopReason,
      stoppedAt: this.stoppedAt,
      elapsedMs,
      remainingMs,
      warning,
      purgeReason:
        this.state === "stopping" || this.state === "ended"
          ? purgeReasonFor(this.stopReason ?? "manual")
          : null,
      purgeOverdue,
      indicator: {
        kind: this.indicatorKind(warning),
        visible: this.state !== "idle",
        reason: this.stopReason,
        remainingMs,
        elapsedMs,
      },
    };
  }

  private indicatorKind(warning: boolean): IndicatorKind {
    switch (this.state) {
      case "idle":
        return "off";
      case "active":
        return warning ? "expiring" : "active";
      case "stopping":
        return this.stopReason === "limit" ? "stopping_limit" : "stopping_manual";
      case "ended":
        return this.stopReason === "limit" ? "stopped_limit" : "stopped_manual";
    }
  }
}
