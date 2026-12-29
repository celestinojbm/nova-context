import {
  MIN_ANALYSIS_HEIGHT,
  MIN_ANALYSIS_WIDTH,
} from "@nova/context-engine/visual-redaction";
import { createContextMomentRequestSchema } from "@nova/schema";
import { describe, expect, it } from "vitest";
import {
  CAPTURE_MAX_WIDTH,
  CAPTURE_QUALITY,
  LIVE_FRAME_MAX_WIDTH,
  LIVE_FRAME_QUALITY,
  MIN_CAPTURE_HEIGHT,
  MIN_CAPTURE_WIDTH,
  type CaptureDraft,
  toCreateMomentRequest,
} from "./capture.js";

/**
 * M19A (Hermes D-10). The extension bundle cannot import the Node-only jimp
 * module, so the server's analysis-resolution floor is DUPLICATED in
 * capture.ts. A duplicated constant that silently drifts is worse than no
 * constant: the client would keep uploading captures the server refuses to
 * certify, and every screenshot would be dropped with no obvious cause.
 * These tests are the pin.
 */
describe("M19A capture constants track the server floor", () => {
  it("mirrors MIN_ANALYSIS_WIDTH / MIN_ANALYSIS_HEIGHT exactly", () => {
    expect(MIN_CAPTURE_WIDTH).toBe(MIN_ANALYSIS_WIDTH);
    expect(MIN_CAPTURE_HEIGHT).toBe(MIN_ANALYSIS_HEIGHT);
  });

  it("uploads captures wide enough to clear the floor", () => {
    // downscaleDataUrl only ever shrinks (scale = min(1, maxWidth/width)), so
    // the upload width is the cap — it must sit at or above the floor.
    expect(CAPTURE_MAX_WIDTH).toBeGreaterThanOrEqual(MIN_ANALYSIS_WIDTH);
    expect(LIVE_FRAME_MAX_WIDTH).toBeGreaterThanOrEqual(MIN_ANALYSIS_WIDTH);
  });

  it("keeps re-encode quality high enough for OCR to read body text", () => {
    // Below roughly 0.5 JPEG quality, glyph edges smear enough to cost real
    // recall — the point of raising the resolution is lost if we then crush
    // the bytes. Live frames trade a little quality for the buffer budget.
    expect(CAPTURE_QUALITY).toBeGreaterThanOrEqual(0.7);
    expect(LIVE_FRAME_QUALITY).toBeGreaterThanOrEqual(0.5);
  });
});

/**
 * ASR-quality instrumentation (PR #56): the report is telemetry, so it must
 * never be the reason a capture fails. The request schema is strict, so an
 * out-of-range report has to be dropped client-side, not sent.
 */
describe("toCreateMomentRequest intent_input", () => {
  const draft: CaptureDraft = {
    page: {
      title: "Page",
      url: "https://example.com/",
      main_text: "body",
      selected_text: null,
      meta_description: "",
      headings: [],
      viewport: { w: 1280, h: 800 },
    },
    screenshotDataUrl: null,
  };

  it("attaches a valid report", () => {
    const report = { voice_clips: 1, asr_chars: 5, edit_distance: 0 };
    const req = toCreateMomentRequest(draft, "hello", null, report);
    expect(req.intent_input).toEqual(report);
    expect(createContextMomentRequestSchema.safeParse(req).success).toBe(true);
  });

  it("omits the field when there is no report", () => {
    expect(toCreateMomentRequest(draft, "hello", null)).not.toHaveProperty("intent_input");
  });

  it("drops an out-of-range report instead of sending a request the server rejects", () => {
    const report = { voice_clips: 101, asr_chars: 5, edit_distance: 0 };
    const req = toCreateMomentRequest(draft, "hello", null, report);
    expect(req).not.toHaveProperty("intent_input");
    expect(createContextMomentRequestSchema.safeParse(req).success).toBe(true);
  });
});
