import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTEXT_RING,
  ContextRing,
  type RingFrameInput,
  type TranscriptSegment,
} from "./context-ring.js";

/**
 * Simulated clocks only. Every timestamp is passed in; a spy on Date.now
 * returning 0 would break the suite if the ring ever read the wall clock.
 */

const T0 = 1_700_000_000_000;
const WINDOW = CONTEXT_RING.windowMs;
const CAP = CONTEXT_RING.sessionMaxMs;

function bytes(marker: number, length = 1): Uint8Array {
  const out = new Uint8Array(length);
  out[0] = marker & 255;
  return out;
}

function frame(at: number, marker: number, extra?: Partial<RingFrameInput>): RingFrameInput {
  return { capturedAt: at, bytes: bytes(marker, 3), ...extra };
}

function seg(
  text: string,
  startMs: number,
  endMs: number,
  channel: TranscriptSegment["channel"] = "media",
): TranscriptSegment {
  return { text, startMs, endMs, channel };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ContextRing constants", () => {
  it("matches the Live Context bounds: 60s window, 1 fps, 30 min cap", () => {
    expect(CONTEXT_RING.windowMs).toBe(60_000);
    expect(CONTEXT_RING.frameIntervalMs).toBe(1_000);
    expect(CONTEXT_RING.capacity).toBe(60);
    expect(CONTEXT_RING.capacity).toBe(CONTEXT_RING.windowMs / CONTEXT_RING.frameIntervalMs);
    expect(CONTEXT_RING.sessionMaxMs).toBe(30 * 60 * 1000);
  });
});

describe("frames at 1 fps", () => {
  it("starts empty and keeps a single frame inside its second", () => {
    const ring = new ContextRing(T0);
    expect(ring.pushFrame(frame(T0, 1), T0)).toEqual({ accepted: true });
    const snap = ring.promote(T0 + 500);
    expect(snap.purged).toBe(false);
    expect(snap.frames).toHaveLength(1);
    expect(snap.frames[0]).toMatchObject({
      seq: 0,
      capturedAt: T0,
      isKeyframe: false,
      meta: { app: "browser" },
    });
    expect(snap.frames[0]!.bytes).toEqual(bytes(1, 3));
    expect(snap.durationMs).toBe(500);
    expect(snap.sessionStartedAt).toBe(T0);
    expect(snap.promotedAt).toBe(T0 + 500);
    expect(snap.windowMs).toBe(WINDOW);
  });

  it("collapses faster-than-1-fps samples into one bucket, latest frame winning", () => {
    const ring = new ContextRing(T0);
    for (let i = 0; i < 100; i++) {
      const at = T0 + i * 100;
      expect(ring.pushFrame(frame(at, i), at).accepted).toBe(true);
    }
    const snap = ring.promote(T0 + 9_900);
    expect(snap.frames).toHaveLength(10);
    // i = 9, 19, …, 99 are the last sample of each second.
    expect(snap.frames.map((f) => f.bytes[0])).toEqual([9, 19, 29, 39, 49, 59, 69, 79, 89, 99]);
    expect(snap.frames.map((f) => f.capturedAt)).toEqual(
      [900, 1_900, 2_900, 3_900, 4_900, 5_900, 6_900, 7_900, 8_900, 9_900].map((ms) => T0 + ms),
    );
    expect(ring.status(T0 + 9_900).occupiedSlots).toBe(10);
    expect(ring.status(T0 + 9_900).frameBytes).toBe(10 * 3);
  });

  it("keeps transcript segments when a later frame replaces the same second", () => {
    const ring = new ContextRing(T0);
    ring.pushTranscript(seg("said", T0, T0 + 400, "user"), T0 + 400);
    ring.pushFrame(frame(T0 + 100, 1, { isKeyframe: false }), T0 + 100);
    ring.pushFrame(
      frame(T0 + 900, 2, {
        isKeyframe: true,
        meta: { app: "browser", url: "https://example.com/talk", title: "Talk" },
      }),
      T0 + 900,
    );
    const snap = ring.promote(T0 + 900);
    expect(snap.frames).toHaveLength(1);
    expect(snap.frames[0]!.bytes[0]).toBe(2);
    expect(snap.frames[0]!.isKeyframe).toBe(true);
    expect(snap.frames[0]!.capturedAt).toBe(T0 + 900);
    expect(snap.frames[0]!.meta).toEqual({
      app: "browser",
      url: "https://example.com/talk",
      title: "Talk",
    });
    expect(snap.transcript).toEqual([seg("said", T0, T0 + 400, "user")]);
    expect(ring.status(T0 + 900)).toMatchObject({
      occupiedSlots: 1,
      frameCount: 1,
      transcriptCount: 1,
    });
  });

  it("stores an out-of-order previous second without disturbing the newer one", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 5_000, 5), T0 + 5_000);
    expect(ring.pushFrame(frame(T0 + 4_200, 4), T0 + 5_000).accepted).toBe(true);
    const snap = ring.promote(T0 + 5_000);
    expect(snap.frames.map((f) => f.bytes[0])).toEqual([4, 5]);
    expect(snap.frames.map((f) => f.seq)).toEqual([4, 5]);
  });

  it("rejects an empty frame, a frame from before the session, and a future frame", () => {
    const ring = new ContextRing(T0);
    expect(ring.pushFrame(frame(T0, 1, { bytes: new Uint8Array() }), T0)).toEqual({
      accepted: false,
      reason: "empty_frame",
    });
    expect(ring.pushFrame(frame(T0 - 1, 1), T0)).toEqual({
      accepted: false,
      reason: "before_session",
    });
    expect(ring.pushFrame(frame(T0 + 50, 1), T0)).toEqual({
      accepted: false,
      reason: "outside_window",
    });
    expect(ring.status(T0).occupiedSlots).toBe(0);
  });

  it("copies frame bytes and metadata so the caller cannot mutate the ring", () => {
    const ring = new ContextRing(T0);
    const src = bytes(7, 4);
    const meta = { app: "browser", url: "https://example.com", title: "Title" };
    ring.pushFrame({ capturedAt: T0, bytes: src, meta }, T0);
    src[0] = 9;
    meta.title = "changed";
    expect(ring.promote(T0).frames[0]!.bytes).toEqual(bytes(7, 4));
    expect(ring.promote(T0).frames[0]!.meta.title).toBe("Title");
  });
});

describe("60s window purge", () => {
  it("keeps an aligned frame until it is 60s old and drops it on that instant", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0, 1), T0);
    expect(ring.promote(T0 + WINDOW - 1).frames).toHaveLength(1);
    expect(ring.promote(T0 + WINDOW).frames).toEqual([]);
    expect(ring.status(T0 + WINDOW)).toMatchObject({
      state: "buffering",
      frameCount: 0,
      frameBytes: 0,
      occupiedSlots: 0,
    });
  });

  it("drops a mid-bucket frame when its 1s bucket rolls off, which is before age 60s", () => {
    // Bucket 0 covers [T0, T0+1000). It leaves when the clock reaches T0+60s,
    // at which point this sample is 59_001ms old. The ring never grows a
    // 61st slot to hold that tail.
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 999, 1), T0 + 999);
    expect(ring.promote(T0 + WINDOW - 1).frames).toHaveLength(1);
    const gone = ring.promote(T0 + WINDOW);
    expect(gone.frames).toEqual([]);
    expect(WINDOW - 999).toBe(59_001);
  });

  it("purges a silent gap with no new sample to overwrite the slot", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0, 1), T0);
    ring.advance(T0 + 70_000);
    expect(ring.promote(T0 + 70_000).frames).toEqual([]);
    expect(ring.status(T0 + 70_000).state).toBe("buffering");
  });

  it("retains exactly the newest 60 seconds of a 3-minute 1 fps stream", () => {
    const ring = new ContextRing(T0);
    for (let second = 0; second <= 180; second++) {
      const at = T0 + second * 1_000;
      expect(ring.pushFrame(frame(at, second), at).accepted).toBe(true);
    }
    const now = T0 + 180_000;
    const snap = ring.promote(now);
    expect(snap.frames).toHaveLength(60);
    expect(snap.frames[0]!.capturedAt).toBe(T0 + 121_000);
    expect(snap.frames[59]!.capturedAt).toBe(now);
    expect(snap.frames.map((f) => f.bytes[0])).toEqual(
      Array.from({ length: 60 }, (_, i) => (121 + i) & 255),
    );
    for (const f of snap.frames) {
      expect(now - f.capturedAt).toBeLessThan(WINDOW);
    }
    expect(ring.status(now).frameBytes).toBe(60 * 3);
    expect(ring.status(now).occupiedSlots).toBeLessThanOrEqual(CONTEXT_RING.capacity);
  });

  it("does not bring back a bucket once a later lap has reused its slot", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0, 1), T0);
    ring.pushTranscript(seg("OLD", T0, T0, "media"), T0);
    const at = T0 + WINDOW;
    ring.pushFrame(frame(at, 2), at);
    ring.pushTranscript(seg("NEW", at, at, "user"), at);
    // The late write of the expired second must not clobber second 60.
    expect(ring.pushFrame(frame(T0, 9), at)).toEqual({
      accepted: false,
      reason: "outside_window",
    });
    expect(ring.pushTranscript(seg("OLD-AGAIN", T0, T0), at)).toEqual({
      accepted: false,
      reason: "outside_window",
    });
    const snap = ring.promote(at);
    expect(snap.frames.map((f) => f.bytes[0])).toEqual([2]);
    expect(snap.transcript.map((s) => s.text)).toEqual(["NEW"]);
  });

  it("never returns a sample that is already 60s old, across irregular sampling", () => {
    const ring = new ContextRing(T0);
    let seed = 0xdecaf;
    const rnd = () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let step = 0; step <= 180_000; step += 250) {
      const now = T0 + step;
      if (rnd() < 0.7) {
        const capturedAt = now - Math.floor(rnd() * 1_500);
        ring.pushFrame(
          { capturedAt, bytes: Uint8Array.of(step & 255), isKeyframe: rnd() < 0.1 },
          now,
        );
      }
      if (rnd() < 0.5) {
        const endMs = now - Math.floor(rnd() * 2_000);
        const startMs = endMs - Math.floor(rnd() * 3_000);
        ring.pushTranscript(
          {
            text: `s${step}`,
            startMs,
            endMs,
            channel: rnd() < 0.5 ? "user" : "media",
          },
          now,
        );
      }
      if (step % 5_000 === 0) {
        const snap = ring.promote(now);
        expect(snap.purged).toBe(false);
        expect(snap.frames.length).toBeLessThanOrEqual(CONTEXT_RING.capacity);
        for (const f of snap.frames) {
          expect(now - f.capturedAt).toBeLessThan(WINDOW);
          expect(f.capturedAt).toBeLessThanOrEqual(now);
          expect(f.capturedAt).toBeGreaterThanOrEqual(T0);
        }
        for (const s of snap.transcript) {
          expect(now - s.endMs).toBeLessThan(WINDOW);
          expect(s.endMs).toBeGreaterThanOrEqual(s.startMs);
          expect(s.channel === "user" || s.channel === "media").toBe(true);
        }
        const status = ring.status(now);
        expect(status.frameCount).toBe(snap.frames.length);
        expect(status.transcriptCount).toBe(snap.transcript.length);
        expect(status.occupiedSlots).toBeLessThanOrEqual(CONTEXT_RING.capacity);
        expect(status.frameBytes).toBe(snap.frames.reduce((n, f) => n + f.bytes.byteLength, 0));
      }
    }
    ring.advance(T0 + 180_000 + WINDOW);
    expect(ring.promote(T0 + 180_000 + WINDOW).frames).toEqual([]);
    expect(ring.promote(T0 + 180_000 + WINDOW).transcript).toEqual([]);
    expect(ring.status(T0 + 180_000 + WINDOW).state).toBe("buffering");
  });
});

describe("transcript segments", () => {
  it("keeps timestamps and channel, and does not mix user with media", () => {
    const ring = new ContextRing(T0);
    ring.pushTranscript(seg("from the tab", T0 + 100, T0 + 1_500, "media"), T0 + 1_500);
    ring.pushTranscript(seg("what was that flag?", T0 + 1_600, T0 + 2_200, "user"), T0 + 2_200);
    const snap = ring.promote(T0 + 2_200);
    expect(snap.transcript).toEqual([
      seg("from the tab", T0 + 100, T0 + 1_500, "media"),
      seg("what was that flag?", T0 + 1_600, T0 + 2_200, "user"),
    ]);
    expect(snap.frames).toEqual([]);
    expect(ring.status(T0 + 2_200)).toMatchObject({
      occupiedSlots: 2,
      frameCount: 0,
      transcriptCount: 2,
      frameBytes: 0,
    });
  });

  it("sorts segments by close time even if they were pushed out of order", () => {
    const ring = new ContextRing(T0);
    ring.pushTranscript(seg("second", T0 + 2_000, T0 + 2_500), T0 + 3_000);
    ring.pushTranscript(seg("first", T0 + 100, T0 + 800), T0 + 3_000);
    expect(ring.promote(T0 + 3_000).transcript.map((s) => s.text)).toEqual(["first", "second"]);
  });

  it("keeps a segment that started before the window and closed inside it", () => {
    const ring = new ContextRing(T0);
    const now = T0 + 90_000;
    ring.pushTranscript(seg("long sentence", now - 70_000, now - 1_000, "media"), now);
    const snap = ring.promote(now);
    expect(snap.transcript).toEqual([seg("long sentence", now - 70_000, now - 1_000, "media")]);
  });

  it("drops a segment when the second it closed in leaves the window", () => {
    const ring = new ContextRing(T0);
    ring.pushTranscript(seg("gone", T0, T0, "media"), T0);
    ring.pushTranscript(seg("stays", T0 + 5_000, T0 + 5_000, "user"), T0 + 5_000);
    const snap = ring.promote(T0 + WINDOW);
    expect(snap.transcript.map((s) => s.text)).toEqual(["stays"]);
  });

  it("rejects empty text, a bad channel, an inverted span, and a close time outside the window", () => {
    const ring = new ContextRing(T0);
    expect(ring.pushTranscript(seg("   ", T0, T0), T0)).toEqual({
      accepted: false,
      reason: "empty_transcript",
    });
    // A malformed ASR event must be rejected, not crash the capture loop.
    expect(ring.pushTranscript(seg(undefined as unknown as string, T0, T0), T0)).toEqual({
      accepted: false,
      reason: "empty_transcript",
    });
    expect(ring.pushTranscript(seg("x", T0, T0, "nope" as "user"), T0)).toEqual({
      accepted: false,
      reason: "invalid_channel",
    });
    expect(ring.pushTranscript(seg("x", T0 + 10, T0), T0 + 10)).toEqual({
      accepted: false,
      reason: "invalid_span",
    });
    expect(ring.pushTranscript(seg("x", T0 - 20, T0 - 10), T0)).toEqual({
      accepted: false,
      reason: "before_session",
    });
    expect(ring.pushTranscript(seg("x", T0, T0 + 5), T0)).toEqual({
      accepted: false,
      reason: "outside_window",
    });
    expect(ring.pushTranscript(seg("old", T0, T0), T0 + WINDOW)).toEqual({
      accepted: false,
      reason: "outside_window",
    });
    expect(ring.status(T0).transcriptCount).toBe(0);
  });

  it("trims transcript text and copies the segment away from the caller", () => {
    const ring = new ContextRing(T0);
    const segment = seg("  hello  ", T0, T0 + 10);
    ring.pushTranscript(segment, T0 + 10);
    segment.text = "mutated";
    expect(ring.promote(T0 + 10).transcript[0]!.text).toBe("hello");
  });
});

describe("promote / save this", () => {
  it("returns a snapshot and leaves the ring intact", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 1_000, 1), T0 + 1_000);
    ring.pushTranscript(seg("keep going", T0 + 1_000, T0 + 1_200), T0 + 1_200);
    const saved = ring.promote(T0 + 1_200);
    expect(saved.frames).toHaveLength(1);
    expect(saved.transcript).toHaveLength(1);
    expect(ring.status(T0 + 1_200)).toMatchObject({ frameCount: 1, transcriptCount: 1 });
    expect(ring.promote(T0 + 1_200).frames[0]!.bytes).toEqual(bytes(1, 3));
  });

  it("is a deep copy: mutating the snapshot or a later purge does not cross the boundary", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0, 7), T0);
    ring.pushTranscript(seg("quoted", T0, T0 + 20, "user"), T0 + 20);
    const saved = ring.promote(T0 + 20);
    saved.frames[0]!.bytes[0] = 0;
    saved.frames[0]!.meta.app = "mutated";
    saved.transcript[0]!.text = "mutated";
    // Same-second replacement zeroizes the ring's own bytes. The promoted
    // copy must still hold the original sample.
    ring.pushFrame(frame(T0 + 50, 1), T0 + 50);
    const again = ring.promote(T0 + 50);
    expect(saved.frames[0]!.bytes[0]).toBe(0);
    expect(saved.transcript[0]!.text).toBe("mutated");
    expect(again.frames[0]!.bytes).toEqual(bytes(1, 3));
    expect(again.transcript[0]!.text).toBe("quoted");

    ring.purge("panic", T0 + 50);
    expect(saved.frames[0]!.bytes[0]).toBe(0);
    expect(ring.promote(T0 + 50)).toMatchObject({
      purged: true,
      purgeReason: "panic",
      frames: [],
      transcript: [],
      durationMs: 50,
    });
    expect(ring.status(T0 + 50)).toMatchObject({
      state: "purged",
      frameCount: 0,
      transcriptCount: 0,
      frameBytes: 0,
      occupiedSlots: 0,
      remainingMs: 0,
    });
  });
});

describe("30 minute hard cap", () => {
  it("serves the window one millisecond before the cap and purges at the cap", () => {
    const ring = new ContextRing(T0);
    const justBefore = T0 + CAP - 1;
    const frameAt = T0 + CAP - 1_000;
    expect(ring.pushFrame(frame(frameAt, 3), frameAt).accepted).toBe(true);
    expect(ring.remainingMs(T0)).toBe(CAP);
    expect(ring.remainingMs(frameAt)).toBe(1_000);
    expect(ring.remainingMs(justBefore)).toBe(1);

    const live = ring.promote(justBefore);
    expect(live.purged).toBe(false);
    expect(live.frames).toHaveLength(1);
    expect(live.durationMs).toBe(CAP - 1);
    expect(ring.status(justBefore).state).toBe("buffering");

    const ended = ring.promote(T0 + CAP);
    expect(ended).toMatchObject({
      purged: true,
      purgeReason: "session_cap",
      frames: [],
      transcript: [],
      durationMs: CAP,
      promotedAt: T0 + CAP,
    });
    expect(ring.remainingMs(T0 + CAP + 60_000)).toBe(0);
  });

  it("refuses writes at and after the cap, including ones that would have fallen inside the window", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0, 1), T0);
    const atCap = T0 + CAP;
    expect(ring.pushFrame(frame(atCap - 1_000, 2), atCap)).toEqual({
      accepted: false,
      reason: "session_cap",
    });
    expect(ring.pushFrame(frame(atCap - 1_000, 2), atCap - 1_000)).toEqual({
      accepted: false,
      reason: "purged",
    });
    expect(ring.pushTranscript(seg("too late", atCap - 500, atCap - 100), atCap - 100)).toEqual({
      accepted: false,
      reason: "purged",
    });
    expect(ring.promote(atCap + 5 * 60_000).frames).toEqual([]);
  });

  it("ends the session even if the sample that hits the cap is malformed", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0, 1), T0);
    expect(ring.pushTranscript(seg("", T0, T0, "nope" as "user"), T0 + CAP)).toEqual({
      accepted: false,
      reason: "session_cap",
    });
    expect(ring.status(T0 + CAP).state).toBe("purged");
    expect(ring.status(T0 + CAP).frameBytes).toBe(0);
  });

  it("a clock jump past the cap purges whatever the window still held", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 1_000, 1), T0 + 1_000);
    ring.pushTranscript(seg("mid", T0 + 1_000, T0 + 1_500), T0 + 1_500);
    ring.advance(T0 + CAP + 60_000);
    const snap = ring.promote(T0 + CAP + 60_000);
    expect(snap.purged).toBe(true);
    expect(snap.purgeReason).toBe("session_cap");
    expect(snap.frames).toEqual([]);
    expect(snap.transcript).toEqual([]);
    expect(snap.durationMs).toBe(CAP);
  });
});

describe("purge", () => {
  it("is idempotent and keeps the first reason", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0, 1), T0);
    ring.purge("panic", T0 + 2_000);
    ring.purge("session_end", T0 + 3_000);
    ring.purge("watchdog", T0 + 4_000);
    expect(ring.promote(T0 + 4_000).purgeReason).toBe("panic");
    expect(ring.promote(T0 + 4_000).durationMs).toBe(2_000);
    expect(ring.status(T0 + 4_000).purgeReason).toBe("panic");
  });

  it("without an explicit time, stamps the end at the latest clock seen", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 120_000, 1), T0 + 120_000);
    ring.purge("panic");
    const snap = ring.promote(T0 + 125_000);
    expect(snap.purgeReason).toBe("panic");
    expect(snap.durationMs).toBe(120_000);
  });

  it.each([
    "session_end",
    "surface_close",
    "screen_lock",
    "inactivity",
    "panic",
    "indicator_failure",
    "watchdog",
  ] as const)("clears frames and transcript on %s", (reason) => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 1_000, 4), T0 + 1_000);
    ring.pushTranscript(seg("secret phrase", T0, T0 + 1_000, "user"), T0 + 1_000);
    ring.purge(reason, T0 + 1_500);
    const snap = ring.promote(T0 + 1_500);
    expect(snap.purged).toBe(true);
    expect(snap.purgeReason).toBe(reason);
    expect(snap.frames).toEqual([]);
    expect(snap.transcript).toEqual([]);
    expect(JSON.stringify(snap)).not.toContain("secret phrase");
    expect(ring.status(T0 + 1_500).frameBytes).toBe(0);
  });
});

describe("memory bounds", () => {
  const MAX_FRAME = CONTEXT_RING.maxFrameBytes;
  const MAX_SEGS = CONTEXT_RING.maxSegmentsPerSlot;
  const MAX_CHARS = CONTEXT_RING.maxSegmentChars;

  it("declares the budget: 875 KiB per frame, 32 segments per second, 2000 chars per segment", () => {
    expect(MAX_FRAME).toBe(875 * 1024);
    expect(MAX_SEGS).toBe(32);
    expect(MAX_CHARS).toBe(2_000);
    expect(CONTEXT_RING.maxMetaFieldChars).toBe(4_096);
    expect(CONTEXT_RING.maxAppChars).toBe(256);
    expect(CONTEXT_RING.maxRingBytes).toBe(60 * 1024 * 1024);
  });

  it("frames + transcript + metadata fit 60 MiB together, not frames alone (CONTEXT_BUFFER.md §8)", () => {
    // Strings counted at 2 bytes per UTF-16 code unit: the worst case V8 stores.
    const perSlot =
      MAX_FRAME +
      MAX_SEGS * MAX_CHARS * 2 +
      (CONTEXT_RING.maxAppChars + 2 * CONTEXT_RING.maxMetaFieldChars) * 2;
    expect(perSlot).toBeLessThanOrEqual(1024 * 1024);
    expect(CONTEXT_RING.capacity * perSlot).toBeLessThanOrEqual(CONTEXT_RING.maxRingBytes);
  });

  it("a ring filled to every limit reports heldBytes within 60 MiB", () => {
    const ring = new ContextRing(T0);
    const big = new Uint8Array(MAX_FRAME);
    const longText = "t".repeat(MAX_CHARS);
    const longMeta = "m".repeat(CONTEXT_RING.maxMetaFieldChars);
    const longApp = "a".repeat(CONTEXT_RING.maxAppChars);
    let now = T0;
    for (let s = 0; s < 60; s++) {
      now = T0 + s * 1_000 + 999;
      big[0] = s & 255;
      const meta = { app: longApp, url: longMeta, title: longMeta };
      expect(ring.pushFrame({ capturedAt: now, bytes: big, meta }, now).accepted).toBe(true);
      for (let i = 0; i < MAX_SEGS; i++) {
        expect(ring.pushTranscript(seg(longText, now - 10, now), now).accepted).toBe(true);
      }
    }
    const st = ring.status(now);
    expect(st.frameCount).toBe(60);
    expect(st.transcriptCount).toBe(60 * MAX_SEGS);
    expect(st.heldBytes).toBe(
      60 *
        (MAX_FRAME +
          MAX_SEGS * MAX_CHARS * 2 +
          (CONTEXT_RING.maxAppChars + 2 * CONTEXT_RING.maxMetaFieldChars) * 2),
    );
    expect(st.heldBytes).toBeLessThanOrEqual(CONTEXT_RING.maxRingBytes);
  });

  it("drops an oversized metadata field instead of storing or truncating it; the frame is kept", () => {
    const ring = new ContextRing(T0);
    const huge = "x".repeat(CONTEXT_RING.maxMetaFieldChars + 1);
    const res = ring.pushFrame(
      frame(T0 + 100, 4, { meta: { app: huge, url: "https://a.example/p", title: huge } }),
      T0 + 100,
    );
    expect(res).toEqual({ accepted: true });
    const snap = ring.promote(T0 + 200);
    expect(snap.frames[0]!.meta).toEqual({ app: "browser", url: "https://a.example/p" });
    expect(ring.status(T0 + 200).heldBytes).toBe(3 + ("browser".length + "https://a.example/p".length) * 2);
  });

  it("non-string metadata does not crash the capture loop", () => {
    const ring = new ContextRing(T0);
    const meta = { app: 42, url: { href: "x" }, title: null } as unknown as RingFrameInput["meta"];
    expect(() => ring.pushFrame(frame(T0 + 100, 5, { meta }), T0 + 100)).not.toThrow();
    expect(ring.promote(T0 + 200).frames[0]!.meta).toEqual({ app: "browser" });
  });

  it("accepts a frame of exactly maxFrameBytes and refuses one byte more without touching the slot", () => {
    const ring = new ContextRing(T0);
    expect(ring.pushFrame({ capturedAt: T0 + 100, bytes: bytes(1, MAX_FRAME) }, T0 + 100)).toEqual({
      accepted: true,
    });
    expect(
      ring.pushFrame({ capturedAt: T0 + 900, bytes: bytes(2, MAX_FRAME + 1) }, T0 + 900),
    ).toEqual({ accepted: false, reason: "frame_too_large" });
    const snap = ring.promote(T0 + 900);
    expect(snap.frames).toHaveLength(1);
    expect(snap.frames[0]!.bytes[0]).toBe(1);
    expect(ring.status(T0 + 900).frameBytes).toBe(MAX_FRAME);
  });

  it("holds at most 60 MiB of frame bytes after minutes of max-size frames", () => {
    const ring = new ContextRing(T0);
    const big = new Uint8Array(MAX_FRAME);
    for (let s = 0; s < 90; s++) {
      const at = T0 + s * 1_000;
      big[0] = s & 255;
      expect(ring.pushFrame({ capturedAt: at, bytes: big }, at).accepted).toBe(true);
      expect(ring.status(at).frameBytes).toBeLessThanOrEqual(60 * MAX_FRAME);
    }
    const st = ring.status(T0 + 89_000);
    expect(st.frameCount).toBe(60);
    expect(st.frameBytes).toBe(60 * MAX_FRAME);
  });

  it("caps transcript at 32 segments per second; other seconds still accept", () => {
    const ring = new ContextRing(T0);
    const now = T0 + 999;
    for (let i = 0; i < MAX_SEGS; i++) {
      expect(ring.pushTranscript(seg(`s${i}`, T0, T0 + 500), now)).toEqual({ accepted: true });
    }
    // The review repro pushed 100k segments into one second; all past 32 must bounce.
    for (let i = 0; i < 1_000; i++) {
      expect(ring.pushTranscript(seg(`x${i}`, T0, T0 + 500), now)).toEqual({
        accepted: false,
        reason: "transcript_overflow",
      });
    }
    expect(ring.status(now).transcriptCount).toBe(MAX_SEGS);
    expect(ring.pushTranscript(seg("next second", T0 + 1_000, T0 + 1_200), T0 + 1_200)).toEqual({
      accepted: true,
    });
    const snap = ring.promote(T0 + 1_200);
    expect(snap.transcript).toHaveLength(MAX_SEGS + 1);
    expect(snap.transcript.some((t) => t.text.startsWith("x"))).toBe(false);
  });

  it("refuses a segment longer than maxSegmentChars after trimming, never truncates", () => {
    const ring = new ContextRing(T0);
    const exact = "a".repeat(MAX_CHARS);
    expect(ring.pushTranscript(seg(`  ${exact}  `, T0, T0 + 10), T0 + 10)).toEqual({
      accepted: true,
    });
    expect(ring.pushTranscript(seg(`${exact}b`, T0, T0 + 20), T0 + 20)).toEqual({
      accepted: false,
      reason: "transcript_overflow",
    });
    const snap = ring.promote(T0 + 20);
    expect(snap.transcript.map((t) => t.text)).toEqual([exact]);
  });

  it("a frame overflow does not cost the second its transcript", () => {
    const ring = new ContextRing(T0);
    ring.pushTranscript(seg("kept", T0, T0 + 300, "user"), T0 + 300);
    expect(
      ring.pushFrame({ capturedAt: T0 + 400, bytes: bytes(9, MAX_FRAME + 1) }, T0 + 400).accepted,
    ).toBe(false);
    const snap = ring.promote(T0 + 400);
    expect(snap.frames).toEqual([]);
    expect(snap.transcript.map((t) => t.text)).toEqual(["kept"]);
  });
});

describe("out-of-order frames", () => {
  it("keeps the newest capture of a second when an older one arrives late", () => {
    const ring = new ContextRing(T0);
    expect(ring.pushFrame(frame(T0 + 900, 9), T0 + 950)).toEqual({ accepted: true });
    expect(ring.pushFrame(frame(T0 + 100, 1), T0 + 980)).toEqual({
      accepted: false,
      reason: "stale_frame",
    });
    const snap = ring.promote(T0 + 990);
    expect(snap.frames).toHaveLength(1);
    expect(snap.frames[0]!.bytes[0]).toBe(9);
    expect(snap.frames[0]!.capturedAt).toBe(T0 + 900);
  });

  it("a stale frame neither zeroizes the stored bytes nor drops the second's transcript", () => {
    const ring = new ContextRing(T0);
    ring.pushTranscript(seg("heard", T0, T0 + 200), T0 + 200);
    ring.pushFrame(frame(T0 + 800, 8), T0 + 800);
    const before = ring.promote(T0 + 800);
    ring.pushFrame(frame(T0 + 300, 3), T0 + 850);
    const after = ring.promote(T0 + 850);
    expect(after.frames).toEqual(before.frames);
    expect(after.transcript.map((t) => t.text)).toEqual(["heard"]);
  });

  it("on an exact capturedAt tie the later arrival replaces the earlier one", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 500, 1), T0 + 500);
    expect(ring.pushFrame(frame(T0 + 500, 2), T0 + 600)).toEqual({ accepted: true });
    expect(ring.promote(T0 + 600).frames.map((f) => f.bytes[0])).toEqual([2]);
  });

  it("a late frame for an earlier, still-live second is accepted into that second", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 5_000, 5), T0 + 5_000);
    expect(ring.pushFrame(frame(T0 + 4_200, 4), T0 + 5_100)).toEqual({ accepted: true });
    expect(ring.promote(T0 + 5_100).frames.map((f) => f.capturedAt)).toEqual([
      T0 + 4_200,
      T0 + 5_000,
    ]);
  });
});

describe("stored strings own their memory", () => {
  // V8 can return slice() and trim() as views into the parent string. If the
  // ring kept such a view, a short title or segment would pin the caller's
  // whole parent and heldBytes would understate real memory by megabytes.
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const heapAfterGc = (): number => {
    gc();
    gc();
    return process.memoryUsage().heapUsed;
  };
  const PARENT = 16_000_000;

  it("a title, url or segment cut from a 16 MB string does not keep that string alive", () => {
    const MAX_TEXT = CONTEXT_RING.maxSegmentChars;
    const ring = new ContextRing(T0);
    // Parents are built inside the closure so nothing but the ring can hold them.
    const push = (s: number): void => {
      const now = T0 + s * 1_000 + 500;
      const c = String.fromCharCode(97 + s);
      const title = (c.repeat(PARENT) + "!").slice(0, 200);
      const url = `https://a.example/${c}${" ".repeat(PARENT)}`;
      const text = (c.repeat(PARENT) + "?").slice(0, MAX_TEXT);
      expect(ring.pushFrame(frame(now, s + 1, { meta: { url, title } }), now)).toEqual({ accepted: true });
      expect(ring.pushTranscript(seg(text, now - 10, now), now)).toEqual({ accepted: true });
    };
    const before = heapAfterGc();
    for (let s = 0; s < 4; s++) push(s);
    const grown = heapAfterGc() - before;

    // 4 slots × 3 parents × 16 MB ≈ 183 MiB if views were stored; a few KiB if copies.
    expect(grown).toBeLessThan(8 * 1024 * 1024);
    const snap = ring.promote(T0 + 4_000);
    expect(snap.frames.map((f) => f.meta)).toEqual(
      [0, 1, 2, 3].map((s) => {
        const c = String.fromCharCode(97 + s);
        return { app: "browser", url: `https://a.example/${c}`, title: c.repeat(200) };
      }),
    );
    expect(snap.transcript.map((t) => t.text)).toEqual(
      [0, 1, 2, 3].map((s) => String.fromCharCode(97 + s).repeat(MAX_TEXT)),
    );
    expect(ring.status(T0 + 4_000).heldBytes).toBe(
      4 * (3 + ("browser".length + `https://a.example/a`.length + 200 + MAX_TEXT) * 2),
    );
  });
});

describe("session duration on purge", () => {
  it("a manual session_cap at minute 5 reports 5 minutes, not 30", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 1_000, 1), T0 + 1_000);
    ring.purge("session_cap", T0 + 5 * 60_000);
    const snap = ring.promote(T0 + 6 * 60_000);
    expect(snap.purgeReason).toBe("session_cap");
    expect(snap.durationMs).toBe(5 * 60_000);
    expect(snap.frames).toEqual([]);
    expect(ring.pushFrame(frame(T0 + 6 * 60_000, 2), T0 + 6 * 60_000)).toEqual({
      accepted: false,
      reason: "purged",
    });
  });

  it("a manual session_cap without a time uses the latest clock seen", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 42_000, 1), T0 + 42_000);
    ring.purge("session_cap");
    expect(ring.promote(T0 + 50_000).durationMs).toBe(42_000);
  });

  it("a session_cap stamped past the cap still clamps to 30 minutes", () => {
    const ring = new ContextRing(T0);
    ring.purge("session_cap", T0 + CAP + 10 * 60_000);
    expect(ring.promote(T0 + CAP + 10 * 60_000).durationMs).toBe(CAP);
  });
});

describe("clock", () => {
  it("uses only the timestamp the caller passes", () => {
    vi.spyOn(Date, "now").mockReturnValue(0);
    const ring = new ContextRing(T0);
    expect(ring.pushFrame(frame(T0 + 1_000, 1), T0 + 1_000).accepted).toBe(true);
    const snap = ring.promote(T0 + 2_000);
    expect(snap.promotedAt).toBe(T0 + 2_000);
    expect(snap.frames).toHaveLength(1);
    expect(snap.durationMs).toBe(2_000);
    expect(ring.remainingMs(T0 + 2_000)).toBe(CAP - 2_000);
  });

  it("a clock from before the session does not throw away what was stored", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0, 1), T0);
    expect(ring.pushFrame(frame(T0 - 5, 9), T0 - 5)).toEqual({
      accepted: false,
      reason: "before_session",
    });
    expect(() => ring.advance(T0 - 1)).toThrow(RangeError);
    expect(() => ring.promote(T0 - 1)).toThrow(RangeError);
    expect(() => ring.status(T0 - 1)).toThrow(RangeError);
    expect(ring.promote(T0).frames).toHaveLength(1);
  });

  it("fails closed when the clock steps back inside the session", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0 + 10_000, 1), T0 + 10_000);
    ring.advance(T0 + 9_000);
    expect(ring.promote(T0 + 10_500).frames).toEqual([]);
    expect(ring.status(T0 + 10_500).frameBytes).toBe(0);
  });

  it("rejects a non-finite clock without purging", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0, 1), T0);
    expect(() => ring.promote(Number.NaN)).toThrow(TypeError);
    expect(() => ring.advance(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => new ContextRing(Number.NaN)).toThrow(TypeError);
    expect(ring.promote(T0).frames).toHaveLength(1);
    expect(ring.status(T0).state).toBe("buffering");
  });

  it("moving the clock forward on a rejected sample still evicts the window", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(frame(T0, 1), T0);
    expect(ring.pushTranscript(seg("   ", T0, T0), T0 + 70_000)).toEqual({
      accepted: false,
      reason: "empty_transcript",
    });
    expect(ring.promote(T0 + 70_000).frames).toEqual([]);
  });
});

describe("unwired", () => {
  it("is not imported by the live session, the panel, or the manifest", () => {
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
      const text = readFileSync(resolve(root, rel), "utf8");
      expect(text, rel).not.toContain("context-ring");
    }
    const manifest = readFileSync(resolve(root, "wxt.config.ts"), "utf8");
    expect(manifest).not.toContain("tabCapture");
    expect(manifest).toContain("activeTab");
  });
});
