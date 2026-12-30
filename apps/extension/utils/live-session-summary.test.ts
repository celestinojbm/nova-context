import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { LIVE_LIMITS } from "@nova/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_RING } from "./context-ring.js";
import { LIVE_SESSION } from "./live-session.js";
import {
  LIVE_SESSION_END_REASONS,
  LIVE_SESSION_SUMMARY,
  buildLiveSessionSummary,
  reconstructBufferFromSummary,
  saveLiveSessionSummary,
  type LiveSessionEndReason,
  type LiveSessionSummary,
  type LiveSessionSummaryInput,
} from "./live-session-summary.js";

/**
 * No clock. The summary is built from facts the caller already has; a spy
 * on Date.now returning 0 would break the suite if the module ever used it.
 */

const CAP = LIVE_SESSION_SUMMARY.sessionMaxMs;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function counters(
  extra: Partial<LiveSessionSummaryInput["counters"]> = {},
): LiveSessionSummaryInput["counters"] {
  return {
    frames: 12,
    transcriptSegments: 4,
    questionsAnswered: 2,
    promotions: 1,
    ...extra,
  };
}

function input(extra: Partial<LiveSessionSummaryInput> = {}): LiveSessionSummaryInput {
  return {
    durationMs: 90_000,
    endReason: "manual",
    counters: counters(),
    page: { app: "browser", url: "https://example.com/doc", title: "Spec review" },
    bufferPurged: true,
    ...extra,
  };
}

function summaryOf(extra: Partial<LiveSessionSummaryInput> = {}): LiveSessionSummary {
  const result = buildLiveSessionSummary(input(extra));
  if (!result.ok) throw new Error(result.reason);
  return result.summary;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("constants", () => {
  it("matches the 30-minute cap of the schema, the ring, and the session machine", () => {
    expect(LIVE_SESSION_SUMMARY.sessionMaxMs).toBe(30 * 60 * 1000);
    expect(LIVE_SESSION_SUMMARY.sessionMaxMs).toBe(LIVE_LIMITS.sessionMaxMs);
    expect(LIVE_SESSION_SUMMARY.sessionMaxMs).toBe(CONTEXT_RING.sessionMaxMs);
    expect(LIVE_SESSION_SUMMARY.sessionMaxMs).toBe(LIVE_SESSION.maxMs);
  });

  it("bounds frames to one per second of the cap, and segments to the ring's per-slot cap", () => {
    expect(LIVE_SESSION_SUMMARY.maxFrames).toBe(1_800);
    expect(LIVE_SESSION_SUMMARY.maxTranscriptSegments).toBe(CONTEXT_RING.maxSegmentsPerSlot * 1_800);
    expect(LIVE_SESSION_SUMMARY.maxAppChars).toBe(CONTEXT_RING.maxAppChars);
    expect(LIVE_SESSION_SUMMARY.maxUrlChars).toBe(CONTEXT_RING.maxMetaFieldChars);
  });

  it("lists every live-session stop reason, including the cap", () => {
    expect([...LIVE_SESSION_END_REASONS].sort()).toEqual(
      [
        "inactivity",
        "indicator_failure",
        "limit",
        "manual",
        "panic",
        "screen_lock",
        "surface_close",
      ].sort(),
    );
  });
});

describe("build", () => {
  it("keeps duration, reason, counters, and bounded page metadata", () => {
    const summary = summaryOf();
    expect(summary).toEqual({
      durationMs: 90_000,
      endReason: "manual",
      counters: { frames: 12, transcriptSegments: 4, questionsAnswered: 2, promotions: 1 },
      page: { app: "browser", url: "https://example.com/doc", title: "Spec review" },
      bufferPurged: true,
      reconstructable: false,
      saveOffered: true,
    });
  });

  it("accepts every end reason", () => {
    for (const endReason of LIVE_SESSION_END_REASONS) {
      const summary = summaryOf({ endReason });
      expect(summary.endReason).toBe(endReason);
      expect(summary.saveOffered).toBe(endReason !== "panic");
    }
  });

  it("clamps duration to the 30-minute cap and keeps a duration already under it", () => {
    expect(summaryOf({ durationMs: CAP }).durationMs).toBe(CAP);
    expect(summaryOf({ durationMs: CAP + 1 }).durationMs).toBe(CAP);
    expect(summaryOf({ durationMs: CAP + 60_000 }).durationMs).toBe(CAP);
    expect(summaryOf({ durationMs: 0 }).durationMs).toBe(0);
    expect(summaryOf({ durationMs: 12.5 }).durationMs).toBe(12.5);
  });

  it("throws on a non-finite or negative duration", () => {
    for (const durationMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => buildLiveSessionSummary(input({ durationMs })), String(durationMs)).toThrow(TypeError);
    }
    expect(() => buildLiveSessionSummary(input({ durationMs: -1 }))).toThrow(RangeError);
  });

  it("throws on an unknown end reason", () => {
    expect(() =>
      buildLiveSessionSummary(input({ endReason: "watchdog" as LiveSessionEndReason })),
    ).toThrow(TypeError);
    expect(() => buildLiveSessionSummary(input({ endReason: "" as LiveSessionEndReason }))).toThrow(
      TypeError,
    );
  });

  it("clamps counters that exceed their bounds and keeps zeros", () => {
    const summary = summaryOf({
      counters: {
        frames: LIVE_SESSION_SUMMARY.maxFrames + 50,
        transcriptSegments: LIVE_SESSION_SUMMARY.maxTranscriptSegments + 1,
        questionsAnswered: LIVE_SESSION_SUMMARY.maxQuestionsAnswered + 9,
        promotions: LIVE_SESSION_SUMMARY.maxPromotions + 3,
      },
    });
    expect(summary.counters).toEqual({
      frames: LIVE_SESSION_SUMMARY.maxFrames,
      transcriptSegments: LIVE_SESSION_SUMMARY.maxTranscriptSegments,
      questionsAnswered: LIVE_SESSION_SUMMARY.maxQuestionsAnswered,
      promotions: LIVE_SESSION_SUMMARY.maxPromotions,
    });
    expect(
      summaryOf({
        counters: { frames: 0, transcriptSegments: 0, questionsAnswered: 0, promotions: 0 },
      }).counters,
    ).toEqual({ frames: 0, transcriptSegments: 0, questionsAnswered: 0, promotions: 0 });
  });

  it("throws on missing, non-finite, negative, or fractional counters", () => {
    expect(() => buildLiveSessionSummary(input({ counters: null as never }))).toThrow(TypeError);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(
        () => buildLiveSessionSummary(input({ counters: counters({ frames: bad }) })),
        String(bad),
      ).toThrow(bad < 0 || bad === 1.5 ? RangeError : TypeError);
    }
  });

  it("refuses to build a summary while the buffer is not purged", () => {
    expect(buildLiveSessionSummary(input({ bufferPurged: false }))).toEqual({
      ok: false,
      reason: "buffer_not_purged",
    });
    expect(buildLiveSessionSummary({ ...input(), bufferPurged: "yes" as unknown as boolean })).toEqual({
      ok: false,
      reason: "buffer_not_purged",
    });
  });

  it("throws when the input is not an object", () => {
    expect(() => buildLiveSessionSummary(null as never)).toThrow(TypeError);
    expect(() => buildLiveSessionSummary(undefined as never)).toThrow(TypeError);
  });

  it("keeps counters that sit exactly on their bounds", () => {
    expect(
      summaryOf({
        counters: {
          frames: LIVE_SESSION_SUMMARY.maxFrames,
          transcriptSegments: LIVE_SESSION_SUMMARY.maxTranscriptSegments,
          questionsAnswered: LIVE_SESSION_SUMMARY.maxQuestionsAnswered,
          promotions: LIVE_SESSION_SUMMARY.maxPromotions,
        },
      }).counters,
    ).toEqual({
      frames: LIVE_SESSION_SUMMARY.maxFrames,
      transcriptSegments: LIVE_SESSION_SUMMARY.maxTranscriptSegments,
      questionsAnswered: LIVE_SESSION_SUMMARY.maxQuestionsAnswered,
      promotions: LIVE_SESSION_SUMMARY.maxPromotions,
    });
  });

  it("trims page fields and drops a field that is only whitespace", () => {
    expect(
      summaryOf({
        page: { app: "  chrome  ", url: "  https://example.com/doc  ", title: "   " },
      }).page,
    ).toEqual({ app: "chrome", url: "https://example.com/doc" });
  });

  it("omits page metadata when the caller has none, and defaults a missing app", () => {
    expect(summaryOf({ page: null }).page).toBeNull();
    expect(summaryOf({ page: undefined }).page).toBeNull();
    expect(summaryOf({ page: { title: "Only a title" } }).page).toEqual({
      app: "browser",
      title: "Only a title",
    });
  });

  it("drops blank or non-string metadata and cuts overlong fields without splitting them", () => {
    expect(
      summaryOf({
        page: {
          app: "  ",
          url: "https://example.com/" + "a".repeat(LIVE_SESSION_SUMMARY.maxUrlChars),
          title: "t".repeat(LIVE_SESSION_SUMMARY.maxTitleChars + 8),
        },
      }).page,
    ).toEqual({
      app: "browser",
      url: ("https://example.com/" + "a".repeat(LIVE_SESSION_SUMMARY.maxUrlChars)).slice(
        0,
        LIVE_SESSION_SUMMARY.maxUrlChars,
      ),
      title: "t".repeat(LIVE_SESSION_SUMMARY.maxTitleChars),
    });
    expect(summaryOf({ page: { app: 12 as unknown as string, title: "Kept" } }).page).toEqual({
      app: "browser",
      title: "Kept",
    });
  });
});

describe("page fields after a cut", () => {
  it("never end in whitespace when the cut lands after a space", () => {
    const max = LIVE_SESSION_SUMMARY.maxTitleChars;
    const summary = summaryOf({ page: { title: `${"a".repeat(max - 1)} b` } });
    expect(summary.page?.title).toBe("a".repeat(max - 1));
  });
});

describe("privacy", () => {
  it("does not retain frames, image bytes, transcript text, or answers even if the caller attaches them", () => {
    const sneaky = {
      ...input(),
      frames: [{ bytes: new Uint8Array([0xff, 0xd8, 0xff]), capturedAt: 1 }],
      transcript: [{ text: "the secret sentence", channel: "media" }],
      answers: [{ question: "what was that?", answer: "the secret answer" }],
      screenshot_data_url: "data:image/jpeg;base64,AAAA",
    };
    const result = buildLiveSessionSummary(sneaky);
    if (!result.ok) throw new Error(result.reason);
    const json = JSON.stringify(result.summary);
    expect(json).not.toContain("secret");
    expect(json).not.toContain("data:image");
    expect(json).not.toContain("what was that");
    expect(result.summary).not.toHaveProperty("frames");
    expect(result.summary).not.toHaveProperty("transcript");
    expect(result.summary).not.toHaveProperty("answers");
    expect(result.summary).not.toHaveProperty("screenshot_data_url");
    expect(Object.keys(result.summary).sort()).toEqual(
      ["bufferPurged", "counters", "durationMs", "endReason", "page", "reconstructable", "saveOffered"].sort(),
    );
  });

  it("after panic offers no save and keeps no page metadata", () => {
    const summary = summaryOf({
      endReason: "panic",
      page: { app: "chrome", url: "https://bank.example/login", title: "Account" },
    });
    expect(summary.saveOffered).toBe(false);
    expect(summary.page).toBeNull();
    expect(summary.durationMs).toBe(90_000);
    expect(summary.counters.frames).toBe(12);
    expect(JSON.stringify(summary)).not.toContain("bank.example");
    expect(JSON.stringify(summary)).not.toContain("Account");
  });

  it("cannot reconstruct a purged buffer", () => {
    const summary = summaryOf();
    expect(summary.reconstructable).toBe(false);
    expect(summary.bufferPurged).toBe(true);
    expect(reconstructBufferFromSummary(summary)).toEqual({ ok: false, reason: "purged" });
    const tampered = { ...summary, reconstructable: true as unknown as false, bufferPurged: true as const };
    expect(reconstructBufferFromSummary(tampered)).toEqual({ ok: false, reason: "purged" });
  });
});

describe("save", () => {
  it("produces a local aggregate record only when the user confirms", () => {
    const summary = summaryOf();
    expect(saveLiveSessionSummary(summary, { confirmed: false })).toEqual({
      ok: false,
      reason: "not_confirmed",
    });
    expect(saveLiveSessionSummary(summary, { confirmed: "yes" as unknown as boolean })).toEqual({
      ok: false,
      reason: "not_confirmed",
    });
    const saved = saveLiveSessionSummary(summary, { confirmed: true });
    expect(saved).toEqual({
      ok: true,
      record: {
        kind: "live_session_summary",
        durationMs: 90_000,
        endReason: "manual",
        counters: { frames: 12, transcriptSegments: 4, questionsAnswered: 2, promotions: 1 },
        page: { app: "browser", url: "https://example.com/doc", title: "Spec review" },
      },
    });
  });

  it("does not emit a Context Moment request or any buffer content", () => {
    const saved = saveLiveSessionSummary(summaryOf(), { confirmed: true });
    if (!saved.ok) throw new Error(saved.reason);
    const json = JSON.stringify(saved.record);
    expect(json).not.toContain("source_mode");
    expect(json).not.toContain("extracted_text");
    expect(json).not.toContain("screenshot");
    expect(json).not.toContain("qa");
    expect(saved.record).not.toHaveProperty("request");
    expect(saved.record.kind).toBe("live_session_summary");
  });

  it("refuses to save after panic, even if the caller claims confirmation", () => {
    const summary = summaryOf({ endReason: "panic" });
    expect(saveLiveSessionSummary(summary, { confirmed: true })).toEqual({ ok: false, reason: "panic" });
    expect(saveLiveSessionSummary(summary, { confirmed: false })).toEqual({ ok: false, reason: "panic" });
  });

  it("refuses when save is not offered", () => {
    const summary = { ...summaryOf(), saveOffered: false };
    expect(saveLiveSessionSummary(summary, { confirmed: true })).toEqual({
      ok: false,
      reason: "save_not_offered",
    });
  });

  it("returns a record that cannot mutate the summary", () => {
    const summary = summaryOf();
    const saved = saveLiveSessionSummary(summary, { confirmed: true });
    if (!saved.ok) throw new Error(saved.reason);
    saved.record.durationMs = 1;
    saved.record.counters.frames = 0;
    if (saved.record.page) saved.record.page.title = "mutated";
    expect(summary.durationMs).toBe(90_000);
    expect(summary.counters.frames).toBe(12);
    expect(summary.page?.title).toBe("Spec review");
  });

  it("throws when the summary is not an object", () => {
    expect(() => saveLiveSessionSummary(null as never, { confirmed: true })).toThrow(TypeError);
  });

  it("saves every non-panic reason once confirmed", () => {
    for (const endReason of LIVE_SESSION_END_REASONS) {
      if (endReason === "panic") continue;
      const saved = saveLiveSessionSummary(summaryOf({ endReason }), { confirmed: true });
      expect(saved.ok, endReason).toBe(true);
      if (saved.ok) expect(saved.record.endReason).toBe(endReason);
    }
  });
});

describe("save re-validates the summary it is given", () => {
  it("drops fields attached after build and re-bounds mutated values", () => {
    const summary = summaryOf();
    const tampered = summary as LiveSessionSummary & Record<string, unknown>;
    (tampered.counters as unknown as Record<string, unknown>).transcript = "the secret sentence";
    tampered.answers = [{ question: "what was that?", answer: "the secret answer" }];
    tampered.durationMs = 99 * 60 * 60 * 1000;
    tampered.counters.frames = 10_000_000;
    tampered.page = { app: "browser", title: "T".repeat(5_000_000), url: "  https://example.com/x  " };
    const saved = saveLiveSessionSummary(tampered, { confirmed: true });
    if (!saved.ok) throw new Error(saved.reason);
    const json = JSON.stringify(saved.record);
    expect(json).not.toContain("secret");
    expect(json).not.toContain("what was that");
    expect(Object.keys(saved.record).sort()).toEqual(
      ["counters", "durationMs", "endReason", "kind", "page"].sort(),
    );
    expect(Object.keys(saved.record.counters).sort()).toEqual(
      ["frames", "promotions", "questionsAnswered", "transcriptSegments"].sort(),
    );
    expect(saved.record.durationMs).toBe(CAP);
    expect(saved.record.counters.frames).toBe(LIVE_SESSION_SUMMARY.maxFrames);
    expect(saved.record.page?.title).toHaveLength(LIVE_SESSION_SUMMARY.maxTitleChars);
    expect(saved.record.page?.url).toBe("https://example.com/x");
  });

  it("saves the same record after a JSON round trip (a message boundary)", () => {
    const summary = summaryOf();
    const crossed = JSON.parse(JSON.stringify(summary)) as LiveSessionSummary;
    expect(saveLiveSessionSummary(crossed, { confirmed: true })).toEqual(
      saveLiveSessionSummary(summary, { confirmed: true }),
    );
  });

  it("throws on a forged end reason, duration, or counters, like build does", () => {
    const ok = summaryOf();
    const forge = (extra: Record<string, unknown>) =>
      saveLiveSessionSummary({ ...ok, ...extra } as LiveSessionSummary, { confirmed: true });
    expect(() => forge({ endReason: "whatever" })).toThrow(TypeError);
    expect(() => forge({ durationMs: Number.NaN })).toThrow(TypeError);
    expect(() => forge({ durationMs: -1 })).toThrow(RangeError);
    expect(() => forge({ counters: { ...ok.counters, frames: -1 } })).toThrow(RangeError);
    expect(() => forge({ counters: { ...ok.counters, promotions: "3" } })).toThrow(TypeError);
    expect(() => forge({ counters: null })).toThrow(TypeError);
  });

  it("an unconfirmed or panic save still refuses before validating", () => {
    const forged = { ...summaryOf(), endReason: "whatever" } as unknown as LiveSessionSummary;
    expect(saveLiveSessionSummary(forged, { confirmed: false })).toEqual({
      ok: false,
      reason: "not_confirmed",
    });
  });

  it("drops a page that is not an object", () => {
    const summary = { ...summaryOf(), page: "https://example.com" } as unknown as LiveSessionSummary;
    const saved = saveLiveSessionSummary(summary, { confirmed: true });
    if (!saved.ok) throw new Error(saved.reason);
    expect(saved.record.page).toBeNull();
  });
});

describe("UTF-16 and owned strings", () => {
  it("never cuts a surrogate pair when bounding app, url, or title", () => {
    const summary = summaryOf({
      page: {
        app: "a".repeat(LIVE_SESSION_SUMMARY.maxAppChars - 1) + "😀",
        url: "https://example.com/" + "u".repeat(LIVE_SESSION_SUMMARY.maxUrlChars - 20) + "😀",
        title: "t".repeat(LIVE_SESSION_SUMMARY.maxTitleChars - 1) + "😀",
      },
    });
    expect(summary.page?.app).toBe("a".repeat(LIVE_SESSION_SUMMARY.maxAppChars - 1));
    expect(summary.page?.title).toBe("t".repeat(LIVE_SESSION_SUMMARY.maxTitleChars - 1));
    expect(summary.page?.app).not.toMatch(LONE_SURROGATE);
    expect(summary.page?.title).not.toMatch(LONE_SURROGATE);
    expect(summary.page?.url).not.toMatch(LONE_SURROGATE);
    expect(JSON.stringify(summary.page)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
  });

  it("keeps a whole emoji that fits and replaces a lone surrogate already in the field", () => {
    const summary = summaryOf({
      page: { app: "app 😀", title: "bad \uD83D title", url: "https://example.com/\uDE00" },
    });
    expect(summary.page?.app).toBe("app 😀");
    expect(summary.page?.title).toBe("bad \uFFFD title");
    expect(summary.page?.url).toBe("https://example.com/\uFFFD");
    expect(summary.page?.title).not.toMatch(LONE_SURROGATE);
    expect(summary.page?.url).not.toMatch(LONE_SURROGATE);
  });

  it("a title, url or app cut from a 16 MB string does not keep that string alive", () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const heapAfterGc = (): number => {
      gc();
      gc();
      return process.memoryUsage().heapUsed;
    };
    const PARENT = 16_000_000;
    const build = (): LiveSessionSummary => {
      const title = ("t".repeat(PARENT) + "!").slice(0, 200);
      const url = `https://a.example/x${" ".repeat(PARENT)}`;
      const app = ("a".repeat(PARENT) + "?").slice(0, 40);
      return summaryOf({ page: { app, url, title } });
    };
    const before = heapAfterGc();
    const held = [build(), build(), build(), build()];
    const grown = heapAfterGc() - before;
    expect(grown).toBeLessThan(8 * 1024 * 1024);
    expect(held[0]?.page).toEqual({
      app: "a".repeat(40),
      url: "https://a.example/x",
      title: "t".repeat(200),
    });
  });
});

describe("purity", () => {
  it("does not read the wall clock", () => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(0);
    summaryOf();
    saveLiveSessionSummary(summaryOf(), { confirmed: true });
    reconstructBufferFromSummary(summaryOf());
    expect(spy).not.toHaveBeenCalled();
  });

  it("is deterministic for the same input", () => {
    expect(buildLiveSessionSummary(input())).toEqual(buildLiveSessionSummary(input()));
  });

  it("returns a summary that cannot mutate a later build", () => {
    const first = summaryOf();
    first.durationMs = 1;
    first.counters.frames = 0;
    if (first.page) first.page.title = "mutated";
    expect(summaryOf()).toMatchObject({
      durationMs: 90_000,
      counters: { frames: 12 },
      page: { title: "Spec review" },
    });
  });

  it("the module touches no browser API, network, timers, or wall clock", () => {
    const src = readFileSync(resolve(import.meta.dirname, "live-session-summary.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bchrome\b/);
    expect(code).not.toMatch(/Date\.now|performance\.now/);
    expect(code).not.toMatch(/setTimeout|setInterval|requestAnimationFrame/);
    expect(code).not.toMatch(/\bfetch\(/);
    expect(code).not.toMatch(/XMLHttpRequest|WebSocket|sendBeacon/);
  });
});

describe("wiring", () => {
  it("is imported only by the flag-gated wiring, and adds no permission", () => {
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
      if (path.endsWith("live-session-summary.ts") || path.endsWith("live-session-summary.test.ts")) {
        return false;
      }
      return readFileSync(path, "utf8").includes("live-session-summary");
    });
    const importers = wired
      .filter((path) => !path.endsWith(".test.ts"))
      .map((path) => path.slice(root.length + 1))
      .sort();
    expect(importers).toEqual([
      "entrypoints/sidepanel/App.tsx",
      "entrypoints/sidepanel/LivePanel.tsx",
      "entrypoints/sidepanel/SessionSummary.tsx",
      "utils/live.ts",
      "utils/session-summaries.ts",
    ]);
    const manifest = readFileSync(resolve(root, "wxt.config.ts"), "utf8");
    expect(manifest).not.toContain("tabCapture");
  });
});
