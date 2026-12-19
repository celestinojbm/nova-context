import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { LIVE_LIMITS } from "@nova/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_RING, ContextRing } from "./context-ring.js";
import { LIVE_SESSION } from "./live-session.js";
import {
  TAB_AUDIO_TRANSCRIPT,
  TabAudioTranscript,
  type AsrOfferResult,
  type AudioSampleInput,
  type ChunkDecision,
  type TabAudioTranscriptOptions,
} from "./tab-audio-transcript.js";

/**
 * Simulated clock only. The planner reads time through the injected clock;
 * a spy on Date.now returning 0 would break the suite if it ever used it.
 */

const T0 = 5_000;
const CAP = LIVE_LIMITS.sessionMaxMs;
const RATE = TAB_AUDIO_TRANSCRIPT.sampleRateHz;

function setup(options: Partial<TabAudioTranscriptOptions> = {}) {
  let t = T0;
  const clock = vi.fn(() => t);
  const planner = new TabAudioTranscript({ clock, ...options });
  return {
    planner,
    clock,
    at(ms: number) {
      t = T0 + ms;
    },
    raw(value: number) {
      t = value;
    },
    now() {
      return t;
    },
  };
}

/** `ms` of constant PCM. 16 samples is exactly 1 ms at 16 kHz. */
function pcm(ms: number, amplitude: number): Int16Array {
  const samples = new Int16Array(ms * (RATE / 1000));
  samples.fill(amplitude);
  return samples;
}

function voice(ms: number, at: number, amplitude = 4_000): AudioSampleInput {
  return { samples: pcm(ms, amplitude), capturedAt: at };
}

function quiet(ms: number, at: number, amplitude = 0): AudioSampleInput {
  return { samples: pcm(ms, amplitude), capturedAt: at };
}

function expectSend(decision: ChunkDecision) {
  expect(decision.action).toBe("send");
  if (decision.action !== "send") throw new Error("expected send");
  return decision;
}

function expectSkip(decision: ChunkDecision, reason: string) {
  expect(decision).toMatchObject({ action: "skip", reason });
  if (decision.action !== "skip") throw new Error("expected skip");
  return decision;
}

function expectIngested(result: AsrOfferResult) {
  expect(result.action).toBe("ingested");
  if (result.action !== "ingested") throw new Error("expected ingested");
  return result;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("constants", () => {
  it("reuses the ring cap and the 30-minute session limit", () => {
    expect(TAB_AUDIO_TRANSCRIPT.maxSegmentChars).toBe(2_000);
    expect(TAB_AUDIO_TRANSCRIPT.maxSegmentChars).toBe(CONTEXT_RING.maxSegmentChars);
    expect(TAB_AUDIO_TRANSCRIPT.channel).toBe("media");
    expect(TAB_AUDIO_TRANSCRIPT.sampleRateHz).toBe(16_000);
    expect(CAP).toBe(30 * 60 * 1000);
    expect(CAP).toBe(CONTEXT_RING.sessionMaxMs);
    expect(CAP).toBe(LIVE_SESSION.maxMs);
    // 8 s of mono PCM16 fits under the byte cap with headroom, so cadence wins on speech.
    const eightSeconds = 8 * TAB_AUDIO_TRANSCRIPT.sampleRateHz * 2;
    expect(eightSeconds).toBeLessThan(TAB_AUDIO_TRANSCRIPT.defaultMaxChunkBytes);
  });

  it("is pure: no chrome, no capture APIs, no clock, no timers, no network", () => {
    const src = readFileSync(resolve(__dirname, "tab-audio-transcript.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bchrome\b/);
    expect(code).not.toMatch(/Date\.now|performance\.now/);
    expect(code).not.toMatch(/setTimeout|setInterval|requestAnimationFrame/);
    expect(code).not.toMatch(/\bfetch\(/);
    expect(code).not.toMatch(/MediaRecorder|tabCapture|AudioContext|webkitAudioContext/);
  });

  it("is not imported by the extension that ships today", () => {
    const root = resolve(__dirname, "..");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === ".wxt" || name === ".output") continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|json|html)$/.test(name)) files.push(path);
      }
    };
    walk(root);
    const wired = files.filter((path) => {
      if (path.endsWith("tab-audio-transcript.ts") || path.endsWith("tab-audio-transcript.test.ts")) {
        return false;
      }
      return readFileSync(path, "utf8").includes("tab-audio-transcript");
    });
    expect(wired).toEqual([]);
    const manifest = readFileSync(resolve(root, "wxt.config.ts"), "utf8");
    expect(manifest).not.toContain("tabCapture");
    expect(manifest).not.toContain("tab-audio");
  });
});

describe("cadence and chunk bounds", () => {
  it("sends a voiced chunk once it has been open for the cadence, and not before", () => {
    const h = setup();
    h.at(1_000);
    expect(h.planner.offerSamples(voice(1_000, T0)).action).toBe("buffered");
    const early = expectSkip(h.planner.tick(), "not_due");
    expect(early.retryInMs).toBe(7_000);
    expect(early.terminal).toBe(false);
    h.at(7_999);
    expect(expectSkip(h.planner.tick(), "not_due").retryInMs).toBe(1);
    h.at(8_000);
    const sent = expectSend(h.planner.tick());
    expect(sent.requestId).toBe(1);
    expect(sent.chunk.sampleRateHz).toBe(RATE);
    expect(sent.chunk.startMs).toBe(T0);
    expect(sent.chunk.endMs).toBe(T0 + 1_000);
    expect(sent.chunk.samples.length).toBe(RATE);
    expect(h.planner.stats().chunksSent).toBe(1);
  });

  it("does not send an empty planner, and an empty slab never opens a chunk", () => {
    const h = setup();
    const skip = expectSkip(h.planner.tick(), "empty");
    expect(skip.retryInMs).toBeNull();
    h.at(100);
    expect(h.planner.offerSamples({ samples: new Int16Array(0), capturedAt: T0 })).toEqual({
      action: "dropped",
      reason: "empty_samples",
    });
    expectSkip(h.planner.tick(), "empty");
  });

  it("places each slab at its own offset and pads a gap with zeros, so samples match the clock", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(500);
    expect(h.planner.offerSamples(voice(100, T0, 1_000)).action).toBe("buffered");
    expect(h.planner.offerSamples(voice(100, T0 + 400, 2_000))).toEqual({
      action: "buffered",
      chunkMs: 500,
      chunkBytes: 500 * 16 * 2,
    });
    h.at(1_000);
    const sent = expectSend(h.planner.tick());
    expect(sent.chunk.startMs).toBe(T0);
    expect(sent.chunk.endMs).toBe(T0 + 500);
    // 500 ms of PCM for 500 ms of clock: sample n is at startMs + n / 16.
    expect(sent.chunk.samples.length).toBe(500 * 16);
    expect(sent.chunk.samples[0]).toBe(1_000);
    expect(sent.chunk.samples[1_599]).toBe(1_000);
    expect(sent.chunk.samples[1_600]).toBe(0);
    expect(sent.chunk.samples[6_399]).toBe(0);
    expect(sent.chunk.samples[6_400]).toBe(2_000);
    expect(sent.chunk.samples[7_999]).toBe(2_000);
  });

  it("anchors speech after a gap where it was captured, not where it would sit without the gap", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(500);
    h.planner.offerSamples(quiet(100, T0));
    h.planner.offerSamples(voice(100, T0 + 400));
    h.at(1_000);
    const sent = expectSend(h.planner.tick());
    // ASR reports the speech at its offset inside the PCM it was given.
    const firstVoiced = sent.chunk.samples.findIndex((v) => v !== 0);
    const offsetMs = (firstVoiced / RATE) * 1000;
    const result = expectIngested(
      h.planner.offer(sent.requestId, [{ text: "hola", startMs: offsetMs, endMs: offsetMs + 100 }]),
    );
    expect(result.segments[0]).toMatchObject({ startMs: T0 + 400, endMs: T0 + 500 });
  });

  it("counts a gap against the byte cap", () => {
    // 1 600 bytes = 800 samples = 50 ms.
    const h = setup({ maxChunkBytes: 1_600, maxChunkDurationMs: 1_000 });
    h.at(500);
    expect(h.planner.offerSamples(voice(10, T0)).action).toBe("buffered");
    // 10 ms of audio after a 40 ms gap is 60 ms of timeline: over the cap.
    expect(h.planner.offerSamples(voice(10, T0 + 50))).toEqual({ action: "dropped", reason: "chunk_full" });
    // A 30 ms gap fits exactly.
    expect(h.planner.offerSamples(voice(10, T0 + 40)).action).toBe("buffered");
    const sent = expectSend(h.planner.tick());
    expect(sent.chunk.samples.length).toBe(800);
  });

  it("drops silence without an ASR request, then sends the next voiced chunk", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(1_000);
    expect(h.planner.offerSamples(quiet(1_000, T0)).action).toBe("buffered");
    const skipped = expectSkip(h.planner.tick(), "silence");
    expect(skipped.terminal).toBe(false);
    expect(h.planner.stats().chunksSent).toBe(0);
    h.at(2_000);
    expect(h.planner.offerSamples(voice(1_000, T0 + 1_000)).action).toBe("buffered");
    expectSend(h.planner.tick());
    expect(h.planner.stats().chunksSent).toBe(1);
    expect(h.planner.stats().skips.silence).toBe(1);
  });

  it("treats RMS at the threshold as silence and one unit above it as voice", () => {
    const h = setup({ maxChunkDurationMs: 100, silenceRmsThreshold: 300 });
    h.at(100);
    expect(h.planner.offerSamples(quiet(100, T0, 300)).action).toBe("buffered");
    expectSkip(h.planner.tick(), "silence");
    h.at(200);
    expect(h.planner.offerSamples(quiet(100, T0 + 100, -301)).action).toBe("buffered");
    expectSend(h.planner.tick());
  });

  it("sends a chunk that mixed silence and voice, because some energy was present", () => {
    const h = setup({ maxChunkDurationMs: 500 });
    h.at(500);
    expect(h.planner.offerSamples(quiet(100, T0)).action).toBe("buffered");
    expect(h.planner.offerSamples(voice(100, T0 + 100)).action).toBe("buffered");
    const sent = expectSend(h.planner.tick());
    expect(sent.chunk.samples.length).toBe(3_200);
  });

  it("refuses a slab larger than the byte cap and does not open a chunk with it", () => {
    const h = setup({ maxChunkBytes: 64, maxChunkDurationMs: 60_000 });
    const tooBig = new Int16Array(40); // 80 bytes
    tooBig.fill(4_000);
    h.at(1_000);
    expect(h.planner.offerSamples({ samples: tooBig, capturedAt: T0 })).toEqual({
      action: "dropped",
      reason: "chunk_full",
    });
    expectSkip(h.planner.tick(), "empty");
    expect(tooBig[0]).toBe(4_000);
  });

  it("flushes the buffered chunk immediately when the next slab would exceed the byte cap", () => {
    const h = setup({ maxChunkBytes: 64, maxChunkDurationMs: 60_000 });
    const first = new Int16Array(20); // 40 bytes
    first.fill(1_500);
    const second = new Int16Array(20);
    second.fill(2_500);
    h.at(1_000);
    const buffered = h.planner.offerSamples({ samples: first, capturedAt: T0 });
    expect(buffered).toMatchObject({ action: "buffered", chunkBytes: 40 });
    expect(h.planner.offerSamples({ samples: second, capturedAt: T0 + 20 })).toEqual({
      action: "dropped",
      reason: "chunk_full",
    });
    // Cadence is a minute away; the byte pressure is what makes it due.
    const sent = expectSend(h.planner.tick());
    expect(sent.chunk.samples.length).toBe(20);
    expect(sent.chunk.samples[0]).toBe(1_500);
    expect(first[0]).toBe(1_500);
  });

  it("keeps at most one chunk of lookahead while a request is in flight", () => {
    const h = setup({ maxChunkBytes: 64, maxChunkDurationMs: 100 });
    h.at(100);
    h.planner.offerSamples({ samples: pcm(1, 4_000).subarray(0, 16), capturedAt: T0 });
    // 16 samples = 32 bytes, under the cap, and 1 ms of audio. Open long enough? 
    // max duration is 100, chunk start T0, now is T0+100. Due.
    expectSend(h.planner.tick());
    const fill = new Int16Array(20); // 40 bytes; two of them pass the 64-byte cap
    fill.fill(4_000);
    h.at(200);
    // 20 samples last 1.25 ms, so both slabs have already ended by t = 200.
    expect(h.planner.offerSamples({ samples: fill, capturedAt: T0 + 100 }).action).toBe("buffered");
    expect(h.planner.offerSamples({ samples: fill, capturedAt: T0 + 102 })).toEqual({
      action: "dropped",
      reason: "chunk_full",
    });
    expect(h.planner.stats().chunksSent).toBe(1);
  });
});

describe("no overlapping ASR requests", () => {
  it("skips while a request is in flight instead of sending a second chunk", () => {
    const h = setup({ maxChunkDurationMs: 1_000, requestTimeoutMs: 5_000 });
    h.at(1_000);
    h.planner.offerSamples(voice(1_000, T0));
    const first = expectSend(h.planner.tick());
    h.at(2_000);
    h.planner.offerSamples(voice(1_000, T0 + 1_000));
    const skip = expectSkip(h.planner.tick(), "in_flight");
    expect(skip.retryInMs).toBe(4_000);
    expect(h.planner.stats().chunksSent).toBe(1);
    h.planner.offer(first.requestId, [{ text: "one", startMs: 0, endMs: 1_000 }]);
    const second = expectSend(h.planner.tick());
    expect(second.requestId).not.toBe(first.requestId);
  });

  it("abandons a hung request at the timeout so the session can send again", () => {
    const h = setup({ maxChunkDurationMs: 1_000, requestTimeoutMs: 3_000 });
    h.at(1_000);
    h.planner.offerSamples(voice(1_000, T0));
    const hung = expectSend(h.planner.tick());
    h.at(3_999);
    expectSkip(h.planner.tick(), "in_flight");
    h.at(4_000);
    h.planner.offerSamples(voice(1_000, T0 + 1_000));
    const next = expectSend(h.planner.tick());
    expect(next.requestId).not.toBe(hung.requestId);
    expect(h.planner.stats().chunksAbandoned).toBe(1);
    expect(h.planner.stats().lastError).toBe("asr_request_timeout");
    expect(h.planner.offer(hung.requestId, [{ text: "late", startMs: 0, endMs: 1_000 }])).toEqual({
      action: "dropped",
      reason: "stale_request",
    });
    expect(h.planner.stats().segmentsAccepted).toBe(0);
  });

  it("a late offer at the exact timeout is stale and is not also counted as a failure", () => {
    const h = setup({ maxChunkDurationMs: 100, requestTimeoutMs: 1_000 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    const id = expectSend(h.planner.tick()).requestId;
    h.at(1_100);
    expect(h.planner.offer(id, [{ text: "too late", startMs: 0, endMs: 100 }])).toEqual({
      action: "dropped",
      reason: "stale_request",
    });
    h.planner.fail(id, "also late");
    expect(h.planner.stats()).toMatchObject({
      chunksSent: 1,
      chunksFailed: 0,
      chunksAbandoned: 1,
      segmentsAccepted: 0,
      lastError: "asr_request_timeout",
    });
  });

  it("fail() frees the slot, records the error, and ignores a second report", () => {
    const h = setup({ maxChunkDurationMs: 100 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    const id = expectSend(h.planner.tick()).requestId;
    h.planner.fail(id, "network down");
    expect(h.planner.stats().chunksFailed).toBe(1);
    expect(h.planner.stats().lastError).toBe("network down");
    h.planner.fail(id);
    h.planner.fail(999);
    expect(h.planner.offer(id, [{ text: "nope", startMs: 0, endMs: 100 }])).toEqual({
      action: "dropped",
      reason: "stale_request",
    });
    expect(h.planner.stats().chunksFailed).toBe(1);
    h.at(200);
    h.planner.offerSamples(voice(100, T0 + 100));
    expectSend(h.planner.tick());
  });

  it("uses a default error string when fail() is given none", () => {
    const h = setup({ maxChunkDurationMs: 100 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    h.planner.fail(expectSend(h.planner.tick()).requestId);
    expect(h.planner.stats().lastError).toBe("asr_request_failed");
  });

  it("keeps the previous error after a later chunk succeeds", () => {
    const h = setup({ maxChunkDurationMs: 100 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    h.planner.fail(expectSend(h.planner.tick()).requestId, "first");
    h.at(200);
    h.planner.offerSamples(voice(100, T0 + 100));
    const id = expectSend(h.planner.tick()).requestId;
    expectIngested(h.planner.offer(id, [{ text: "ok", startMs: 0, endMs: 100 }]));
    expect(h.planner.stats().lastError).toBe("first");
  });
});

describe("privacy gates G1 and G5", () => {
  it("buffers nothing and emits nothing while the session is inactive", () => {
    const h = setup({ sessionActive: false, maxChunkDurationMs: 100 });
    h.at(500);
    expect(h.planner.offerSamples(voice(100, T0))).toEqual({
      action: "dropped",
      reason: "session_inactive",
    });
    const skip = expectSkip(h.planner.tick(), "session_inactive");
    expect(skip.terminal).toBe(false);
    expect(skip.retryInMs).toBeNull();
    expect(h.planner.stats().chunksSent).toBe(0);
  });

  it("buffers nothing on a denied or secure surface", () => {
    const h = setup({ surfaceAllowed: false, maxChunkDurationMs: 100 });
    h.at(500);
    expect(h.planner.offerSamples(voice(100, T0))).toEqual({
      action: "dropped",
      reason: "surface_denied",
    });
    expectSkip(h.planner.tick(), "surface_denied");
    expect(h.planner.stats().chunksSent).toBe(0);
    expect(h.planner.stats().segmentsAccepted).toBe(0);
  });

  it("reports the denied surface when the session is also inactive", () => {
    const h = setup({ sessionActive: false, surfaceAllowed: false });
    expectSkip(h.planner.tick(), "surface_denied");
    expect(h.planner.offerSamples(voice(10, T0))).toEqual({
      action: "dropped",
      reason: "surface_denied",
    });
  });

  it("pause discards pending audio and rejects the ASR result of the request that was live", () => {
    const h = setup({ maxChunkDurationMs: 100 });
    h.at(50);
    expect(h.planner.offerSamples(voice(50, T0)).action).toBe("buffered");
    h.at(100);
    const live = expectSend(h.planner.tick());
    h.planner.offerSamples(voice(50, T0 + 100));
    h.planner.setSessionActive(false);
    expect(h.planner.offer(live.requestId, [{ text: "keep me", startMs: 0, endMs: 100 }])).toEqual({
      action: "dropped",
      reason: "session_inactive",
    });
    expect(h.planner.stats().segmentsAccepted).toBe(0);
    h.planner.setSessionActive(true);
    // The slab that arrived before the pause was discarded, not flushed.
    expectSkip(h.planner.tick(), "empty");
    h.at(200);
    h.planner.offerSamples(voice(50, T0 + 150));
    h.at(250);
    const again = expectSend(h.planner.tick());
    expect(again.requestId).not.toBe(live.requestId);
    const ingested = expectIngested(
      h.planner.offer(again.requestId, [{ text: "after", startMs: 0, endMs: 50 }]),
    );
    expect(ingested.segments.map((segment) => segment.text)).toEqual(["after"]);
  });

  it("a denied surface cancels the live request even if the surface is allowed again before the result", () => {
    const h = setup({ maxChunkDurationMs: 100 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    const live = expectSend(h.planner.tick());
    h.planner.setSurfaceAllowed(false);
    h.planner.setSurfaceAllowed(true);
    expect(h.planner.offer(live.requestId, [{ text: "secret", startMs: 0, endMs: 100 }])).toEqual({
      action: "dropped",
      reason: "surface_denied",
    });
    expectSkip(h.planner.tick(), "empty");
  });

  it("refuses audio captured during a pause even when it is delivered after the resume", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(1_000);
    h.planner.setSessionActive(false);
    h.at(3_000);
    h.planner.setSessionActive(true);
    // Captured 1.5 s to 2.5 s, entirely inside the pause, delivered late.
    expect(h.planner.offerSamples(voice(1_000, T0 + 1_500))).toEqual({
      action: "dropped",
      reason: "captured_while_gated",
    });
    // A slab that straddles the resume is refused whole: it holds paused audio.
    expect(h.planner.offerSamples(voice(100, T0 + 2_950)).action).toBe("dropped");
    h.at(3_200);
    expect(h.planner.offerSamples(voice(200, T0 + 3_000)).action).toBe("buffered");
  });

  it("refuses audio captured on a denied surface even when it is delivered after the surface is allowed", () => {
    const h = setup({ surfaceAllowed: false, maxChunkDurationMs: 1_000 });
    h.at(2_000);
    h.planner.setSurfaceAllowed(true);
    expect(h.planner.offerSamples(voice(500, T0 + 500))).toEqual({
      action: "dropped",
      reason: "captured_while_gated",
    });
    // Both gates must be open: reopening one while the other is closed does not count.
    h.at(3_000);
    h.planner.setSessionActive(false);
    h.at(4_000);
    h.planner.setSurfaceAllowed(false);
    h.planner.setSessionActive(true);
    h.at(5_000);
    h.planner.setSurfaceAllowed(true);
    expect(h.planner.offerSamples(voice(500, T0 + 4_200)).action).toBe("dropped");
    h.at(5_500);
    expect(h.planner.offerSamples(voice(500, T0 + 5_000)).action).toBe("buffered");
  });

  it("does not block the resumed session on the cancelled request", () => {
    const h = setup({ maxChunkDurationMs: 100, requestTimeoutMs: 60_000 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    const first = expectSend(h.planner.tick());
    h.planner.setSessionActive(false);
    h.planner.setSessionActive(true);
    h.at(200);
    h.planner.offerSamples(voice(100, T0 + 100));
    const second = expectSend(h.planner.tick());
    expect(second.requestId).not.toBe(first.requestId);
    expect(h.planner.offer(first.requestId, [{ text: "old", startMs: 0, endMs: 100 }])).toEqual({
      action: "dropped",
      reason: "session_inactive",
    });
    expect(expectIngested(h.planner.offer(second.requestId, [{ text: "new", startMs: 0, endMs: 100 }])).segments).toHaveLength(1);
  });
});

describe("stop, purge, and the 30-minute cap", () => {
  it("stop() is terminal, discards the pending chunk, and drops audio still in flight", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    h.at(1_000);
    const live = expectSend(h.planner.tick());
    h.planner.offerSamples(voice(100, T0 + 1_000));
    h.planner.stop();
    h.planner.stop();
    const ended = expectSkip(h.planner.tick(), "stopped");
    expect(ended.terminal).toBe(true);
    expect(ended.retryInMs).toBeNull();
    expect(h.planner.offerSamples(voice(100, T0 + 1_100))).toEqual({ action: "dropped", reason: "stopped" });
    expect(h.planner.offer(live.requestId, [{ text: "after stop", startMs: 0, endMs: 100 }])).toEqual({
      action: "dropped",
      reason: "stopped",
    });
    h.planner.setSessionActive(true);
    h.planner.setSurfaceAllowed(true);
    expectSkip(h.planner.tick(), "stopped");
  });

  it("purge() discards pending state and rejects a late result, and a later stop does not rewrite it", () => {
    const h = setup({ maxChunkDurationMs: 100 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    const live = expectSend(h.planner.tick());
    h.planner.offerSamples(voice(50, T0 + 100));
    h.planner.purge();
    h.planner.purge();
    h.planner.stop();
    expect(expectSkip(h.planner.tick(), "purged").terminal).toBe(true);
    expect(h.planner.offerSamples(voice(50, T0 + 150))).toEqual({ action: "dropped", reason: "purged" });
    expect(h.planner.offer(live.requestId, [{ text: "purged", startMs: 0, endMs: 100 }])).toEqual({
      action: "dropped",
      reason: "purged",
    });
    expect(h.planner.stats().segmentsAccepted).toBe(0);
  });

  it("a stop after a pause is the reason a late result is rejected with", () => {
    const h = setup({ maxChunkDurationMs: 100 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    const live = expectSend(h.planner.tick());
    h.planner.setSessionActive(false);
    h.planner.stop();
    expect(h.planner.offer(live.requestId, [{ text: "no", startMs: 0, endMs: 100 }])).toEqual({
      action: "dropped",
      reason: "stopped",
    });
    expectSkip(h.planner.tick(), "stopped");
  });

  it("fail() on a request that pause already cancelled does not count as an ASR failure", () => {
    const h = setup({ maxChunkDurationMs: 100 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    const id = expectSend(h.planner.tick()).requestId;
    h.planner.setSessionActive(false);
    h.planner.fail(id, "should be ignored");
    expect(h.planner.stats().chunksFailed).toBe(0);
    expect(h.planner.stats().lastError).toBeNull();
    expect(h.planner.offer(id, [{ text: "no", startMs: 0, endMs: 100 }])).toEqual({
      action: "dropped",
      reason: "stale_request",
    });
  });

  it("sends up to the last second and becomes terminal at exactly 30:00.000", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(CAP - 1_000);
    h.planner.offerSamples(voice(1_000, T0 + CAP - 2_000));
    h.at(CAP - 1);
    // Chunk opened at CAP-2000, due at CAP-1000, and now is still inside the session.
    h.at(CAP - 1_000);
    expectSend(h.planner.tick());
    h.at(CAP);
    const ended = expectSkip(h.planner.tick(), "session_expired");
    expect(ended.terminal).toBe(true);
    expect(ended.retryInMs).toBeNull();
    expect(h.planner.expired()).toBe(true);
    expect(h.planner.offerSamples(voice(10, T0 + CAP - 10))).toEqual({
      action: "dropped",
      reason: "session_expired",
    });
  });

  it("drops a result that arrives after the cap and discards audio that was still buffering", () => {
    // Longer than the cap, so the rejection comes from the session ending
    // and not from the request timing out on the same clock jump.
    const h = setup({ maxChunkDurationMs: 1_000, requestTimeoutMs: CAP });
    h.at(1_000);
    h.planner.offerSamples(voice(1_000, T0));
    const live = expectSend(h.planner.tick());
    h.planner.offerSamples(voice(100, T0 + 1_000));
    h.at(CAP);
    expect(h.planner.offer(live.requestId, [{ text: "after cap", startMs: 0, endMs: 1_000 }])).toEqual({
      action: "dropped",
      reason: "session_expired",
    });
    expectSkip(h.planner.tick(), "session_expired");
    expect(h.planner.stats().chunksSent).toBe(1);
  });

  it("stays expired if the clock rewinds", () => {
    const h = setup();
    h.at(CAP + 5_000);
    expectSkip(h.planner.tick(), "session_expired");
    h.at(0);
    expectSkip(h.planner.tick(), "session_expired");
    expect(h.planner.expired()).toBe(true);
    expect(h.planner.offerSamples(voice(10, T0))).toEqual({
      action: "dropped",
      reason: "session_expired",
    });
  });

  it("a clock that steps back does not extend a live request past its timeout", () => {
    const h = setup({ maxChunkDurationMs: 100, requestTimeoutMs: 1_000 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    const id = expectSend(h.planner.tick()).requestId;
    h.at(1_099);
    expectSkip(h.planner.tick(), "in_flight");
    h.at(0);
    // The rewind is ignored: the request is still in flight on the high watermark.
    expectSkip(h.planner.tick(), "in_flight");
    h.at(1_100);
    expect(h.planner.offer(id, [{ text: "rewound", startMs: 0, endMs: 100 }])).toEqual({
      action: "dropped",
      reason: "stale_request",
    });
    expect(h.planner.stats().chunksAbandoned).toBe(1);
  });

  it("honours an explicit startedAt earlier than the clock", () => {
    const h = setup({ startedAt: T0 - 10_000, maxChunkDurationMs: 100 });
    h.at(CAP - 10_000);
    expect(h.planner.expired()).toBe(true);
    expectSkip(h.planner.tick(), "session_expired");
  });

  it("is not expired one ms before the cap of an earlier startedAt", () => {
    const h = setup({ startedAt: T0 - 10_000, maxChunkDurationMs: 100 });
    h.at(CAP - 10_001);
    expect(h.planner.expired()).toBe(false);
    h.planner.offerSamples(voice(100, T0 - 10_000 + CAP - 10_001 - 100));
    expectSend(h.planner.tick());
  });
});

describe("sample rejection", () => {
  it("drops audio from before the session and audio that has not finished yet", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(1_000);
    expect(h.planner.offerSamples(voice(10, T0 - 1))).toEqual({
      action: "dropped",
      reason: "before_session",
    });
    expect(h.planner.offerSamples(voice(10, T0 + 1_000))).toEqual({
      action: "dropped",
      reason: "outside_window",
    });
    // Starts now, so its samples would end in the future.
    expect(h.planner.offerSamples(voice(10, h.now()))).toEqual({
      action: "dropped",
      reason: "outside_window",
    });
    expectSkip(h.planner.tick(), "empty");
  });

  it("drops a slab that overlaps audio already in the chunk", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(500);
    expect(h.planner.offerSamples(voice(100, T0)).action).toBe("buffered");
    expect(h.planner.offerSamples(voice(100, T0 + 50))).toEqual({
      action: "dropped",
      reason: "non_monotonic",
    });
    h.at(1_000);
    const sent = expectSend(h.planner.tick());
    expect(sent.chunk.samples.length).toBe(1_600);
  });

  it("refuses audio already sent in an earlier chunk, so ASR never hears it twice", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(1_000);
    h.planner.offerSamples(voice(1_000, T0));
    expectSend(h.planner.tick());
    expect(h.planner.offerSamples(voice(500, T0 + 200))).toEqual({
      action: "dropped",
      reason: "non_monotonic",
    });
    expect(h.planner.offerSamples(voice(0.5, T0 + 999.5)).action).toBe("dropped");
    expectSkip(h.planner.tick(), "in_flight");
    h.at(1_500);
    expect(h.planner.offerSamples(voice(500, T0 + 1_000)).action).toBe("buffered");
  });

  it("treats an overlap under half a sample as jitter and snaps the slab to the end", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(1_000);
    h.planner.offerSamples(voice(100, T0, 1_000));
    // 0.02 ms early is under half a sample (0.03125 ms).
    expect(h.planner.offerSamples(voice(100, T0 + 100 - 0.02, 2_000)).action).toBe("buffered");
    const sent = expectSend(h.planner.tick());
    expect(sent.chunk.samples.length).toBe(3_200);
    expect(sent.chunk.samples[1_599]).toBe(1_000);
    expect(sent.chunk.samples[1_600]).toBe(2_000);
  });

  it("copies samples, so a later edit of the caller buffer is not what ASR would see", () => {
    const h = setup({ maxChunkDurationMs: 100 });
    const samples = pcm(100, 4_000);
    h.at(100);
    h.planner.offerSamples({ samples, capturedAt: T0 });
    samples.fill(7);
    const sent = expectSend(h.planner.tick());
    expect(sent.chunk.samples[0]).toBe(4_000);
    expect(sent.chunk.samples[sent.chunk.samples.length - 1]).toBe(4_000);
    sent.chunk.samples.fill(9);
    expect(samples[0]).toBe(7);
  });

  it("rejects a non-array and a non-finite timestamp", () => {
    const h = setup();
    h.at(100);
    expect(() => h.planner.offerSamples({ samples: [] as unknown as Int16Array, capturedAt: T0 })).toThrow(
      TypeError,
    );
    expect(() => h.planner.offerSamples({ samples: new Int16Array(16), capturedAt: Number.NaN })).toThrow(
      TypeError,
    );
    expect(h.planner.stats().chunksSent).toBe(0);
  });
});

describe("ASR segments into the ring", () => {
  it("anchors offsets to the session clock, trims, and tags tab audio as media", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(1_000);
    h.planner.offerSamples(voice(1_000, T0));
    const sent = expectSend(h.planner.tick());
    const ingested = expectIngested(
      h.planner.offer(sent.requestId, [
        { text: "  hello there  ", startMs: 100, endMs: 400 },
        { text: "world", startMs: 400, endMs: 1_000 },
      ]),
    );
    expect(ingested.rejected).toEqual([]);
    expect(ingested.segments).toEqual([
      { text: "hello there", startMs: T0 + 100, endMs: T0 + 400, channel: "media" },
      { text: "world", startMs: T0 + 400, endMs: T0 + 1_000, channel: "media" },
    ]);
    const ring = new ContextRing(T0);
    for (const segment of ingested.segments) {
      expect(ring.pushTranscript(segment, T0 + 1_000)).toEqual({ accepted: true });
    }
    expect(ring.promote(T0 + 1_000).transcript.map((segment) => segment.text)).toEqual([
      "hello there",
      "world",
    ]);
  });

  it("rejects the bad segments in a batch and keeps the good ones", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(1_000);
    h.planner.offerSamples(voice(1_000, T0));
    const id = expectSend(h.planner.tick()).requestId;
    const ingested = expectIngested(
      h.planner.offer(id, [
        { text: "kept", startMs: 0, endMs: 100 },
        { text: "   ", startMs: 0, endMs: 100 },
        { text: "negative", startMs: -1, endMs: 10 },
        { text: "backwards", startMs: 50, endMs: 40 },
        { text: "past the tolerance", startMs: 0, endMs: 1_000 + TAB_AUDIO_TRANSCRIPT.defaultAsrEndToleranceMs + 1 },
        { text: "nan", startMs: Number.NaN, endMs: 10 },
        { text: 12 as unknown as string, startMs: 0, endMs: 10 },
        { text: "point", startMs: 1_000, endMs: 1_000 },
      ]),
    );
    expect(ingested.segments.map((segment) => segment.text)).toEqual(["kept", "point"]);
    expect(ingested.rejected).toEqual([
      { index: 1, reason: "empty_text" },
      { index: 2, reason: "invalid_span" },
      { index: 3, reason: "invalid_span" },
      { index: 4, reason: "invalid_span" },
      { index: 5, reason: "invalid_span" },
      { index: 6, reason: "empty_text" },
    ]);
    expect(h.planner.stats()).toMatchObject({ segmentsAccepted: 2, segmentsRejected: 6 });
  });

  describe("ASR endMs tolerance", () => {
    const TOL = TAB_AUDIO_TRANSCRIPT.defaultAsrEndToleranceMs;

    function sentChunk(options: Partial<TabAudioTranscriptOptions> = {}) {
      const h = setup({ maxChunkDurationMs: 1_000, ...options });
      h.at(1_000);
      h.planner.offerSamples(voice(1_000, T0));
      const id = expectSend(h.planner.tick()).requestId;
      return { h, id };
    }

    it("clamps an endMs a frame past the chunk to the chunk end", () => {
      const { h, id } = sentChunk();
      // Whisper rounds to 20 ms: the last segment of 1000 ms of audio ends at 1020.
      const ingested = expectIngested(h.planner.offer(id, [{ text: "tail", startMs: 600, endMs: 1_020 }]));
      expect(ingested.rejected).toEqual([]);
      expect(ingested.segments).toEqual([{ text: "tail", startMs: T0 + 600, endMs: T0 + 1_000, channel: "media" }]);
      expect(h.planner.stats()).toMatchObject({ segmentsAccepted: 1, segmentsRejected: 0, segmentsClamped: 1 });
    });

    it("accepts exactly the tolerance and rejects one ms more", () => {
      const { h, id } = sentChunk();
      const ingested = expectIngested(
        h.planner.offer(id, [
          { text: "edge", startMs: 0, endMs: 1_000 + TOL },
          { text: "over", startMs: 0, endMs: 1_000 + TOL + 1 },
        ]),
      );
      expect(ingested.segments.map((segment) => [segment.text, segment.endMs])).toEqual([["edge", T0 + 1_000]]);
      expect(ingested.rejected).toEqual([{ index: 1, reason: "invalid_span" }]);
      expect(h.planner.stats()).toMatchObject({ segmentsAccepted: 1, segmentsRejected: 1, segmentsClamped: 1 });
    });

    it("does not count an in-range end as clamped", () => {
      const { h, id } = sentChunk();
      expectIngested(h.planner.offer(id, [{ text: "inside", startMs: 0, endMs: 1_000 }]));
      expect(h.planner.stats()).toMatchObject({ segmentsAccepted: 1, segmentsClamped: 0 });
    });

    it("still rejects a start past the chunk even when the end is within tolerance", () => {
      const { h, id } = sentChunk();
      const ingested = expectIngested(h.planner.offer(id, [{ text: "ghost", startMs: 1_010, endMs: 1_020 }]));
      expect(ingested.segments).toEqual([]);
      expect(ingested.rejected).toEqual([{ index: 0, reason: "invalid_span" }]);
      expect(h.planner.stats().segmentsClamped).toBe(0);
    });

    it("keeps a start at the chunk end as a point segment after clamping", () => {
      const { h, id } = sentChunk();
      const ingested = expectIngested(h.planner.offer(id, [{ text: "last word", startMs: 1_000, endMs: 1_040 }]));
      expect(ingested.segments).toEqual([
        { text: "last word", startMs: T0 + 1_000, endMs: T0 + 1_000, channel: "media" },
      ]);
    });

    it("still rejects a non-finite end", () => {
      const { h, id } = sentChunk();
      const ingested = expectIngested(
        h.planner.offer(id, [{ text: "inf", startMs: 0, endMs: Number.POSITIVE_INFINITY }]),
      );
      expect(ingested.rejected).toEqual([{ index: 0, reason: "invalid_span" }]);
    });

    it("splits a long clamped segment so the last piece ends at the chunk end", () => {
      const max = TAB_AUDIO_TRANSCRIPT.maxSegmentChars;
      const { h, id } = sentChunk();
      const text = "a".repeat(max + 500);
      const ingested = expectIngested(h.planner.offer(id, [{ text, startMs: 0, endMs: 1_100 }]));
      const pieces = ingested.segments;
      expect(pieces.length).toBeGreaterThan(1);
      expect(pieces[0]?.startMs).toBe(T0);
      expect(pieces[pieces.length - 1]?.endMs).toBe(T0 + 1_000);
      expect(pieces.every((piece) => piece.endMs <= T0 + 1_000)).toBe(true);
      expect(h.planner.stats().segmentsClamped).toBe(1);
    });

    it("lands clamped segments inside the next chunk's start in a real ContextRing", () => {
      const h = setup({ maxChunkDurationMs: 1_000 });
      const ring = new ContextRing(T0);
      h.at(1_000);
      h.planner.offerSamples(voice(1_000, T0));
      const first = expectSend(h.planner.tick()).requestId;
      const a = expectIngested(h.planner.offer(first, [{ text: "first", startMs: 0, endMs: 1_020 }]));
      h.at(2_000);
      h.planner.offerSamples(voice(1_000, T0 + 1_000));
      const second = expectSend(h.planner.tick()).requestId;
      const b = expectIngested(h.planner.offer(second, [{ text: "second", startMs: 0, endMs: 980 }]));
      // The clamped end of chunk one never overlaps the start of chunk two.
      expect(a.segments[0]?.endMs).toBeLessThanOrEqual(b.segments[0]?.startMs as number);
      for (const segment of [...a.segments, ...b.segments]) {
        expect(ring.pushTranscript(segment, T0 + 2_000)).toEqual({ accepted: true });
      }
    });

    it("can be disabled with asrEndToleranceMs: 0", () => {
      const { h, id } = sentChunk({ asrEndToleranceMs: 0 });
      const ingested = expectIngested(h.planner.offer(id, [{ text: "strict", startMs: 0, endMs: 1_001 }]));
      expect(ingested.rejected).toEqual([{ index: 0, reason: "invalid_span" }]);
      expect(h.planner.stats().segmentsClamped).toBe(0);
    });
  });

  it("splits text over the ring cap without cutting a surrogate pair, and the pieces cover the span", () => {
    const max = TAB_AUDIO_TRANSCRIPT.maxSegmentChars;
    const emoji = "\u{1F600}";
    expect(emoji).toHaveLength(2);
    const text = `${"a".repeat(max - 1)}${emoji}${"b".repeat(10)}`;
    expect(text.length).toBe(max + 11);
    expect(text.isWellFormed()).toBe(true);

    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(1_000);
    h.planner.offerSamples(voice(1_000, T0));
    const id = expectSend(h.planner.tick()).requestId;
    const ingested = expectIngested(h.planner.offer(id, [{ text, startMs: 0, endMs: 1_000 }]));
    const pieces = ingested.segments;
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.text.length <= max)).toBe(true);
    expect(pieces.every((piece) => piece.text.isWellFormed())).toBe(true);
    expect(pieces.map((piece) => piece.text).join("")).toBe(text);
    expect(pieces[0]?.startMs).toBe(T0);
    expect(pieces[pieces.length - 1]?.endMs).toBe(T0 + 1_000);
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      expect(piece.endMs).toBeGreaterThanOrEqual(piece.startMs);
      expect(piece.channel).toBe("media");
      if (i > 0) expect(piece.startMs).toBe(pieces[i - 1]!.endMs);
    }
    // The cut backs up off the high surrogate, so the emoji stays in one piece.
    expect(pieces.some((piece) => piece.text.includes(emoji))).toBe(true);
    const ring = new ContextRing(T0);
    for (const piece of pieces) {
      expect(ring.pushTranscript(piece, T0 + 1_000).accepted).toBe(true);
    }
  });

  it("drops a piece that is only whitespace, so every returned segment is one the ring accepts", () => {
    const ring = new ContextRing(T0);
    const h = setup({ maxChunkDurationMs: 1_000 });
    h.at(1_000);
    h.planner.offerSamples(voice(1_000, T0));
    const id = expectSend(h.planner.tick()).requestId;
    const text = `a${" ".repeat(5_000)}b`;
    const result = expectIngested(h.planner.offer(id, [{ text, startMs: 0, endMs: 1_000 }]));
    expect(result.segments.map((s) => s.text)).toEqual(["a", "b"]);
    expect(result.rejected).toEqual([]);
    for (const segment of result.segments) {
      expect(ring.pushTranscript(segment, h.now())).toEqual({ accepted: true });
    }
  });

  it("splits a long ascii segment into ring-sized pieces whose clock spans add up", () => {
    const max = CONTEXT_RING.maxSegmentChars;
    const text = "x".repeat(max * 2 + 10);
    const h = setup({ maxChunkDurationMs: 4_010 });
    h.at(4_010);
    h.planner.offerSamples(voice(4_010, T0));
    const id = expectSend(h.planner.tick()).requestId;
    const pieces = expectIngested(h.planner.offer(id, [{ text, startMs: 0, endMs: 4_010 }])).segments;
    expect(pieces.map((piece) => piece.text.length)).toEqual([max, max, 10]);
    expect(pieces[0]).toMatchObject({ startMs: T0, channel: "media" });
    expect(pieces[2]?.endMs).toBe(T0 + 4_010);
    const covered = (pieces[2]?.endMs ?? 0) - (pieces[0]?.startMs ?? 0);
    expect(covered).toBe(4_010);
  });

  it("a minute of 1-second chunks lands in the ring as media, and nothing older than the window is required", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    const ring = new ContextRing(T0);
    for (let second = 1; second <= 60; second++) {
      const now = T0 + second * 1_000;
      h.at(second * 1_000);
      expect(h.planner.offerSamples(voice(1_000, now - 1_000, 1_000 + second)).action).toBe("buffered");
      const sent = expectSend(h.planner.tick());
      const ingested = expectIngested(
        h.planner.offer(sent.requestId, [{ text: `word ${second}`, startMs: 0, endMs: 1_000 }]),
      );
      expect(ingested.segments).toHaveLength(1);
      expect(ring.pushTranscript(ingested.segments[0]!, now).accepted).toBe(true);
    }
    const status = ring.status(T0 + 60_000);
    expect(status.transcriptCount).toBe(60);
    expect(ring.promote(T0 + 60_000).transcript.every((segment) => segment.channel === "media")).toBe(true);
    expect(h.planner.stats()).toMatchObject({
      chunksSent: 60,
      chunksFailed: 0,
      chunksAbandoned: 0,
      segmentsAccepted: 60,
      segmentsRejected: 0,
      lastError: null,
    });
  });
});

describe("owned memory", () => {
  try {
    setFlagsFromString("--expose-gc");
  } catch {
    // The flag is process-wide; a sibling suite may already have exposed gc.
  }
  const gc = runInNewContext("gc") as () => void;
  const heapAfterGc = (): number => {
    gc();
    gc();
    return process.memoryUsage().heapUsed;
  };

  it("an ASR line sliced from a multi-megabyte string does not keep that string alive", () => {
    const parentChars = 8_000_000;
    const h = setup({ maxChunkDurationMs: 100 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    const id = expectSend(h.planner.tick()).requestId;
    // The parent is built inside the function so it can die when the function
    // returns. A block in the test itself stays alive until the test returns,
    // which would pin the parent regardless of how the segment is copied.
    const ingest = (): string => {
      const parent = "q".repeat(parentChars);
      const text = parent.slice(0, 40);
      const ingested = expectIngested(h.planner.offer(id, [{ text, startMs: 0, endMs: 100 }]));
      return ingested.segments[0]?.text ?? "";
    };
    const before = heapAfterGc();
    const kept = ingest();
    const grown = heapAfterGc() - before;
    // 8e6 UTF-16 units is 16 MB if the slice still views the parent.
    expect(grown).toBeLessThan(4 * 1024 * 1024);
    expect(kept).toBe("q".repeat(40));
  });

  it("a slab over the byte cap is not retained, and a buffered chunk is released on purge", () => {
    const before = heapAfterGc();
    {
      const h = setup();
      const samples = new Int16Array(2_000_000);
      samples.fill(1_000);
      h.at(200_000);
      expect(h.planner.offerSamples({ samples, capturedAt: T0 })).toEqual({
        action: "dropped",
        reason: "chunk_full",
      });
    }
    expect(heapAfterGc() - before).toBeLessThan(1_500_000);

    const held = setup({ maxChunkBytes: 8_000_000, maxChunkDurationMs: 200_000 });
    const afterDrop = heapAfterGc();
    {
      const samples = new Int16Array(1_000_000);
      samples.fill(2_000);
      held.at(62_500);
      expect(held.planner.offerSamples({ samples, capturedAt: T0 }).action).toBe("buffered");
      held.planner.purge();
    }
    expect(heapAfterGc() - afterDrop).toBeLessThan(1_000_000);
  });
});

describe("chunk memory", () => {
  it("one-sample slabs up to the cap hold about the cap, not V8 overhead per slab", () => {
    try {
      setFlagsFromString("--expose-gc");
    } catch {
      // Already exposed.
    }
    const gc = runInNewContext("gc") as () => void;
    const held = (): number => {
      gc();
      gc();
      const m = process.memoryUsage();
      return m.heapUsed + m.arrayBuffers;
    };
    // A plain clock: vi.fn would keep every one of the 163 840 calls in its history.
    let t = T0;
    const planner = new TabAudioTranscript({ clock: () => t, maxChunkDurationMs: 600_000 });
    t = T0 + 100_000;
    const before = held();
    const capSamples = TAB_AUDIO_TRANSCRIPT.defaultMaxChunkBytes / 2;
    let buffered = 0;
    for (let i = 0; i < capSamples; i++) {
      const r = planner.offerSamples({ samples: new Int16Array([4_000]), capturedAt: T0 + i / 16 });
      if (r.action === "buffered") buffered += 1;
    }
    expect(buffered).toBe(capSamples);
    // A list of 163 840 one-sample Int16Arrays costs ~34 MiB; one buffer is 320 KiB.
    expect(held() - before).toBeLessThan(2 * 1024 * 1024);
    const sent = expectSend(planner.tick());
    expect(sent.chunk.samples.length).toBe(capSamples);
  });
});

describe("clock and options", () => {
  it("rejects a non-finite clock and illegal tuning", () => {
    const h = setup();
    h.raw(Number.NaN);
    expect(() => h.planner.tick()).toThrow(TypeError);
    h.raw(Number.POSITIVE_INFINITY);
    expect(() => h.planner.expired()).toThrow(TypeError);
    const clock = () => 0;
    expect(() => new TabAudioTranscript({ clock: undefined as unknown as () => number })).toThrow(TypeError);
    expect(() => new TabAudioTranscript({ clock, startedAt: Number.NaN })).toThrow(TypeError);
    expect(() => new TabAudioTranscript({ clock, maxChunkDurationMs: 0 })).toThrow(RangeError);
    expect(() => new TabAudioTranscript({ clock, maxChunkBytes: -1 })).toThrow(RangeError);
    expect(() => new TabAudioTranscript({ clock, requestTimeoutMs: 0 })).toThrow(RangeError);
    expect(() => new TabAudioTranscript({ clock, silenceRmsThreshold: -1 })).toThrow(RangeError);
    expect(() => new TabAudioTranscript({ clock, asrEndToleranceMs: -1 })).toThrow(RangeError);
    expect(() => new TabAudioTranscript({ clock, asrEndToleranceMs: Number.NaN })).toThrow(RangeError);
  });

  it("never reads Date.now", () => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(0);
    const h = setup({ maxChunkDurationMs: 100 });
    h.at(100);
    h.planner.offerSamples(voice(100, T0));
    const id = expectSend(h.planner.tick()).requestId;
    h.planner.offer(id, [{ text: "hi", startMs: 0, endMs: 100 }]);
    h.planner.stop();
    expect(spy).not.toHaveBeenCalled();
  });

  it("returns an independent stats snapshot", () => {
    const h = setup();
    expectSkip(h.planner.tick(), "empty");
    const snapshot = h.planner.stats();
    snapshot.chunksSent = 9;
    snapshot.skips.empty = 0;
    snapshot.skips.silence = 4;
    expect(h.planner.stats()).toMatchObject({
      chunksSent: 0,
      chunksFailed: 0,
      chunksAbandoned: 0,
      segmentsAccepted: 0,
      segmentsRejected: 0,
      lastError: null,
    });
    expect(h.planner.stats().skips.empty).toBe(1);
    expect(h.planner.stats().skips.silence).toBe(0);
  });
});

describe("a full session stays bounded", () => {
  it("emits one voiced chunk per second until the cap and then stops for good", () => {
    const h = setup({ maxChunkDurationMs: 1_000 });
    let sent = 0;
    for (let second = 1; second < 1_800; second++) {
      h.at(second * 1_000);
      const openedAt = T0 + (second - 1) * 1_000;
      expect(h.planner.offerSamples(voice(1_000, openedAt)).action).toBe("buffered");
      const decision = h.planner.tick();
      const chunk = expectSend(decision);
      const ingested = expectIngested(
        h.planner.offer(chunk.requestId, [{ text: "tick", startMs: 0, endMs: 1_000 }]),
      );
      expect(ingested.segments[0]).toMatchObject({
        startMs: openedAt,
        endMs: openedAt + 1_000,
        channel: "media",
      });
      sent += 1;
    }
    expect(sent).toBe(1_799);
    h.at(CAP);
    expectSkip(h.planner.tick(), "session_expired");
    expect(h.planner.stats().chunksSent).toBe(1_799);
    expect(h.planner.stats().chunksAbandoned).toBe(0);
  });
});
