import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_RING } from "./context-ring.js";
import { LIVE_SESSION, LiveSession, purgeReasonFor } from "./live-session.js";

/**
 * Simulated clock only. The session reads time through the injected clock;
 * a spy on Date.now returning 0 would break the suite if it ever used it.
 */

const T0 = 5_000;
const CAP = LIVE_SESSION.maxMs;
const MIN = 60_000;

function setup(warnBeforeMs?: number) {
  let t = T0;
  const clock = vi.fn(() => t);
  const session = new LiveSession({ clock, ...(warnBeforeMs !== undefined ? { warnBeforeMs } : {}) });
  return {
    session,
    clock,
    at(ms: number) {
      t = T0 + ms;
    },
    raw(value: number) {
      t = value;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("constants", () => {
  it("matches the ring cap: 30 minutes", () => {
    expect(LIVE_SESSION.maxMs).toBe(30 * 60 * 1000);
    expect(LIVE_SESSION.maxMs).toBe(CONTEXT_RING.sessionMaxMs);
    expect(LIVE_SESSION.defaultWarnBeforeMs).toBe(60_000);
  });
});

describe("construction", () => {
  it("requires an injected clock", () => {
    expect(() => new LiveSession({} as never)).toThrow(TypeError);
    expect(() => new LiveSession(undefined as never)).toThrow(TypeError);
  });

  it("validates the warning lead time", () => {
    const clock = () => 0;
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, CAP, CAP + 1]) {
      expect(() => new LiveSession({ clock, warnBeforeMs: bad }), String(bad)).toThrow(RangeError);
    }
    expect(new LiveSession({ clock }).warnBeforeMs).toBe(60_000);
    expect(new LiveSession({ clock, warnBeforeMs: CAP - 1 }).warnBeforeMs).toBe(CAP - 1);
  });

  it("starts idle with the indicator off", () => {
    const { session, clock } = setup();
    expect(clock).not.toHaveBeenCalled();
    const snap = session.snapshot();
    expect(snap).toMatchObject({
      state: "idle",
      startedAt: null,
      stopReason: null,
      stoppedAt: null,
      elapsedMs: 0,
      remainingMs: 0,
      warning: false,
      purgeReason: null,
      indicator: { kind: "off", visible: false, remainingMs: 0, elapsedMs: 0 },
    });
  });
});

describe("start", () => {
  it("idle → active with the full 30 minutes ahead", () => {
    const { session } = setup();
    const result = session.start();
    expect(result.ok).toBe(true);
    expect(result.snapshot).toMatchObject({
      state: "active",
      startedAt: T0,
      elapsedMs: 0,
      remainingMs: CAP,
      warning: false,
      indicator: { kind: "active", visible: true, remainingMs: CAP, elapsedMs: 0 },
    });
  });

  it("tracks elapsed and remaining time from the injected clock", () => {
    const { session, at } = setup();
    session.start();
    at(10 * MIN);
    expect(session.snapshot()).toMatchObject({
      state: "active",
      elapsedMs: 10 * MIN,
      remainingMs: 20 * MIN,
      warning: false,
    });
  });
});

describe("30-minute cap", () => {
  it("is still active one millisecond before the cap", () => {
    const { session, at } = setup();
    session.start();
    at(CAP - 1);
    const snap = session.snapshot();
    expect(snap.state).toBe("active");
    expect(snap.remainingMs).toBe(1);
    expect(snap.stopReason).toBeNull();
  });

  it("stops with reason limit at exactly 30:00.000", () => {
    const { session, at } = setup();
    session.start();
    at(CAP);
    const snap = session.snapshot();
    expect(snap).toMatchObject({
      state: "stopping",
      stopReason: "limit",
      stoppedAt: T0 + CAP,
      elapsedMs: CAP,
      remainingMs: 0,
      warning: false,
      purgeReason: "session_cap",
      indicator: { kind: "stopping_limit", visible: true, remainingMs: 0, elapsedMs: CAP },
    });
  });

  it("stays at the cap however late it is noticed", () => {
    const { session, at } = setup();
    session.start();
    at(CAP + 7 * MIN);
    const snap = session.snapshot();
    expect(snap.stopReason).toBe("limit");
    expect(snap.stoppedAt).toBe(T0 + CAP);
    expect(snap.elapsedMs).toBe(CAP);
    at(CAP + 8 * MIN);
    const done = session.confirmStopped();
    expect(done.ok).toBe(true);
    expect(done.snapshot).toMatchObject({
      state: "ended",
      stopReason: "limit",
      elapsedMs: CAP,
      indicator: { kind: "stopped_limit", visible: true, remainingMs: 0 },
    });
  });

  it("applies the cap on any call, even without polling in between", () => {
    const { session, at } = setup();
    session.start();
    at(CAP + 1);
    const result = session.confirmStopped();
    expect(result.ok).toBe(true);
    expect(result.snapshot.stopReason).toBe("limit");
  });

  it("wins over a manual stop issued at the cap", () => {
    const { session, at } = setup();
    session.start();
    at(CAP);
    const result = session.stop();
    expect(result).toMatchObject({ ok: false, reason: "invalid_transition", from: "stopping" });
    expect(result.snapshot.stopReason).toBe("limit");
  });

  it("a manual stop one millisecond before the cap is manual", () => {
    const { session, at } = setup();
    session.start();
    at(CAP - 1);
    const result = session.stop();
    expect(result.ok).toBe(true);
    expect(result.snapshot).toMatchObject({ stopReason: "manual", elapsedMs: CAP - 1 });
  });

  it("cannot be extended by a clock that steps back", () => {
    const { session, at } = setup();
    session.start();
    at(CAP - 10 * MIN);
    expect(session.snapshot().remainingMs).toBe(10 * MIN);
    at(CAP - 20 * MIN);
    const back = session.snapshot();
    expect(back.elapsedMs).toBe(CAP - 10 * MIN);
    expect(back.remainingMs).toBe(10 * MIN);
    at(CAP);
    expect(session.snapshot().stopReason).toBe("limit");
  });
});

describe("warning before the cap", () => {
  it("defaults to 60 s, inclusive", () => {
    const { session, at } = setup();
    session.start();
    at(CAP - MIN - 1);
    expect(session.snapshot()).toMatchObject({ warning: false, indicator: { kind: "active" } });
    at(CAP - MIN);
    expect(session.snapshot()).toMatchObject({
      state: "active",
      warning: true,
      remainingMs: MIN,
      indicator: { kind: "expiring", visible: true, remainingMs: MIN },
    });
    at(CAP - 1);
    expect(session.snapshot()).toMatchObject({ warning: true, indicator: { kind: "expiring" } });
  });

  it("is configurable", () => {
    const { session, at } = setup(5 * MIN);
    session.start();
    at(CAP - 5 * MIN - 1);
    expect(session.snapshot().warning).toBe(false);
    at(CAP - 5 * MIN);
    expect(session.snapshot().warning).toBe(true);
    expect(session.snapshot().indicator.kind).toBe("expiring");
  });

  it("does not stop or change what the session does", () => {
    const { session, at } = setup();
    session.start();
    at(CAP - 30_000);
    const snap = session.snapshot();
    expect(snap.state).toBe("active");
    expect(snap.stopReason).toBeNull();
    expect(snap.purgeReason).toBeNull();
  });

  it("is gone once the session is stopping", () => {
    const { session, at } = setup();
    session.start();
    at(CAP - 30_000);
    session.stop();
    expect(session.snapshot()).toMatchObject({ warning: false, indicator: { kind: "stopping_manual" } });
  });

  it("a warning window as wide as almost the whole session warns from the start", () => {
    const { session } = setup(CAP - 1);
    session.start();
    expect(session.snapshot()).toMatchObject({ warning: false });
    const { session: other, at } = setup(CAP - 1);
    other.start();
    at(1);
    expect(other.snapshot()).toMatchObject({ warning: true });
  });
});

describe("manual stop", () => {
  it("active → stopping → ended, freezing the duration", () => {
    const { session, at } = setup();
    session.start();
    at(4 * MIN);
    const stopping = session.stop();
    expect(stopping.ok).toBe(true);
    expect(stopping.snapshot).toMatchObject({
      state: "stopping",
      stopReason: "manual",
      stoppedAt: T0 + 4 * MIN,
      elapsedMs: 4 * MIN,
      remainingMs: 0,
      purgeReason: "session_end",
      indicator: { kind: "stopping_manual", visible: true, remainingMs: 0 },
    });
    at(4 * MIN + 800);
    const ended = session.confirmStopped();
    expect(ended.ok).toBe(true);
    expect(ended.snapshot).toMatchObject({
      state: "ended",
      stopReason: "manual",
      elapsedMs: 4 * MIN,
      purgeReason: "session_end",
      indicator: { kind: "stopped_manual", visible: true },
    });
    at(20 * MIN);
    expect(session.snapshot().elapsedMs).toBe(4 * MIN);
  });

  it("keeps the stopped indicator visible until reset or a new start", () => {
    const { session, at } = setup();
    session.start();
    at(MIN);
    session.stop();
    session.confirmStopped();
    at(25 * MIN);
    expect(session.snapshot().indicator).toMatchObject({ kind: "stopped_manual", visible: true });
  });

  it("is not idempotent: a second stop is an invalid transition", () => {
    const { session, at } = setup();
    session.start();
    at(MIN);
    session.stop();
    at(2 * MIN);
    const again = session.stop();
    expect(again).toMatchObject({ ok: false, reason: "invalid_transition", from: "stopping" });
    expect(again.snapshot.stoppedAt).toBe(T0 + MIN);
  });
});

describe("restart", () => {
  it("starts a fresh session from ended, with a fresh clock and nothing carried over", () => {
    const { session, at } = setup();
    session.start();
    at(CAP);
    session.snapshot();
    session.confirmStopped();
    at(CAP + 3 * MIN);
    const again = session.start();
    expect(again.ok).toBe(true);
    expect(again.snapshot).toMatchObject({
      state: "active",
      startedAt: T0 + CAP + 3 * MIN,
      stopReason: null,
      stoppedAt: null,
      elapsedMs: 0,
      remainingMs: CAP,
      purgeReason: null,
      indicator: { kind: "active", visible: true },
    });
    at(CAP + 3 * MIN + CAP - 1);
    expect(session.snapshot().state).toBe("active");
    at(CAP + 3 * MIN + CAP);
    expect(session.snapshot().stopReason).toBe("limit");
  });

  it("accepts a restart whose clock is below the previous session's start", () => {
    const { session, raw } = setup();
    raw(9_000_000);
    session.start();
    raw(9_000_100);
    session.stop();
    session.confirmStopped();
    raw(10);
    expect(session.start().ok).toBe(true);
    expect(session.snapshot().startedAt).toBe(10);
  });

  it("reset() takes ended → idle and turns the indicator off", () => {
    const { session, at } = setup();
    session.start();
    at(MIN);
    session.stop();
    session.confirmStopped();
    const result = session.reset();
    expect(result.ok).toBe(true);
    expect(result.snapshot).toMatchObject({
      state: "idle",
      startedAt: null,
      stopReason: null,
      elapsedMs: 0,
      indicator: { kind: "off", visible: false },
    });
    expect(session.start().ok).toBe(true);
  });
});

describe("invalid transitions", () => {
  it("never mutate the session", () => {
    const { session, at } = setup();
    expect(session.stop()).toMatchObject({ ok: false, from: "idle" });
    expect(session.confirmStopped()).toMatchObject({ ok: false, from: "idle" });
    expect(session.reset()).toMatchObject({ ok: false, from: "idle" });
    expect(session.snapshot().state).toBe("idle");

    session.start();
    at(MIN);
    expect(session.start()).toMatchObject({ ok: false, reason: "invalid_transition", from: "active" });
    expect(session.confirmStopped()).toMatchObject({ ok: false, from: "active" });
    expect(session.reset()).toMatchObject({ ok: false, from: "active" });
    expect(session.snapshot()).toMatchObject({ state: "active", startedAt: T0, elapsedMs: MIN });

    session.stop();
    expect(session.start()).toMatchObject({ ok: false, from: "stopping" });
    expect(session.reset()).toMatchObject({ ok: false, from: "stopping" });
    expect(session.snapshot()).toMatchObject({ state: "stopping", stopReason: "manual" });

    session.confirmStopped();
    expect(session.stop()).toMatchObject({ ok: false, from: "ended" });
    expect(session.confirmStopped()).toMatchObject({ ok: false, from: "ended" });
    expect(session.snapshot()).toMatchObject({ state: "ended", stopReason: "manual" });
  });

  it("never lets a live session be hidden: reset is rejected unless ended", () => {
    const { session } = setup();
    session.start();
    const result = session.reset();
    expect(result.ok).toBe(false);
    expect(result.snapshot.indicator.visible).toBe(true);
  });

  it("a rejected start at the cap still reports the cap", () => {
    const { session, at } = setup();
    session.start();
    at(CAP);
    const result = session.start();
    expect(result).toMatchObject({ ok: false, from: "stopping" });
    expect(result.snapshot.stopReason).toBe("limit");
  });
});

describe("indicator", () => {
  it("is visible in every state except idle", () => {
    const { session, at } = setup();
    const seen: Array<[string, boolean]> = [];
    const note = () => {
      const { kind, visible } = session.snapshot().indicator;
      seen.push([kind, visible]);
    };
    note();
    session.start();
    note();
    at(CAP - MIN);
    note();
    session.stop();
    note();
    session.confirmStopped();
    note();
    session.reset();
    note();
    expect(seen).toEqual([
      ["off", false],
      ["active", true],
      ["expiring", true],
      ["stopping_manual", true],
      ["stopped_manual", true],
      ["off", false],
    ]);
  });

  it("walks active → expiring → stopping_limit → stopped_limit", () => {
    const { session, at } = setup();
    session.start();
    const kinds: string[] = [];
    for (const ms of [0, CAP - MIN - 1, CAP - MIN, CAP - 1, CAP]) {
      at(ms);
      kinds.push(session.snapshot().indicator.kind);
    }
    session.confirmStopped();
    kinds.push(session.snapshot().indicator.kind);
    expect(kinds).toEqual([
      "active",
      "active",
      "expiring",
      "expiring",
      "stopping_limit",
      "stopped_limit",
    ]);
  });

  it("is consistent with the session state in every snapshot", () => {
    const { session, at } = setup();
    session.start();
    for (const ms of [0, MIN, CAP - MIN, CAP - 1, CAP, CAP + 1]) {
      at(ms);
      const snap = session.snapshot();
      expect(snap.indicator.remainingMs).toBe(snap.remainingMs);
      expect(snap.indicator.elapsedMs).toBe(snap.elapsedMs);
      expect(snap.elapsedMs + snap.remainingMs <= CAP).toBe(true);
      expect(snap.indicator.visible).toBe(snap.state !== "idle");
    }
  });
});

describe("purge reasons", () => {
  it("map onto the ring's PurgeReason", () => {
    expect(purgeReasonFor("manual")).toBe("session_end");
    expect(purgeReasonFor("limit")).toBe("session_cap");
  });
});

describe("bad clock", () => {
  it("rejects a non-finite clock without changing state", () => {
    const { session, raw, at } = setup();
    session.start();
    at(MIN);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      raw(bad);
      expect(() => session.snapshot()).toThrow(TypeError);
      expect(() => session.stop()).toThrow(TypeError);
      expect(() => session.start()).toThrow(TypeError);
    }
    at(MIN);
    expect(session.snapshot()).toMatchObject({ state: "active", elapsedMs: MIN });
  });

  it("rejects a clock before the session start while it is running", () => {
    const { session, raw } = setup();
    session.start();
    raw(T0 - 1);
    expect(() => session.snapshot()).toThrow(RangeError);
    expect(() => session.stop()).toThrow(RangeError);
    raw(T0);
    expect(session.snapshot().state).toBe("active");
  });

  it("a non-finite clock on an idle session throws too", () => {
    const { session, raw } = setup();
    raw(Number.NaN);
    expect(() => session.snapshot()).toThrow(TypeError);
  });
});

describe("purity", () => {
  it("does not read the wall clock", () => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(0);
    const { session, at } = setup();
    session.start();
    at(CAP);
    expect(session.snapshot().stopReason).toBe("limit");
    expect(spy).not.toHaveBeenCalled();
  });

  it("is deterministic for the same clock readings", () => {
    const run = () => {
      const { session, at } = setup();
      session.start();
      at(CAP - 30_000);
      return session.snapshot();
    };
    expect(run()).toEqual(run());
  });

  it("returns snapshots that cannot mutate the session", () => {
    const { session, at } = setup();
    session.start();
    const snap = session.snapshot();
    (snap as { state: string }).state = "ended";
    (snap.indicator as { visible: boolean }).visible = false;
    at(MIN);
    expect(session.snapshot()).toMatchObject({ state: "active", indicator: { visible: true } });
  });
});

describe("unwired", () => {
  it("is not imported by the live session, the panel, the background or the manifest", () => {
    const root = resolve(import.meta.dirname, "..");
    const files = [
      "utils/live.ts",
      "entrypoints/background.ts",
      "entrypoints/sidepanel/App.tsx",
      "entrypoints/sidepanel/LivePanel.tsx",
      "entrypoints/sidepanel/main.tsx",
      "wxt.config.ts",
    ];
    for (const rel of files) {
      expect(readFileSync(resolve(root, rel), "utf8"), rel).not.toContain("live-session");
    }
    expect(readFileSync(resolve(root, "wxt.config.ts"), "utf8")).not.toContain("tabCapture");
  });

  it("the module touches no browser API, network or wall clock", () => {
    const src = readFileSync(resolve(import.meta.dirname, "live-session.ts"), "utf8")
      .split("\n")
      .filter((line) => !/^\s*(\/\*\*|\*|\/\/)/.test(line))
      .join("\n");
    for (const banned of [
      "chrome.",
      "fetch(",
      "sendBeacon",
      "Date.now",
      "performance.now",
      "setTimeout",
      "setInterval",
      "XMLHttpRequest",
      "WebSocket",
    ]) {
      expect(src, banned).not.toContain(banned);
    }
  });
});

describe("stop reasons beyond manual (CONTEXT_BUFFER.md §6)", () => {
  const triggers = [
    ["surface_close", "surface_close"],
    ["screen_lock", "screen_lock"],
    ["inactivity", "inactivity"],
    ["panic", "panic"],
    // §3: "indicator failure is a purge trigger, not a cosmetic bug".
    ["indicator_failure", "indicator_failure"],
  ] as const;

  for (const [reason, purge] of triggers) {
    it(`stop("${reason}") is recorded and purges with "${purge}", not session_end`, () => {
      const { session, at } = setup();
      session.start();
      at(5 * MIN);
      const result = session.stop(reason);
      expect(result.ok).toBe(true);
      expect(result.snapshot).toMatchObject({
        state: "stopping",
        stopReason: reason,
        stoppedAt: T0 + 5 * MIN,
        elapsedMs: 5 * MIN,
        purgeReason: purge,
        indicator: { kind: "stopping_manual", visible: true, reason },
      });
      at(5 * MIN + 1);
      expect(session.confirmStopped().snapshot).toMatchObject({
        state: "ended",
        stopReason: reason,
        purgeReason: purge,
        indicator: { kind: "stopped_manual", visible: true, reason },
      });
    });
  }

  it("defaults to manual → session_end", () => {
    const { session, at } = setup();
    session.start();
    at(MIN);
    expect(session.stop().snapshot).toMatchObject({ stopReason: "manual", purgeReason: "session_end" });
  });

  it("the cap still wins over a trigger reported at or after it", () => {
    const { session, at } = setup();
    session.start();
    at(CAP);
    const result = session.stop("screen_lock");
    expect(result.ok).toBe(false);
    expect(result.snapshot).toMatchObject({
      stopReason: "limit",
      purgeReason: "session_cap",
      indicator: { kind: "stopping_limit", reason: "limit" },
    });
  });

  it("the first reason sticks: a later panic cannot rewrite it", () => {
    const { session, at } = setup();
    session.start();
    at(MIN);
    session.stop("screen_lock");
    const again = session.stop("panic");
    expect(again.ok).toBe(false);
    expect(again.snapshot.purgeReason).toBe("screen_lock");
  });

  it("rejects unknown reasons, and 'limit' (only the clock decides the cap), without mutating", () => {
    const { session, at } = setup();
    session.start();
    at(MIN);
    for (const bad of ["limit", "watchdog", "session_end", "", undefined as never]) {
      if (bad === undefined) continue;
      expect(() => session.stop(bad as never), String(bad)).toThrow(TypeError);
    }
    expect(session.snapshot()).toMatchObject({ state: "active", stopReason: null });
  });

  it("indicator.reason is null while idle or active", () => {
    const { session } = setup();
    expect(session.snapshot().indicator.reason).toBeNull();
    session.start();
    expect(session.snapshot().indicator.reason).toBeNull();
  });

  it("purgeReasonFor covers every stop reason", () => {
    expect(purgeReasonFor("manual")).toBe("session_end");
    expect(purgeReasonFor("limit")).toBe("session_cap");
    expect(purgeReasonFor("surface_close")).toBe("surface_close");
    expect(purgeReasonFor("screen_lock")).toBe("screen_lock");
    expect(purgeReasonFor("inactivity")).toBe("inactivity");
    expect(purgeReasonFor("panic")).toBe("panic");
    expect(purgeReasonFor("indicator_failure")).toBe("indicator_failure");
  });
});

describe("watchdog: unconfirmed purge (CONTEXT_BUFFER.md §3, §6)", () => {
  it("is 2 seconds", () => {
    expect(LIVE_SESSION.purgeConfirmMs).toBe(2_000);
  });

  it("is not overdue at 1.999 s after a stop, overdue at exactly 2 s", () => {
    const { session, at } = setup();
    session.start();
    at(MIN);
    session.stop("panic");
    at(MIN + 1_999);
    expect(session.snapshot()).toMatchObject({ state: "stopping", purgeOverdue: false });
    at(MIN + 2_000);
    expect(session.snapshot()).toMatchObject({ state: "stopping", purgeOverdue: true });
  });

  it("does not move the frozen duration or stoppedAt while waiting", () => {
    const { session, at } = setup();
    session.start();
    at(MIN);
    session.stop();
    at(MIN + 10_000);
    expect(session.snapshot()).toMatchObject({
      stoppedAt: T0 + MIN,
      elapsedMs: MIN,
      remainingMs: 0,
      indicator: { elapsedMs: MIN, remainingMs: 0 },
    });
  });

  it("a cap noticed late is already overdue: the purge was due at the cap", () => {
    const { session, at } = setup();
    session.start();
    at(CAP + 1_999);
    expect(session.snapshot()).toMatchObject({ stopReason: "limit", purgeOverdue: false });
    at(CAP + 5 * MIN);
    expect(session.snapshot()).toMatchObject({ stopReason: "limit", purgeOverdue: true });
  });

  it("a clock that steps back cannot clear an overdue purge", () => {
    const { session, at } = setup();
    session.start();
    at(MIN);
    session.stop();
    at(MIN + 3_000);
    expect(session.snapshot().purgeOverdue).toBe(true);
    at(MIN + 500);
    expect(session.snapshot().purgeOverdue).toBe(true);
  });

  it("is false in every state but stopping", () => {
    const { session, at } = setup();
    expect(session.snapshot().purgeOverdue).toBe(false);
    session.start();
    at(MIN);
    expect(session.snapshot().purgeOverdue).toBe(false);
    session.stop();
    at(MIN + 5_000);
    expect(session.confirmStopped().snapshot.purgeOverdue).toBe(false);
    expect(session.reset().snapshot.purgeOverdue).toBe(false);
  });
});
