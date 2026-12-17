import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LIVE_LIMITS } from "@nova/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_RING, ContextRing } from "./context-ring.js";
import { LIVE_SESSION } from "./live-session.js";
import {
  FRAME_SAMPLER,
  FrameSampler,
  frameSignature,
  MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND,
  type FrameSamplerOptions,
  type SamplerDecision,
} from "./frame-sampler.js";

/**
 * Simulated clock only. The sampler reads time through the injected clock;
 * a spy on Date.now returning 0 would break the suite if it ever used it.
 */

const T0 = 7_000;
const CAP = LIVE_LIMITS.sessionMaxMs;

function setup(options: Partial<FrameSamplerOptions> = {}) {
  let t = T0;
  const clock = vi.fn(() => t);
  const sampler = new FrameSampler({ clock, ...options });
  return {
    sampler,
    clock,
    at(ms: number) {
      t = T0 + ms;
    },
    raw(value: number) {
      t = value;
    },
  };
}

function frame(n: number, size = 64): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (n * 31 + i * 7) & 0xff;
  return bytes;
}

function expectCapture(d: SamplerDecision): number {
  expect(d.action).toBe("capture");
  if (d.action !== "capture") throw new Error("expected capture");
  return d.captureId;
}

function expectSkip(d: SamplerDecision, reason: string) {
  expect(d).toMatchObject({ action: "skip", reason });
  if (d.action !== "skip") throw new Error("expected skip");
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("constants", () => {
  it("reuses the existing limits instead of duplicating them", () => {
    expect(FRAME_SAMPLER.intervalMs).toBe(1_000);
    expect(FRAME_SAMPLER.intervalMs).toBe(CONTEXT_RING.frameIntervalMs);
    expect(FRAME_SAMPLER.sessionMaxMs).toBe(30 * 60 * 1000);
    expect(FRAME_SAMPLER.sessionMaxMs).toBe(LIVE_LIMITS.sessionMaxMs);
    expect(FRAME_SAMPLER.sessionMaxMs).toBe(CONTEXT_RING.sessionMaxMs);
    expect(FRAME_SAMPLER.sessionMaxMs).toBe(LIVE_SESSION.maxMs);
  });

  it("mirrors chrome.tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND (2, Chrome 92+)", () => {
    expect(MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND).toBe(2);
    expect(FRAME_SAMPLER.maxCallsPerQuotaWindow).toBe(MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND);
    // 1 fps must fit under the quota with room for an instant capture.
    expect(1000 / FRAME_SAMPLER.intervalMs).toBeLessThan(MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND);
  });

  it("is pure: no chrome.*, no Date.now, no timers, no wiring", () => {
    const src = readFileSync(resolve(__dirname, "frame-sampler.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bchrome\b/);
    expect(code).not.toMatch(/Date\.now|performance\.now/);
    expect(code).not.toMatch(/setTimeout|setInterval|requestAnimationFrame/);
    expect(code).not.toMatch(/\bfetch\(/);
  });
});

describe("cadence at 1 fps", () => {
  it("captures at once, then once per second", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    expect(h.sampler.offer(id, frame(1)).action).toBe("keep");
    h.at(500);
    const wait = expectSkip(h.sampler.tick(), "not_due");
    expect(wait.retryInMs).toBe(475); // due at 1000, 25 ms tolerance
    expect(wait.terminal).toBe(false);
    h.at(1_000);
    expectCapture(h.sampler.tick());
  });

  it("produces 60 captures in 60 seconds of ticks every 250 ms", () => {
    const h = setup();
    let captures = 0;
    for (let ms = 0; ms < 60_000; ms += 250) {
      h.at(ms);
      const d = h.sampler.tick();
      if (d.action === "capture") {
        captures += 1;
        h.sampler.offer(d.captureId, frame(captures));
      }
    }
    expect(captures).toBe(60);
  });

  it("does not drift when a timer fires a little late each time", () => {
    const h = setup();
    const at: number[] = [];
    for (let ms = 0; ms < 9_900; ms += 10) {
      h.at(ms + (ms % 3)); // jitter inside the poll step
      const d = h.sampler.tick();
      if (d.action === "capture") {
        at.push(d.at - T0);
        h.sampler.offer(d.captureId, frame(at.length));
      }
    }
    expect(at).toHaveLength(10);
    for (let i = 1; i < at.length; i++) {
      expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(970);
      expect(at[i]! - at[i - 1]!).toBeLessThanOrEqual(1_030);
    }
  });

  it("does not alternate capture/skip under setInterval(1000) with early ticks", () => {
    const h = setup();
    let captures = 0;
    for (let i = 0; i < 20; i++) {
      h.at(i * 1_000 - (i === 0 ? 0 : 7)); // every tick 7 ms early
      const d = h.sampler.tick();
      if (d.action === "capture") {
        captures += 1;
        h.sampler.offer(d.captureId, frame(i));
      }
    }
    expect(captures).toBe(20);
  });

  it("does not catch up after a long stall: one frame, then back to the grid", () => {
    const h = setup();
    const first = expectCapture(h.sampler.tick());
    h.sampler.offer(first, frame(1));
    h.at(10_500); // ten missed seconds
    const late = expectCapture(h.sampler.tick());
    h.sampler.offer(late, frame(2));
    expectSkip(h.sampler.tick(), "not_due");
    h.at(11_000);
    expectSkip(h.sampler.tick(), "not_due"); // re-anchored at 10_500, next 11_500
    h.at(11_500);
    expectCapture(h.sampler.tick());
  });
});

describe("no overlapping captures", () => {
  it("skips the tick while a capture is in flight instead of queuing it", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    h.at(1_000);
    const skip = expectSkip(h.sampler.tick(), "in_flight");
    expect(skip.retryInMs).toBe(FRAME_SAMPLER.defaultInFlightTimeoutMs - 1_000);
    h.at(1_800);
    h.sampler.offer(id, frame(1));
    // The skipped second is not owed: the next capture is one, on the grid.
    expectCapture(h.sampler.tick());
    expectSkip(h.sampler.tick(), "in_flight");
  });

  it("a slow capture of 3.4 s yields one frame, not a backlog", () => {
    const h = setup();
    const slow = expectCapture(h.sampler.tick());
    for (const ms of [1_000, 2_000, 3_000]) {
      h.at(ms);
      expectSkip(h.sampler.tick(), "in_flight");
    }
    h.at(3_400);
    h.sampler.offer(slow, frame(1));
    expectCapture(h.sampler.tick());
    expectSkip(h.sampler.tick(), "in_flight");
    expect(h.sampler.stats().captures).toBe(2);
  });

  it("fail() frees the slot but the failed call still counts toward cadence and quota", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    h.at(100);
    h.sampler.fail(id);
    expect(h.sampler.stats().failed).toBe(1);
    expectSkip(h.sampler.tick(), "not_due");
    h.at(1_000);
    expectCapture(h.sampler.tick());
  });

  it("abandons a hung capture after the timeout so sampling resumes", () => {
    const h = setup({ inFlightTimeoutMs: 3_000 });
    const hung = expectCapture(h.sampler.tick());
    h.at(2_999);
    expectSkip(h.sampler.tick(), "in_flight");
    h.at(3_000);
    const next = expectCapture(h.sampler.tick());
    expect(next).not.toBe(hung);
    expect(h.sampler.stats().abandoned).toBe(1);
    // The hung capture finally answers: stale, never kept.
    expect(h.sampler.offer(hung, frame(1))).toEqual({ action: "drop", reason: "stale_capture" });
  });

  it("ignores reports for an unknown or already settled capture", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    expect(h.sampler.offer(id, frame(1)).action).toBe("keep");
    expect(h.sampler.offer(id, frame(2))).toEqual({ action: "drop", reason: "stale_capture" });
    expect(h.sampler.offer(999, frame(3))).toEqual({ action: "drop", reason: "stale_capture" });
    h.sampler.fail(999);
    expect(h.sampler.stats().failed).toBe(0);
  });
});

describe("Chrome captureVisibleTab quota", () => {
  it("never grants more than MAX calls in any 1000 ms window", () => {
    const h = setup({ jitterToleranceMs: 0 });
    const grants: number[] = [];
    // Hammer the sampler every 5 ms for 30 s.
    for (let ms = 0; ms <= 30_000; ms += 5) {
      h.at(ms);
      const d = h.sampler.tick();
      if (d.action === "capture") {
        grants.push(ms);
        h.sampler.offer(d.captureId, frame(grants.length));
      }
    }
    for (const g of grants) {
      const inWindow = grants.filter((x) => x > g - 1_000 && x <= g).length;
      expect(inWindow).toBeLessThanOrEqual(MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND);
    }
    expect(grants).toHaveLength(31);
  });

  it("holds a capture back when external captures spent the quota, and says when to retry", () => {
    const h = setup();
    const first = expectCapture(h.sampler.tick());
    h.sampler.offer(first, frame(1));
    h.at(950);
    h.sampler.noteExternalCapture(); // instant capture: 2nd call in the window
    h.at(990); // on time (within the jitter tolerance), but the window holds 2 calls
    const blocked = expectSkip(h.sampler.tick(), "quota");
    // The call at t=0 leaves the window at t=1000.
    expect(blocked.retryInMs).toBe(10);
    h.at(1_000);
    expectCapture(h.sampler.tick());
  });

  it("two external calls in a window block until the older one expires", () => {
    const h = setup();
    h.sampler.noteExternalCapture();
    h.at(100);
    h.sampler.noteExternalCapture();
    h.at(200);
    const blocked = expectSkip(h.sampler.tick(), "quota");
    expect(blocked.retryInMs).toBe(800);
    h.at(990);
    expectSkip(h.sampler.tick(), "quota");
    h.at(1_000);
    expectCapture(h.sampler.tick()); // the call at 0 is exactly 1000 ms old: it left the window
  });
});

describe("pause: hidden tab and capture mode", () => {
  it("does not capture while the tab is hidden, and resumes at once with one frame", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    h.sampler.offer(id, frame(1));
    h.sampler.setTabVisible(false);
    for (let s = 1; s <= 10; s++) {
      h.at(s * 1_000);
      const d = expectSkip(h.sampler.tick(), "tab_hidden");
      expect(d.retryInMs).toBeNull();
      expect(d.terminal).toBe(false);
    }
    h.sampler.setTabVisible(true);
    expectCapture(h.sampler.tick());
    expectSkip(h.sampler.tick(), "in_flight");
    expect(h.sampler.stats().captures).toBe(2);
  });

  it("starts paused when the tab starts hidden", () => {
    const h = setup({ tabVisible: false });
    expectSkip(h.sampler.tick(), "tab_hidden");
  });

  it.each(["full", "blurred"] as const)("captures in %s mode", (mode) => {
    const h = setup({ captureMode: mode });
    expectCapture(h.sampler.tick());
  });

  it("never captures in text_only mode (framesAllowed is false)", () => {
    const h = setup({ captureMode: "text_only" });
    for (let s = 0; s < 5; s++) {
      h.at(s * 1_000);
      expectSkip(h.sampler.tick(), "frames_not_allowed");
    }
    expect(h.sampler.stats().captures).toBe(0);
  });

  it("follows a mode change in both directions", () => {
    const h = setup();
    h.sampler.setCaptureMode("text_only");
    expectSkip(h.sampler.tick(), "frames_not_allowed");
    h.sampler.setCaptureMode("blurred");
    expectCapture(h.sampler.tick());
  });

  it("drops a frame that comes back after the mode went to text_only", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    h.sampler.setCaptureMode("text_only");
    h.at(300);
    expect(h.sampler.offer(id, frame(1))).toEqual({ action: "drop", reason: "frames_not_allowed" });
  });

  it("drops a frame that comes back after the tab was hidden (it may show another tab)", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    h.sampler.setTabVisible(false);
    h.at(300);
    expect(h.sampler.offer(id, frame(1))).toEqual({ action: "drop", reason: "tab_hidden" });
    // The dropped frame is not remembered: the same bytes are kept later.
    h.sampler.setTabVisible(true);
    h.at(1_000);
    const again = expectCapture(h.sampler.tick());
    expect(h.sampler.offer(again, frame(1))).toMatchObject({ action: "keep", reason: "first" });
  });

  it("drops a frame whose tab was hidden mid-flight even if it is visible again on return", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    h.at(100);
    h.sampler.setTabVisible(false); // another tab may be on screen now
    h.at(200);
    h.sampler.setTabVisible(true);
    h.at(300);
    expect(h.sampler.offer(id, frame(1))).toEqual({ action: "drop", reason: "tab_hidden" });
    // The taint belongs to that capture only: the next one is kept.
    h.at(1_000);
    const next = expectCapture(h.sampler.tick());
    expect(h.sampler.offer(next, frame(1))).toMatchObject({ action: "keep", reason: "first" });
  });

  it("drops a frame that was in flight while text_only, even if frames are allowed again", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    h.sampler.setCaptureMode("text_only");
    h.at(100);
    h.sampler.setCaptureMode("full");
    h.at(200);
    expect(h.sampler.offer(id, frame(1))).toEqual({ action: "drop", reason: "frames_not_allowed" });
    expect(h.sampler.stats().droppedOther).toBe(1);
  });

  it("reports frames_not_allowed when both happened mid-flight, in either order", () => {
    for (const hideFirst of [true, false]) {
      const h = setup();
      const id = expectCapture(h.sampler.tick());
      if (hideFirst) h.sampler.setTabVisible(false);
      h.sampler.setCaptureMode("text_only");
      if (!hideFirst) h.sampler.setTabVisible(false);
      h.sampler.setTabVisible(true);
      h.sampler.setCaptureMode("blurred");
      expect(h.sampler.offer(id, frame(1))).toEqual({ action: "drop", reason: "frames_not_allowed" });
    }
  });

  it("a mode change that keeps frames allowed does not drop the frame in flight", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    h.sampler.setCaptureMode("blurred");
    h.sampler.setTabVisible(true);
    expect(h.sampler.offer(id, frame(1))).toMatchObject({ action: "keep" });
  });

  it("text_only wins over a hidden tab in the reported reason", () => {
    const h = setup({ captureMode: "text_only", tabVisible: false });
    expectSkip(h.sampler.tick(), "frames_not_allowed");
  });
});

describe("identical frames", () => {
  it("keeps the first frame, drops byte-identical ones, keeps a changed one", () => {
    const h = setup();
    const results: string[] = [];
    const seq = [1, 1, 1, 2, 2, 1];
    seq.forEach((n, i) => {
      h.at(i * 1_000);
      const d = h.sampler.tick();
      const id = expectCapture(d);
      const r = h.sampler.offer(id, frame(n));
      results.push(r.action === "keep" ? r.reason : r.reason);
    });
    expect(results).toEqual(["first", "duplicate", "duplicate", "changed", "duplicate", "changed"]);
    const stats = h.sampler.stats();
    expect(stats.kept).toBe(3);
    expect(stats.droppedDuplicate).toBe(3);
  });

  it("compares with the last KEPT frame, so A, B, A is three keeps", () => {
    const h = setup();
    const out: string[] = [];
    for (const [i, n] of [1, 2, 1].entries()) {
      h.at(i * 1_000);
      const r = h.sampler.offer(expectCapture(h.sampler.tick()), frame(n));
      out.push(r.action === "keep" ? r.reason : r.reason);
    }
    expect(out).toEqual(["first", "changed", "changed"]);
  });

  it("keeps one duplicate every keep-alive so a still screen survives the 60 s window", () => {
    const h = setup();
    const kept: number[] = [];
    for (let s = 0; s < 61; s++) {
      h.at(s * 1_000);
      const r = h.sampler.offer(expectCapture(h.sampler.tick()), frame(7));
      if (r.action === "keep") kept.push(s);
    }
    expect(kept).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]);
    // At any second the ring would hold at least one frame younger than 60 s.
    for (let s = 5; s <= 60; s++) {
      const newest = Math.max(...kept.filter((k) => k <= s));
      expect(s - newest).toBeLessThan(FRAME_SAMPLER.defaultDuplicateKeepAliveMs / 1_000);
    }
  });

  it("honours a custom keep-alive", () => {
    const h = setup({ duplicateKeepAliveMs: 2_000 });
    const kept: number[] = [];
    for (let s = 0; s < 7; s++) {
      h.at(s * 1_000);
      const r = h.sampler.offer(expectCapture(h.sampler.tick()), frame(3));
      if (r.action === "keep") kept.push(s);
    }
    expect(kept).toEqual([0, 2, 4, 6]);
  });

  it("returns capturedAt = when the capture started, not when it answered", () => {
    const h = setup();
    h.at(40);
    const id = expectCapture(h.sampler.tick());
    h.at(700);
    const r = h.sampler.offer(id, frame(1));
    expect(r).toMatchObject({ action: "keep", capturedAt: T0 + 40 });
  });

  it("rejects an empty frame without remembering it", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    expect(h.sampler.offer(id, new Uint8Array(0))).toEqual({ action: "drop", reason: "empty_frame" });
    h.at(1_000);
    const next = expectCapture(h.sampler.tick());
    expect(h.sampler.offer(next, "")).toEqual({ action: "drop", reason: "empty_frame" });
  });

  it("accepts data URLs as well as bytes", () => {
    const h = setup();
    const url = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ";
    expect(h.sampler.offer(expectCapture(h.sampler.tick()), url)).toMatchObject({ action: "keep" });
    h.at(1_000);
    expect(h.sampler.offer(expectCapture(h.sampler.tick()), url)).toEqual({
      action: "drop",
      reason: "duplicate",
    });
  });
});

describe("frameSignature", () => {
  it("is stable and equal for equal content, bytes or string", () => {
    expect(frameSignature(frame(1))).toBe(frameSignature(frame(1)));
    expect(frameSignature(frame(1))).not.toBe(frameSignature(frame(2)));
    expect(frameSignature("abc")).toBe(frameSignature("abc"));
    expect(frameSignature("abc")).not.toBe(frameSignature("abd"));
  });

  it("detects a single changed byte anywhere in a large frame", () => {
    const a = frame(5, 300_000);
    const base = frameSignature(a);
    for (const pos of [0, 1, 149_999, 299_999]) {
      const b = new Uint8Array(a);
      b[pos] = (b[pos]! + 1) & 0xff;
      expect(frameSignature(b)).not.toBe(base);
    }
  });

  it("separates frames of different length even if one is a prefix of the other", () => {
    expect(frameSignature(new Uint8Array([1, 2, 3]))).not.toBe(frameSignature(new Uint8Array([1, 2, 3, 0])));
  });

  it("has no collisions over a few thousand distinct small frames", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 5_000; i++) {
      const b = new Uint8Array(16);
      new DataView(b.buffer).setUint32(0, i);
      new DataView(b.buffer).setUint32(8, i * 2654435761);
      seen.add(frameSignature(b));
    }
    expect(seen.size).toBe(5_000);
  });
});

describe("session expiry", () => {
  it("captures up to the last second and stops at exactly 30:00.000", () => {
    const h = setup();
    h.at(CAP - 1);
    expectCapture(h.sampler.tick());
    h.at(CAP);
    const end = expectSkip(h.sampler.tick(), "session_expired");
    expect(end.terminal).toBe(true);
    expect(end.retryInMs).toBeNull();
    expect(h.sampler.expired()).toBe(true);
  });

  it("stays expired for good, even if the clock rewinds", () => {
    const h = setup();
    h.at(CAP + 5_000);
    expectSkip(h.sampler.tick(), "session_expired");
    h.at(0);
    expectSkip(h.sampler.tick(), "session_expired");
    expect(h.sampler.expired()).toBe(true);
  });

  it("drops a frame that arrives after the cap", () => {
    const h = setup();
    h.at(CAP - 100);
    const id = expectCapture(h.sampler.tick());
    h.at(CAP + 50);
    expect(h.sampler.offer(id, frame(1))).toEqual({ action: "drop", reason: "session_expired" });
  });

  it("honours an explicit startedAt earlier than the clock", () => {
    const h = setup({ startedAt: T0 - 10_000 });
    h.at(CAP - 10_000);
    expectSkip(h.sampler.tick(), "session_expired");
  });

  it("is not expired one ms before the cap of an earlier startedAt", () => {
    const h = setup({ startedAt: T0 - 10_000 });
    h.at(CAP - 10_001);
    expect(h.sampler.expired()).toBe(false);
    expectCapture(h.sampler.tick());
  });

  it("takes about 1800 frames over a full session of 1 fps ticks", () => {
    const h = setup();
    let captures = 0;
    for (let s = 0; s < 1_805; s++) {
      h.at(s * 1_000);
      const d = h.sampler.tick();
      if (d.action === "capture") {
        captures += 1;
        h.sampler.offer(d.captureId, frame(s));
      }
    }
    expect(captures).toBe(1_800);
  });

  it("stop() is terminal and drops whatever was in flight", () => {
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    h.sampler.stop();
    const d = expectSkip(h.sampler.tick(), "stopped");
    expect(d.terminal).toBe(true);
    expect(h.sampler.offer(id, frame(1))).toEqual({ action: "drop", reason: "stopped" });
    h.sampler.setTabVisible(true);
    h.sampler.setCaptureMode("full");
    expectSkip(h.sampler.tick(), "stopped");
  });
});

describe("clock", () => {
  it("a clock that steps back neither re-opens the quota nor extends the session", () => {
    const h = setup();
    h.at(CAP - 500);
    const id = expectCapture(h.sampler.tick());
    h.sampler.offer(id, frame(1));
    h.at(0);
    expectSkip(h.sampler.tick(), "not_due");
    h.at(CAP);
    expectSkip(h.sampler.tick(), "session_expired");
  });

  it("rejects a non-finite clock reading", () => {
    const h = setup();
    h.raw(Number.NaN);
    expect(() => h.sampler.tick()).toThrow(TypeError);
    h.raw(Number.POSITIVE_INFINITY);
    expect(() => h.sampler.tick()).toThrow(TypeError);
    expect(() => new FrameSampler({ clock: () => Number.NaN })).toThrow(TypeError);
    expect(() => new FrameSampler({ clock: () => 0, startedAt: Number.NaN })).toThrow(TypeError);
  });

  it("validates its tuning options", () => {
    const clock = () => 0;
    expect(() => new FrameSampler({ clock, jitterToleranceMs: -1 })).toThrow(RangeError);
    expect(() => new FrameSampler({ clock, jitterToleranceMs: 1_000 })).toThrow(RangeError);
    expect(() => new FrameSampler({ clock, inFlightTimeoutMs: 0 })).toThrow(RangeError);
    expect(() => new FrameSampler({ clock, duplicateKeepAliveMs: 0 })).toThrow(RangeError);
  });

  it("never reads Date.now", () => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(0);
    const h = setup();
    const id = expectCapture(h.sampler.tick());
    h.sampler.offer(id, frame(1));
    h.at(1_000);
    expectCapture(h.sampler.tick());
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("feeds the ContextRing", () => {
  it("60 s of changing 1 fps frames fill the ring: 60 frames, none rejected", () => {
    const h = setup();
    const ring = new ContextRing(T0);
    let accepted = 0;
    for (let s = 0; s < 60; s++) {
      h.at(s * 1_000);
      const id = expectCapture(h.sampler.tick());
      const r = h.sampler.offer(id, frame(s));
      expect(r.action).toBe("keep");
      if (r.action !== "keep") continue;
      const w = ring.pushFrame({ capturedAt: r.capturedAt, bytes: frame(s) }, T0 + s * 1_000);
      if (w.accepted) accepted += 1;
    }
    expect(accepted).toBe(60);
    expect(ring.status(T0 + 59_000).frameCount).toBe(60);
  });

  it("a static screen for 3 minutes keeps a frame in the ring at every moment", () => {
    const h = setup();
    const ring = new ContextRing(T0);
    for (let s = 0; s <= 180; s++) {
      const now = T0 + s * 1_000;
      h.at(s * 1_000);
      const d = h.sampler.tick();
      if (d.action !== "capture") continue;
      const r = h.sampler.offer(d.captureId, frame(9, 5_000));
      if (r.action === "keep") {
        expect(ring.pushFrame({ capturedAt: r.capturedAt, bytes: frame(9, 5_000) }, now).accepted).toBe(true);
      }
      expect(ring.status(now).frameCount).toBeGreaterThanOrEqual(1);
    }
    const final = ring.status(T0 + 180_000);
    // 60 s window / 5 s keep-alive = 12 frames instead of 60: 5x less memory.
    expect(final.frameCount).toBeLessThanOrEqual(13);
    expect(final.frameCount).toBeGreaterThanOrEqual(11);
  });
});

describe("stats", () => {
  it("counts captures, keeps, drops and skips", () => {
    const h = setup();
    const a = expectCapture(h.sampler.tick());
    h.sampler.offer(a, frame(1));
    h.at(100);
    h.sampler.tick(); // not_due
    h.at(1_000);
    const b = expectCapture(h.sampler.tick());
    h.sampler.offer(b, frame(1)); // duplicate
    h.sampler.setTabVisible(false);
    h.at(2_000);
    h.sampler.tick(); // tab_hidden
    expect(h.sampler.stats()).toEqual({
      captures: 2,
      kept: 1,
      droppedDuplicate: 1,
      droppedOther: 0,
      failed: 0,
      abandoned: 0,
      skips: {
        stopped: 0,
        session_expired: 0,
        frames_not_allowed: 0,
        tab_hidden: 1,
        in_flight: 0,
        not_due: 1,
        quota: 0,
      },
    });
  });

  it("returns a copy", () => {
    const h = setup();
    const s = h.sampler.stats();
    s.skips.quota = 99;
    expect(h.sampler.stats().skips.quota).toBe(0);
  });
});
