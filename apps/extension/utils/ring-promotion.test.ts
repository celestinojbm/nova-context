import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createContextMomentRequestSchema, liveSessionMetaSchema } from "@nova/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_RING, ContextRing, type PromotedContext } from "./context-ring.js";
import { PROMOTION_LIMITS, promoteSlice, sniffImageMime } from "./ring-promotion.js";

/**
 * Simulated clocks only. The ring runs on a session clock (S0); the wall
 * clock the API stores is passed separately (WALL0).
 */

const S0 = 10_000;
const WALL0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const PROJECT = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";

const JPEG = (marker: number, length = 8) => {
  const out = new Uint8Array(length);
  out.set([0xff, 0xd8, 0xff, 0xe0]);
  out[length - 1] = marker & 255;
  return out;
};
const PNG = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const WEBP = () =>
  new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 9]);

function decode(dataUrl: string): Uint8Array {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** 10 s of a session: frames each second, transcript on both channels. */
function tenSeconds(): { ring: ContextRing; promoted: PromotedContext } {
  // Writes go in clock order: the ring zeroizes newer buckets if `now`
  // steps back (context-ring.ts, "Clock").
  const ring = new ContextRing(S0);
  for (let i = 0; i < 10; i++) {
    const at = S0 + i * 1000 + 100;
    ring.pushFrame(
      {
        capturedAt: at,
        bytes: JPEG(i),
        meta: { url: "https://example.com/doc", title: "Spec review" },
      },
      at,
    );
    if (i === 2) {
      ring.pushTranscript({ text: "this is the bug", startMs: S0 + 1_500, endMs: S0 + 2_500, channel: "user" }, S0 + 2_500);
    }
    if (i === 7) {
      ring.pushTranscript({ text: "narrator says hi", startMs: S0 + 7_000, endMs: S0 + 7_900, channel: "media" }, S0 + 7_900);
    }
  }
  return { ring, promoted: ring.promote(S0 + 10_000) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("confirmation and purge", () => {
  it("refuses without an explicit confirmation", () => {
    const { promoted } = tenSeconds();
    const base = { promoted, sessionStartedAtWallMs: WALL0 };
    expect(promoteSlice({ ...base, confirmed: false })).toEqual({ ok: false, reason: "not_confirmed" });
    // A truthy value from untyped callers is not a confirmation.
    expect(promoteSlice({ ...base, confirmed: "yes" as unknown as boolean })).toEqual({
      ok: false,
      reason: "not_confirmed",
    });
  });

  it("refuses a purged ring, whatever the reason", () => {
    const { ring } = tenSeconds();
    ring.purge("panic", S0 + 10_000);
    const promoted = ring.promote(S0 + 10_000);
    expect(promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0 })).toEqual({
      ok: false,
      reason: "purged",
    });
  });

  it("refuses a ring past the 30-minute cap", () => {
    const ring = new ContextRing(S0);
    ring.pushFrame({ capturedAt: S0 + 100, bytes: JPEG(1) }, S0 + 100);
    const promoted = ring.promote(S0 + CONTEXT_RING.sessionMaxMs);
    expect(promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0 })).toMatchObject({
      ok: false,
      reason: "purged",
    });
  });

  it("throws on a non-finite wall clock instead of inventing dates", () => {
    const { promoted } = tenSeconds();
    expect(() => promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: Number.NaN })).toThrow(
      TypeError,
    );
  });
});

describe("whole window (no slice)", () => {
  it("builds a request the API schema accepts", () => {
    const { promoted } = tenSeconds();
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0, projectId: PROJECT });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const parsed = createContextMomentRequestSchema.parse(res.request);
    expect(parsed.source_mode).toBe("live_context");
    expect(parsed.project_id).toBe(PROJECT);
    expect(parsed.strict_image_redaction).toBe(true);
    // The stricter live-session schema (ISO datetimes with offset) too.
    expect(liveSessionMetaSchema.parse(res.request.payload?.live_session)).toBeTruthy();
    expect(res.kept).toEqual({ frames: 10, transcriptSegments: 2, screenshot: true });
  });

  it("maps the session clock to wall-clock ISO times", () => {
    const { promoted } = tenSeconds();
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    const live = res.request.payload!.live_session!;
    expect(live.started_at).toBe(new Date(WALL0).toISOString());
    expect(live.saved_at).toBe(new Date(WALL0 + 10_000).toISOString());
    expect(live.duration_ms).toBe(10_000);
    expect(live.frame_count).toBe(10);
  });

  it("carries the transcript channel-tagged in extracted_text, oldest first", () => {
    const { promoted } = tenSeconds();
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    expect(res.request.extracted_text).toBe("Spec review\n[user] this is the bug\n[media] narrator says hi");
  });

  it("takes page metadata from the frames and keeps the newest frame as screenshot", () => {
    const { promoted } = tenSeconds();
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    expect(res.request.source_meta).toEqual({
      title: "Spec review",
      url: "https://example.com/doc",
      app: "browser",
    });
    const shot = res.request.payload!.screenshot_data_url!;
    expect(shot.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(Array.from(decode(shot))).toEqual(Array.from(JPEG(9)));
  });

  it("uses the note as intent, or a neutral default", () => {
    const { promoted } = tenSeconds();
    const withNote = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0, note: "  fix this  " });
    const without = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0, note: "   " });
    expect(withNote.ok && withNote.request.intent_text).toBe("fix this");
    expect(without.ok && without.request.intent_text).toBe("Save this live moment");
  });
});

describe("slice", () => {
  it("keeps only frames and transcript inside the slice", () => {
    const { promoted } = tenSeconds();
    const res = promoteSlice({
      promoted,
      confirmed: true,
      sessionStartedAtWallMs: WALL0,
      slice: { fromMs: S0 + 2_000, toMs: S0 + 4_999 },
    });
    if (!res.ok) throw new Error(res.reason);
    expect(res.kept).toEqual({ frames: 3, transcriptSegments: 1, screenshot: true });
    expect(res.request.extracted_text).toBe("Spec review\n[user] this is the bug");
    expect(Array.from(decode(res.request.payload!.screenshot_data_url!))).toEqual(Array.from(JPEG(4)));
    expect(res.request.payload!.live_session!.frame_count).toBe(3);
  });

  it("anchors transcript on endMs: an utterance that started before the slice stays whole", () => {
    const { promoted } = tenSeconds();
    const res = promoteSlice({
      promoted,
      confirmed: true,
      sessionStartedAtWallMs: WALL0,
      slice: { fromMs: S0 + 2_000, toMs: S0 + 2_600 },
    });
    if (!res.ok) throw new Error(res.reason);
    expect(res.request.extracted_text).toContain("[user] this is the bug");
    // Ends after the slice: not kept.
    expect(res.request.extracted_text).not.toContain("narrator");
  });

  it("refuses an empty slice", () => {
    const { promoted } = tenSeconds();
    const res = promoteSlice({
      promoted,
      confirmed: true,
      sessionStartedAtWallMs: WALL0,
      slice: { fromMs: S0 + 3_200, toMs: S0 + 3_900 },
    });
    expect(res).toEqual({ ok: false, reason: "empty_slice" });
  });

  it("refuses an inverted or non-finite slice", () => {
    const { promoted } = tenSeconds();
    const base = { promoted, confirmed: true, sessionStartedAtWallMs: WALL0 };
    expect(promoteSlice({ ...base, slice: { fromMs: S0 + 5_000, toMs: S0 + 4_000 } })).toEqual({
      ok: false,
      reason: "invalid_slice",
    });
    expect(promoteSlice({ ...base, slice: { fromMs: Number.NaN, toMs: S0 + 4_000 } })).toEqual({
      ok: false,
      reason: "invalid_slice",
    });
  });

  it("refuses a slice that reaches outside the promoted window", () => {
    const { ring } = tenSeconds();
    const now = S0 + 65_000;
    const promoted = ring.promote(now);
    const base = { promoted, confirmed: true, sessionStartedAtWallMs: WALL0 };
    // Exactly 60 s old is already outside.
    expect(promoteSlice({ ...base, slice: { fromMs: now - 60_000, toMs: now } })).toEqual({
      ok: false,
      reason: "slice_outside_window",
    });
    expect(promoteSlice({ ...base, slice: { fromMs: now - 1_000, toMs: now + 1 } })).toEqual({
      ok: false,
      reason: "slice_outside_window",
    });
  });

  it("never revives what the ring already dropped", () => {
    const { ring } = tenSeconds();
    // 65 s in, the live buckets are 6..65: the ring already dropped the
    // frames of seconds 0..5 (bucket granularity, context-ring.ts "Window").
    const promoted = ring.promote(S0 + 65_000);
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    expect(promoted.frames).toHaveLength(4);
    expect(res.kept.frames).toBe(4);
    expect(res.request.extracted_text).toBe("Spec review\n[media] narrator says hi");
  });
});

describe("frame choice and image type", () => {
  it("prefers the newest keyframe over a newer plain frame", () => {
    const ring = new ContextRing(S0);
    ring.pushFrame({ capturedAt: S0 + 1_000, bytes: JPEG(1), isKeyframe: true }, S0 + 1_000);
    ring.pushFrame({ capturedAt: S0 + 2_000, bytes: JPEG(2), isKeyframe: true }, S0 + 2_000);
    ring.pushFrame({ capturedAt: S0 + 3_000, bytes: JPEG(3) }, S0 + 3_000);
    const res = promoteSlice({ promoted: ring.promote(S0 + 4_000), confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    expect(Array.from(decode(res.request.payload!.screenshot_data_url!))).toEqual(Array.from(JPEG(2)));
  });

  it("falls back to a storable frame when the keyframe is not an image", () => {
    const ring = new ContextRing(S0);
    ring.pushFrame({ capturedAt: S0 + 1_000, bytes: JPEG(1) }, S0 + 1_000);
    ring.pushFrame({ capturedAt: S0 + 2_000, bytes: new Uint8Array([7, 7, 7]), isKeyframe: true }, S0 + 2_000);
    const res = promoteSlice({ promoted: ring.promote(S0 + 3_000), confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    expect(Array.from(decode(res.request.payload!.screenshot_data_url!))).toEqual(Array.from(JPEG(1)));
    expect(res.kept).toEqual({ frames: 2, transcriptSegments: 0, screenshot: true });
  });

  it("refuses a slice whose only frames are not images and carry no page metadata", () => {
    const ring = new ContextRing(S0);
    ring.pushFrame({ capturedAt: S0 + 500, bytes: new Uint8Array([7, 7, 7]) }, S0 + 500);
    const res = promoteSlice({ promoted: ring.promote(S0 + 1_000), confirmed: true, sessionStartedAtWallMs: WALL0 });
    expect(res).toEqual({ ok: false, reason: "empty_slice" });
  });

  it("sniffs JPEG, PNG and WebP; anything else is not an image", () => {
    expect(sniffImageMime(JPEG(0))).toBe("image/jpeg");
    expect(sniffImageMime(PNG())).toBe("image/png");
    expect(sniffImageMime(WEBP())).toBe("image/webp");
    expect(sniffImageMime(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8]))).toBeNull();
  });

  it("saves PNG frames with their own type", () => {
    const ring = new ContextRing(S0);
    ring.pushFrame({ capturedAt: S0 + 500, bytes: PNG() }, S0 + 500);
    const res = promoteSlice({ promoted: ring.promote(S0 + 1_000), confirmed: true, sessionStartedAtWallMs: WALL0 });
    expect(res.ok && res.request.payload!.screenshot_data_url!.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("leaves out a frame of unknown type instead of mislabelling it", () => {
    const ring = new ContextRing(S0);
    ring.pushFrame({ capturedAt: S0 + 500, bytes: new Uint8Array([7, 7, 7]) }, S0 + 500);
    ring.pushTranscript({ text: "still useful", startMs: S0, endMs: S0 + 600, channel: "user" }, S0 + 600);
    const res = promoteSlice({ promoted: ring.promote(S0 + 1_000), confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    expect(res.request.payload!.screenshot_data_url).toBeUndefined();
    expect(res.kept).toEqual({ frames: 1, transcriptSegments: 1, screenshot: false });
    expect(createContextMomentRequestSchema.safeParse(res.request).success).toBe(true);
  });

  it("keeps a maximum-size ring frame within the API's data URL cap", () => {
    const ring = new ContextRing(S0);
    ring.pushFrame({ capturedAt: S0 + 500, bytes: JPEG(5, CONTEXT_RING.maxFrameBytes) }, S0 + 500);
    const res = promoteSlice({ promoted: ring.promote(S0 + 1_000), confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    const shot = res.request.payload!.screenshot_data_url!;
    expect(shot.length).toBeLessThanOrEqual(PROMOTION_LIMITS.screenshotDataUrlChars);
    expect(decode(shot).length).toBe(CONTEXT_RING.maxFrameBytes);
  });
});

describe("limits and metadata hygiene", () => {
  it("a ring app name at its limit is saved; one char more falls back to 'browser' instead of failing the save", () => {
    for (const [length, expected] of [
      [CONTEXT_RING.maxAppChars, "a".repeat(CONTEXT_RING.maxAppChars)],
      [CONTEXT_RING.maxAppChars + 1, "browser"],
    ] as const) {
      const ring = new ContextRing(S0);
      ring.pushFrame(
        {
          capturedAt: S0 + 500,
          bytes: JPEG(1),
          meta: { app: "a".repeat(length), url: "https://example.com/doc", title: "T" },
        },
        S0 + 500,
      );
      const res = promoteSlice({ promoted: ring.promote(S0 + 1_000), confirmed: true, sessionStartedAtWallMs: WALL0 });
      if (!res.ok) throw new Error(res.reason);
      expect(res.request.source_meta?.app).toBe(expected);
      expect(createContextMomentRequestSchema.safeParse(res.request).success).toBe(true);
    }
  });

  function manual(overrides: Partial<PromotedContext>): PromotedContext {
    return {
      sessionStartedAt: S0,
      promotedAt: S0 + 10_000,
      windowMs: CONTEXT_RING.windowMs,
      durationMs: 10_000,
      frames: [],
      transcript: [],
      purged: false,
      purgeReason: null,
      ...overrides,
    };
  }

  it("refuses text over the API cap instead of truncating it", () => {
    const transcript = Array.from({ length: 101 }, (_, i) => ({
      text: "x".repeat(2_000),
      startMs: S0 + i,
      endMs: S0 + 1_000 + i,
      channel: "media" as const,
    }));
    const res = promoteSlice({ promoted: manual({ transcript }), confirmed: true, sessionStartedAtWallMs: WALL0 });
    expect(res).toEqual({ ok: false, reason: "text_too_large" });
  });

  it("refuses a note longer than the intent cap", () => {
    const { promoted } = tenSeconds();
    const res = promoteSlice({
      promoted,
      confirmed: true,
      sessionStartedAtWallMs: WALL0,
      note: "n".repeat(PROMOTION_LIMITS.intentTextChars + 1),
    });
    expect(res).toEqual({ ok: false, reason: "text_too_large" });
  });

  it("drops an unparseable URL, truncates an overlong title, falls back to a default", () => {
    const frame = (title?: string, url?: string) => ({
      seq: 1,
      capturedAt: S0 + 5_000,
      bytes: JPEG(1),
      isKeyframe: false,
      meta: { app: "browser", ...(title ? { title } : {}), ...(url ? { url } : {}) },
    });
    const long = promoteSlice({
      promoted: manual({ frames: [frame("t".repeat(5_000), "not a url")] }),
      confirmed: true,
      sessionStartedAtWallMs: WALL0,
    });
    if (!long.ok) throw new Error(long.reason);
    expect(long.request.source_meta?.url).toBeUndefined();
    expect(long.request.source_meta?.title).toHaveLength(PROMOTION_LIMITS.titleChars);

    const bare = promoteSlice({ promoted: manual({ frames: [frame()] }), confirmed: true, sessionStartedAtWallMs: WALL0 });
    expect(bare.ok && bare.request.source_meta?.title).toBe("Live session moment");
  });

  it("keeps only the last 10 Q&A exchanges", () => {
    const { promoted } = tenSeconds();
    const qa = Array.from({ length: 14 }, (_, i) => ({
      question: `q${i}`,
      answer: `a${i}`,
      at: new Date(WALL0 + i).toISOString(),
    }));
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0, qa });
    if (!res.ok) throw new Error(res.reason);
    const kept = res.request.payload!.live_session!.qa;
    expect(kept).toHaveLength(10);
    expect(kept[0]!.question).toBe("q4");
  });

  it("bounds an overlong app name instead of losing the whole save", () => {
    // The ring does not bound meta.app; the API caps source_meta.app at 256.
    const promoted = manual({
      frames: [
        {
          seq: 1,
          capturedAt: S0 + 5_000,
          bytes: JPEG(1),
          isKeyframe: false,
          meta: { app: "a".repeat(300), title: "Spec review" },
        },
      ],
    });
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    expect(res.request.source_meta?.app).toHaveLength(PROMOTION_LIMITS.appChars);
    expect(createContextMomentRequestSchema.safeParse(res.request).success).toBe(true);
  });

  it("never cuts an emoji in half when bounding title and app (jsonb rejects lone surrogates)", () => {
    // Postgres jsonb refuses the "\ud83d" escape JSON.stringify writes for a
    // lone surrogate, so a split emoji passes the schema and fails on insert.
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const promoted = manual({
      frames: [
        {
          seq: 1,
          capturedAt: S0 + 5_000,
          bytes: JPEG(1),
          isKeyframe: false,
          meta: {
            app: "a".repeat(PROMOTION_LIMITS.appChars - 1) + "😀",
            title: "t".repeat(PROMOTION_LIMITS.titleChars - 1) + "😀",
            url: "https://example.com/doc",
          },
        },
      ],
    });
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    const meta = res.request.source_meta!;
    expect(meta.app).toBe("a".repeat(PROMOTION_LIMITS.appChars - 1));
    expect(meta.title).toBe("t".repeat(PROMOTION_LIMITS.titleChars - 1));
    expect(JSON.stringify(meta)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);

    // A whole emoji that fits is kept; a lone surrogate already in the page
    // title or URL is replaced, not passed through.
    const kept = promoteSlice({
      promoted: manual({
        frames: [
          {
            seq: 1,
            capturedAt: S0 + 5_000,
            bytes: JPEG(1),
            isKeyframe: false,
            meta: { app: "app 😀", title: "bad \uD83D title", url: "https://example.com/\uDE00" },
          },
        ],
      }),
      confirmed: true,
      sessionStartedAtWallMs: WALL0,
    });
    if (!kept.ok) throw new Error(kept.reason);
    expect(kept.request.source_meta?.app).toBe("app 😀");
    expect(kept.request.source_meta?.title).toBe("bad � title");
    for (const v of Object.values(kept.request.source_meta!)) {
      if (typeof v === "string") expect(v).not.toMatch(lone);
    }
    expect(createContextMomentRequestSchema.safeParse(kept.request).success).toBe(true);
  });

  it("does not lose the save to an overlong page title: extracted_text carries the bounded title", () => {
    const { promoted: base } = tenSeconds();
    const huge = "t".repeat(PROMOTION_LIMITS.extractedTextChars + 1);
    const promoted = {
      ...base,
      frames: base.frames.map((f) => ({ ...f, meta: { ...f.meta, title: huge } })),
    };
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0 });
    if (!res.ok) throw new Error(res.reason);
    expect(res.request.extracted_text).toBe(
      `${"t".repeat(PROMOTION_LIMITS.titleChars)}\n[user] this is the bug\n[media] narrator says hi`,
    );
    expect(createContextMomentRequestSchema.safeParse(res.request).success).toBe(true);
  });

  it("refuses Q&A the live-session schema would reject instead of storing it", () => {
    const { promoted } = tenSeconds();
    const bad = [
      { question: "q", answer: "a".repeat(8_001), at: new Date(WALL0).toISOString() },
      { question: "q".repeat(2_001), answer: "a", at: new Date(WALL0).toISOString() },
      { question: "q", answer: "a", at: "yesterday" },
    ];
    for (const exchange of bad) {
      const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0, qa: [exchange] });
      expect(res).toEqual({ ok: false, reason: "schema_rejected" });
    }
    const good = promoteSlice({
      promoted,
      confirmed: true,
      sessionStartedAtWallMs: WALL0,
      qa: [{ question: "q", answer: "a", at: new Date(WALL0).toISOString() }],
    });
    if (!good.ok) throw new Error(good.reason);
    expect(liveSessionMetaSchema.safeParse(good.request.payload?.live_session).success).toBe(true);
  });

  it("replaces lone surrogates in Q&A: payload is jsonb too, so they would fail the insert", () => {
    // Same failure as source_meta: payload.live_session.qa lands in the
    // payload jsonb column, and Postgres refuses the "\ud83d" escape.
    const { promoted } = tenSeconds();
    const at = new Date(WALL0).toISOString();
    const res = promoteSlice({
      promoted,
      confirmed: true,
      sessionStartedAtWallMs: WALL0,
      qa: [
        { question: "why \uD83D?", answer: "because \uDE00 and 😀", at },
        { question: "fine 😀", answer: "ok", at },
      ],
    });
    if (!res.ok) throw new Error(res.reason);
    const qa = res.request.payload!.live_session!.qa;
    expect(qa).toEqual([
      { question: "why �?", answer: "because � and 😀", at },
      { question: "fine 😀", answer: "ok", at },
    ]);
    expect(JSON.stringify(res.request.payload)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    expect(liveSessionMetaSchema.safeParse(res.request.payload?.live_session).success).toBe(true);
  });

  it("replaces lone surrogates in the note: the server copies it into intent_parsed (jsonb)", () => {
    // The heuristic intent parser puts the note's first sentence in
    // intent_parsed.summary, another jsonb column of the same INSERT.
    const { promoted } = tenSeconds();
    const res = promoteSlice({
      promoted,
      confirmed: true,
      sessionStartedAtWallMs: WALL0,
      note: "remember \uD83D this 😀",
    });
    if (!res.ok) throw new Error(res.reason);
    expect(res.request.intent_text).toBe("remember \uFFFD this 😀");
  });

  it("refuses what the API schema would reject (bad project id)", () => {
    const { promoted } = tenSeconds();
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0, projectId: "nope" });
    expect(res).toEqual({ ok: false, reason: "schema_rejected" });
  });
});

describe("purity", () => {
  it("does not mutate the promoted copy and ignores the wall clock", () => {
    vi.spyOn(Date, "now").mockReturnValue(0);
    const { promoted } = tenSeconds();
    const before = structuredClone(promoted);
    const res = promoteSlice({ promoted, confirmed: true, sessionStartedAtWallMs: WALL0 });
    expect(res.ok).toBe(true);
    expect(promoted).toEqual(before);
    if (res.ok) expect(res.request.payload!.live_session!.saved_at).toBe(new Date(WALL0 + 10_000).toISOString());
  });

  it("is deterministic", () => {
    const a = promoteSlice({ promoted: tenSeconds().promoted, confirmed: true, sessionStartedAtWallMs: WALL0 });
    const b = promoteSlice({ promoted: tenSeconds().promoted, confirmed: true, sessionStartedAtWallMs: WALL0 });
    expect(a).toEqual(b);
  });
});

describe("wiring", () => {
  const root = resolve(import.meta.dirname, "..");

  it("is reached only through live-invocation.ts, not by the session, panel or manifest", () => {
    const files = [
      "utils/live.ts",
      "entrypoints/background.ts",
      "entrypoints/sidepanel/App.tsx",
      "entrypoints/sidepanel/LivePanel.tsx",
      "entrypoints/sidepanel/main.tsx",
      "wxt.config.ts",
    ];
    for (const rel of files) {
      expect(readFileSync(resolve(root, rel), "utf8"), rel).not.toContain("ring-promotion");
    }
  });

  it("sends nothing: no network, no chrome.*, no wall clock", () => {
    const src = readFileSync(resolve(root, "utils/ring-promotion.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const forbidden of ["fetch(", "authFetch", "chrome.", "XMLHttpRequest", "sendBeacon", "Date.now", "performance.now"]) {
      expect(code, forbidden).not.toContain(forbidden);
    }
  });
});
