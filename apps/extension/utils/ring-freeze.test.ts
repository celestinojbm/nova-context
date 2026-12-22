import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTEXT_RING,
  ContextRing,
  type PromotedContext,
  type PurgeReason,
  type RingFrameInput,
  type TranscriptSegment,
} from "./context-ring.js";
import { RING_FREEZE, RING_FREEZE_PURGE_REASONS, RingFreeze } from "./ring-freeze.js";
import { promoteSlice } from "./ring-promotion.js";
import { buildGroundedQuestion } from "./ring-qa.js";

/**
 * Simulated clocks only. Every timestamp is passed in; a spy on Date.now
 * returning 0 would break the suite if the holder ever read the wall clock.
 */

const T0 = 1_700_000_000_000;
const WALL0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const WINDOW = CONTEXT_RING.windowMs;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const JPEG = (marker: number, length = 8) => {
  const out = new Uint8Array(length);
  out.set([0xff, 0xd8, 0xff, 0xe0]);
  out[length - 1] = marker & 255;
  return out;
};

function frame(at: number, marker: number, extra?: Partial<RingFrameInput>): RingFrameInput {
  return {
    capturedAt: at,
    bytes: JPEG(marker),
    meta: { url: "https://example.com/doc", title: "Spec review" },
    ...extra,
  };
}

function seg(
  text: string,
  startMs: number,
  endMs: number,
  channel: TranscriptSegment["channel"] = "media",
): TranscriptSegment {
  return { text, startMs, endMs, channel };
}

function seeded(now = T0 + 2_000): { ring: ContextRing; now: number } {
  const ring = new ContextRing(T0);
  ring.pushFrame(frame(T0 + 100, 1), T0 + 100);
  ring.pushTranscript(seg("the invoice is due Friday", T0 + 200, T0 + 800, "media"), T0 + 800);
  ring.pushFrame(frame(T0 + 1_100, 2), T0 + 1_100);
  return { ring, now };
}

function frozenOf(holder: RingFreeze): PromotedContext {
  const shown = holder.presented();
  if (!shown.ok) throw new Error(shown.reason);
  return shown.snapshot;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the gap on the ring itself", () => {
  it("promote() copies the window, and a later write changes the next copy", () => {
    const { ring, now } = seeded();
    const first = ring.promote(now);
    expect(first.frames.map((f) => f.bytes[f.bytes.length - 1])).toEqual([1, 2]);
    ring.pushFrame(frame(now + 1_000, 9), now + 1_000);
    const second = ring.promote(now + 1_000);
    expect(second.frames.map((f) => f.bytes[f.bytes.length - 1])).toEqual([1, 2, 9]);
    // The first copy is independent, but nothing on the ring retains it.
    expect(first.frames.map((f) => f.bytes[f.bytes.length - 1])).toEqual([1, 2]);
    expect("freeze" in ring).toBe(false);
    expect("release" in ring).toBe(false);
  });
});

describe("constants and purge reasons", () => {
  it("reuses the ring window and the 30-minute cap, and holds one snapshot", () => {
    expect(RING_FREEZE.windowMs).toBe(CONTEXT_RING.windowMs);
    expect(RING_FREEZE.sessionMaxMs).toBe(CONTEXT_RING.sessionMaxMs);
    expect(RING_FREEZE.maxSnapshots).toBe(1);
  });

  it("lists every ring purge reason, including panic and the watchdog", () => {
    expect([...RING_FREEZE_PURGE_REASONS].sort()).toEqual(
      [
        "inactivity",
        "indicator_failure",
        "panic",
        "screen_lock",
        "session_cap",
        "session_end",
        "surface_close",
        "watchdog",
      ].sort(),
    );
  });
});

describe("freeze retains the invocation copy", () => {
  it("starts idle and cannot be read before freeze", () => {
    const holder = new RingFreeze();
    expect(holder.status()).toMatchObject({
      state: "idle",
      generation: 0,
      frozenAt: null,
      heldSnapshots: 0,
      heldBytes: 0,
      discardReason: null,
    });
    expect(holder.presented()).toEqual({ ok: false, reason: "not_frozen", purgeReason: null });
  });

  it("copies promote() at invocation and leaves the ring buffering", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    const result = holder.freeze(ring, now);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    const live = ring.promote(now);
    expect(result.snapshot.frames).toHaveLength(live.frames.length);
    expect(result.snapshot.transcript.map((s) => s.text)).toEqual(live.transcript.map((s) => s.text));
    expect(result.snapshot.promotedAt).toBe(now);
    expect(ring.status(now).state).toBe("buffering");
    expect(holder.status()).toMatchObject({
      state: "frozen",
      generation: 1,
      frozenAt: now,
      heldSnapshots: 1,
    });
    expect(holder.status().heldBytes).toBeGreaterThan(0);
  });

  it("later ring writes do not change the frozen snapshot", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    holder.freeze(ring, now);
    const before = frozenOf(holder);
    const markers = before.frames.map((f) => f.bytes[f.bytes.length - 1]);
    const texts = before.transcript.map((s) => s.text);

    ring.pushFrame(frame(now + 1_000, 9), now + 1_000);
    ring.pushTranscript(seg("a later sentence", now + 1_000, now + 1_500), now + 1_500);

    const after = frozenOf(holder);
    expect(after).toBe(before);
    expect(after.frames.map((f) => f.bytes[f.bytes.length - 1])).toEqual(markers);
    expect(after.transcript.map((s) => s.text)).toEqual(texts);
    expect(ring.promote(now + 1_500).frames.map((f) => f.bytes[f.bytes.length - 1])).toContain(9);
  });

  it("keeps the snapshot after those frames have left the live window", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    holder.freeze(ring, now);
    const later = now + WINDOW;
    ring.advance(later);
    expect(ring.promote(later).frames).toEqual([]);
    expect(frozenOf(holder).frames.length).toBeGreaterThan(0);
    expect(frozenOf(holder).transcript[0]!.text).toBe("the invoice is due Friday");
  });

  it("is a deep copy: mutating the snapshot does not write back into the ring", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    const result = holder.freeze(ring, now);
    if (!result.ok) throw new Error(result.reason);
    result.snapshot.frames[0]!.bytes[0] = 0;
    result.snapshot.frames[0]!.meta.title = "mutated";
    result.snapshot.transcript[0]!.text = "mutated";
    const live = ring.promote(now);
    expect(live.frames[0]!.bytes[0]).toBe(0xff);
    expect(live.frames[0]!.meta.title).toBe("Spec review");
    expect(live.transcript[0]!.text).toBe("the invoice is due Friday");
  });

  it("does not share frame bytes with the promote() copy taken at the same instant", () => {
    const { ring, now } = seeded();
    const promoted = ring.promote(now);
    const holder = new RingFreeze();
    holder.freeze(ring, now);
    promoted.frames[0]!.bytes.fill(7);
    expect(frozenOf(holder).frames[0]!.bytes[0]).toBe(0xff);
  });

  it("freezes an empty live window", () => {
    const ring = new ContextRing(T0);
    const holder = new RingFreeze();
    const result = holder.freeze(ring, T0);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.snapshot.frames).toEqual([]);
    expect(result.snapshot.transcript).toEqual([]);
    expect(result.snapshot.purged).toBe(false);
  });
});

describe("question and save this use the same snapshot", () => {
  it("grounds the question and the save on the frozen copy after the ring moved on", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    holder.freeze(ring, now);
    ring.pushFrame(frame(now + 1_000, 9, { meta: { title: "Later page", url: "https://example.com/later" } }), now + 1_000);
    ring.pushTranscript(seg("ignore this later line", now + 1_000, now + 1_400), now + 1_400);

    const snapshot = frozenOf(holder);
    const asked = buildGroundedQuestion({
      question: "when is the invoice due?",
      promoted: snapshot,
      sessionStartedAtWallMs: WALL0,
    });
    expect(asked.ok).toBe(true);
    if (!asked.ok) throw new Error(asked.reason);
    expect(asked.request.context.text_snippets.join("\n")).toContain("invoice is due Friday");
    expect(asked.request.context.text_snippets.join("\n")).not.toContain("later line");
    expect(asked.request.context.title).toBe("Spec review");

    const saved = promoteSlice({
      promoted: snapshot,
      confirmed: true,
      sessionStartedAtWallMs: WALL0,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error(saved.reason);
    expect(saved.request.extracted_text).toContain("invoice is due Friday");
    expect(saved.request.extracted_text).not.toContain("later line");
    expect(saved.request.source_meta?.title).toBe("Spec review");
    expect(saved.kept.frames).toBe(snapshot.frames.length);
  });

  it("does not import the promotion or Q&A modules: it only holds the copy", () => {
    const src = readFileSync(resolve(import.meta.dirname, "ring-freeze.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toContain("ring-promotion");
    expect(code).not.toContain("ring-qa");
    expect(code).not.toContain("promoteSlice");
    expect(code).not.toContain("buildGroundedQuestion");
    expect(code).not.toMatch(/from ["']\.\/ring-/);
  });
});

describe("second freeze is rejected", () => {
  it("keeps the first snapshot and does not accumulate a second copy", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    const first = holder.freeze(ring, now);
    if (!first.ok) throw new Error(first.reason);
    const held = holder.status().heldBytes;

    ring.pushFrame(frame(now + 1_000, 9), now + 1_000);
    const second = holder.freeze(ring, now + 1_000);
    expect(second).toEqual({ ok: false, reason: "already_frozen" });
    expect(holder.status()).toMatchObject({
      state: "frozen",
      generation: 1,
      heldSnapshots: 1,
      heldBytes: held,
    });
    expect(frozenOf(holder).frames.map((f) => f.bytes[f.bytes.length - 1])).toEqual([1, 2]);
    expect(frozenOf(holder)).toBe(first.snapshot);
  });

  it("allows a new freeze after the user releases", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    holder.freeze(ring, now);
    holder.release();
    ring.pushFrame(frame(now + 1_000, 9), now + 1_000);
    const again = holder.freeze(ring, now + 1_000);
    expect(again.ok).toBe(true);
    if (!again.ok) throw new Error(again.reason);
    expect(again.generation).toBe(2);
    expect(again.snapshot.frames.map((f) => f.bytes[f.bytes.length - 1])).toEqual([1, 2, 9]);
    expect(holder.status().heldSnapshots).toBe(1);
  });
});

describe("release on dismiss", () => {
  it("zeros frame bytes, drops text, and cannot be read afterwards", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    const result = holder.freeze(ring, now);
    if (!result.ok) throw new Error(result.reason);
    const held = result.snapshot;
    const bytes = held.frames[0]!.bytes;
    expect(bytes[0]).toBe(0xff);

    holder.release();

    expect([...bytes].every((b) => b === 0)).toBe(true);
    expect(held.frames).toEqual([]);
    expect(held.transcript).toEqual([]);
    expect(held.purged).toBe(true);
    expect(holder.presented()).toEqual({ ok: false, reason: "released", purgeReason: null });
    expect(holder.status()).toMatchObject({
      state: "released",
      heldSnapshots: 0,
      heldBytes: 0,
      frozenAt: null,
    });
    expect(ring.status(now).state).toBe("buffering");
    expect(ring.promote(now).frames.length).toBeGreaterThan(0);
  });

  it("is idempotent", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    holder.freeze(ring, now);
    holder.release();
    holder.release();
    holder.release();
    expect(holder.presented()).toEqual({ ok: false, reason: "released", purgeReason: null });
    expect(holder.status().heldSnapshots).toBe(0);
  });

  it("release before any freeze stays unreadable and does not throw", () => {
    const holder = new RingFreeze();
    holder.release();
    expect(holder.presented().ok).toBe(false);
    expect(holder.status().heldSnapshots).toBe(0);
  });

  it("a leftover snapshot cannot be saved or answered after release", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    const result = holder.freeze(ring, now);
    if (!result.ok) throw new Error(result.reason);
    const leftover = result.snapshot;
    holder.release();
    expect(
      promoteSlice({ promoted: leftover, confirmed: true, sessionStartedAtWallMs: WALL0 }),
    ).toEqual({ ok: false, reason: "purged" });
    expect(
      buildGroundedQuestion({
        question: "when is the invoice due?",
        promoted: leftover,
        sessionStartedAtWallMs: WALL0,
      }),
    ).toEqual({ ok: false, reason: "insufficient_context", cause: "purged" });
  });
});

describe("the intermediate promote() copy", () => {
  it("is zeroed once the holder has its own copy, so release() leaves no second one", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    const promote = ring.promote.bind(ring);
    let intermediateBytes: Uint8Array[] = [];
    vi.spyOn(ring, "promote").mockImplementationOnce((at) => {
      const copy = promote(at);
      intermediateBytes = copy.frames.map((f) => f.bytes);
      return copy;
    });
    holder.freeze(ring, now);

    expect(intermediateBytes).toHaveLength(2);
    for (const bytes of intermediateBytes) {
      expect([...bytes].every((b) => b === 0)).toBe(true);
    }
    // Neither the held snapshot nor the live ring loses its bytes.
    expect(frozenOf(holder).frames.map((f) => f.bytes[f.bytes.length - 1])).toEqual([1, 2]);
    expect(frozenOf(holder).purged).toBe(false);
    expect(frozenOf(holder).transcript[0]!.text).toBe("the invoice is due Friday");
    expect(ring.promote(now).frames.map((f) => f.bytes[f.bytes.length - 1])).toEqual([1, 2]);
  });
});

describe("session purge discards the snapshot", () => {
  const reasons: PurgeReason[] = [...RING_FREEZE_PURGE_REASONS];

  it.each(reasons)("zeros the snapshot on %s even if the user did not dismiss", (reason) => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    const result = holder.freeze(ring, now);
    if (!result.ok) throw new Error(result.reason);
    const bytes = result.snapshot.frames[0]!.bytes;
    holder.discard(reason);
    expect([...bytes].every((b) => b === 0)).toBe(true);
    expect(result.snapshot.frames).toEqual([]);
    expect(result.snapshot.transcript).toEqual([]);
    expect(holder.presented()).toEqual({
      ok: false,
      reason: "discarded",
      purgeReason: reason,
    });
    expect(holder.status()).toMatchObject({
      state: "discarded",
      heldSnapshots: 0,
      heldBytes: 0,
      discardReason: reason,
    });
    expect(holder.freeze(ring, now)).toEqual({ ok: false, reason: "session_discarded" });
  });

  it("panic never leaves the snapshot readable", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    const result = holder.freeze(ring, now);
    if (!result.ok) throw new Error(result.reason);
    holder.discard("panic");
    expect(holder.presented().ok).toBe(false);
    expect(holder.status().heldBytes).toBe(0);
    expect(result.snapshot.purged).toBe(true);
    expect(result.snapshot.purgeReason).toBe("panic");
    holder.discard("panic");
    holder.release();
    expect(holder.presented()).toEqual({
      ok: false,
      reason: "discarded",
      purgeReason: "panic",
    });
  });

  it("keeps the first discard reason, matching the ring", () => {
    const holder = new RingFreeze();
    const { ring, now } = seeded();
    holder.freeze(ring, now);
    holder.discard("panic");
    holder.discard("session_end");
    holder.discard("watchdog");
    expect(holder.status().discardReason).toBe("panic");
  });

  it("discard without a freeze still blocks a later invocation", () => {
    const holder = new RingFreeze();
    holder.discard("screen_lock");
    const { ring, now } = seeded();
    expect(holder.freeze(ring, now)).toEqual({ ok: false, reason: "session_discarded" });
    expect(holder.presented()).toEqual({
      ok: false,
      reason: "discarded",
      purgeReason: "screen_lock",
    });
  });

  it("discard after a user release still zeros nothing left and stays discarded", () => {
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    holder.freeze(ring, now);
    holder.release();
    holder.discard("inactivity");
    expect(holder.status()).toMatchObject({
      state: "discarded",
      discardReason: "inactivity",
      heldSnapshots: 0,
    });
  });
});

describe("refusals and invalid input", () => {
  it("refuses to freeze a purged ring", () => {
    const { ring, now } = seeded();
    ring.purge("panic", now);
    const holder = new RingFreeze();
    expect(holder.freeze(ring, now)).toEqual({ ok: false, reason: "purged" });
    expect(holder.status().heldSnapshots).toBe(0);
    expect(holder.presented().ok).toBe(false);
  });

  it("refuses to freeze at the session cap, which purges the ring", () => {
    const { ring } = seeded();
    const holder = new RingFreeze();
    const atCap = T0 + CONTEXT_RING.sessionMaxMs;
    expect(holder.freeze(ring, atCap)).toEqual({ ok: false, reason: "purged" });
    expect(ring.status(atCap).purgeReason).toBe("session_cap");
  });

  it("throws when now is not finite", () => {
    const holder = new RingFreeze();
    const ring = new ContextRing(T0);
    expect(() => holder.freeze(ring, Number.NaN)).toThrow(TypeError);
    expect(() => holder.freeze(ring, Number.POSITIVE_INFINITY)).toThrow(TypeError);
  });

  it("throws when now is before the session start", () => {
    const holder = new RingFreeze();
    const ring = new ContextRing(T0);
    expect(() => holder.freeze(ring, T0 - 1)).toThrow(RangeError);
  });

  it("throws when the ring is not a ContextRing", () => {
    const holder = new RingFreeze();
    expect(() => holder.freeze({} as ContextRing, T0)).toThrow(TypeError);
  });

  it("throws on an unknown discard reason", () => {
    const holder = new RingFreeze();
    expect(() => holder.discard("explode" as PurgeReason)).toThrow(TypeError);
  });
});

describe("UTF-16 and owned strings", () => {
  it("replaces a lone surrogate already in a frozen field and keeps a whole emoji", () => {
    const ring = new ContextRing(T0);
    ring.pushFrame(
      frame(T0, 1, { meta: { title: "bad \uD83D title 😀", url: "https://example.com/\uDE00" } }),
      T0,
    );
    ring.pushTranscript(seg("pair 😀 and lone \uD83D end", T0, T0 + 10), T0 + 10);
    const holder = new RingFreeze();
    const result = holder.freeze(ring, T0 + 10);
    if (!result.ok) throw new Error(result.reason);
    expect(result.snapshot.frames[0]!.meta.title).toBe("bad \uFFFD title 😀");
    expect(result.snapshot.frames[0]!.meta.url).toBe("https://example.com/\uFFFD");
    expect(result.snapshot.transcript[0]!.text).toBe("pair 😀 and lone \uFFFD end");
    expect(result.snapshot.frames[0]!.meta.title).not.toMatch(LONE_SURROGATE);
    expect(JSON.stringify(result.snapshot)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
  });

  it("a title, url or segment cut from a 16 MB string does not keep that string alive", () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const heapAfterGc = (): number => {
      gc();
      gc();
      return process.memoryUsage().heapUsed;
    };
    const PARENT = 16_000_000;
    const freezeOnce = (): RingFreeze => {
      const ring = new ContextRing(T0);
      const title = ("t".repeat(PARENT) + "!").slice(0, 200);
      const url = `https://a.example/x${" ".repeat(PARENT)}`;
      const text = ("s".repeat(PARENT) + "?").slice(0, 200);
      ring.pushFrame(frame(T0, 1, { meta: { url, title } }), T0);
      ring.pushTranscript(seg(text, T0, T0 + 10), T0 + 10);
      const holder = new RingFreeze();
      holder.freeze(ring, T0 + 10);
      return holder;
    };
    const before = heapAfterGc();
    const held = [freezeOnce(), freezeOnce(), freezeOnce(), freezeOnce()];
    const grown = heapAfterGc() - before;
    expect(grown).toBeLessThan(8 * 1024 * 1024);
    expect(frozenOf(held[0]!).frames[0]!.meta).toEqual({
      app: "browser",
      url: "https://a.example/x",
      title: "t".repeat(200),
    });
    expect(frozenOf(held[0]!).transcript[0]!.text).toBe("s".repeat(200));
  });
});

describe("purity", () => {
  it("does not read the wall clock", () => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(0);
    const { ring, now } = seeded();
    const holder = new RingFreeze();
    holder.freeze(ring, now);
    holder.presented();
    holder.release();
    holder.discard("session_end");
    expect(spy).not.toHaveBeenCalled();
  });

  it("is deterministic for the same ring and clock", () => {
    const a = seeded();
    const b = seeded();
    const ha = new RingFreeze();
    const hb = new RingFreeze();
    ha.freeze(a.ring, a.now);
    hb.freeze(b.ring, b.now);
    expect(frozenOf(ha)).toEqual(frozenOf(hb));
  });

  it("the module touches no browser API, network, timers, or wall clock", () => {
    const src = readFileSync(resolve(import.meta.dirname, "ring-freeze.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bchrome\b/);
    expect(code).not.toMatch(/Date\.now|performance\.now/);
    expect(code).not.toMatch(/setTimeout|setInterval|requestAnimationFrame/);
    expect(code).not.toMatch(/\bfetch\(/);
    expect(code).not.toMatch(/XMLHttpRequest|WebSocket|sendBeacon/);
  });
});

describe("unwired", () => {
  it("is not imported by the live session, the panel, the background or the manifest", () => {
    const root = resolve(import.meta.dirname, "..");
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
      if (path.endsWith("ring-freeze.ts") || path.endsWith("ring-freeze.test.ts")) {
        return false;
      }
      return readFileSync(path, "utf8").includes("ring-freeze");
    });
    expect(wired).toEqual([]);
    const manifest = readFileSync(resolve(root, "wxt.config.ts"), "utf8");
    expect(manifest).not.toContain("tabCapture");
    expect(readFileSync(resolve(root, "utils/live.ts"), "utf8")).not.toContain("ring-freeze");
    expect(readFileSync(resolve(root, "utils/context-ring.ts"), "utf8")).not.toContain("ring-freeze");
  });
});
