import { describe, expect, it } from "vitest";
import {
  ASR_QUALITY_MIN_SAMPLE,
  HEAVY_CORRECTION_RATIO,
  evaluateAsrQuality,
  type AsrQualityInputs,
} from "./asr-quality.js";

const empty: AsrQualityInputs = {
  window_days: 14,
  transcription_calls: 0,
  transcription_failed: 0,
  empty_transcripts: 0,
  users_tried_voice: 0,
  window_captures_with_intent: 0,
  instrumented_captures: 0,
  instrumented_with_intent: 0,
  typed_captures: 0,
  voice_captures: 0,
  voice_users: 0,
  ratio_sample: 0,
  untouched_voice_captures: 0,
  heavily_corrected_captures: 0,
  discarded_voice_captures: 0,
  correction_ratio_p50: null,
  correction_ratio_p75: null,
};

describe("evaluateAsrQuality", () => {
  it("no data: every ratio is null and the block says so", () => {
    const r = evaluateAsrQuality(empty);
    expect(r.insufficient_data).toBe(true);
    expect(r.transcription.failure_rate).toBeNull();
    expect(r.transcription.empty_rate).toBeNull();
    expect(r.captures.voice_share).toBeNull();
    expect(r.corrections.untouched_share).toBeNull();
    expect(r.corrections.heavy_share).toBeNull();
    expect(r.corrections.heavy_threshold).toBe(HEAVY_CORRECTION_RATIO);
  });

  it("failure rate counts failures against all attempts, empty rate against successes", () => {
    const r = evaluateAsrQuality({
      ...empty,
      transcription_calls: 8,
      transcription_failed: 2,
      empty_transcripts: 2,
    });
    expect(r.transcription.failure_rate).toBe(0.2);
    expect(r.transcription.empty_rate).toBe(0.25);
  });

  it("shares, percentiles and the coverage gap", () => {
    const r = evaluateAsrQuality({
      ...empty,
      window_captures_with_intent: 12,
      instrumented_captures: 10,
      instrumented_with_intent: 9,
      typed_captures: 4,
      voice_captures: 6,
      voice_users: 2,
      ratio_sample: 6,
      untouched_voice_captures: 3,
      heavily_corrected_captures: 2,
      discarded_voice_captures: 1,
      correction_ratio_p50: 0.04166666,
      correction_ratio_p75: 0.6,
    });
    expect(r.insufficient_data).toBe(false);
    expect(r.captures.voice_share).toBe(0.6);
    expect(r.captures.uninstrumented_with_intent).toBe(3);
    expect(r.corrections.untouched_share).toBe(0.5);
    expect(r.corrections.heavy_share).toBe(0.333);
    expect(r.corrections.correction_ratio_p50).toBe(0.042);
    expect(r.corrections.correction_ratio_p75).toBe(0.6);
    expect(r.corrections.discarded).toBe(1);
  });

  it("sample boundary: insufficient below the minimum, readable at it", () => {
    const below = evaluateAsrQuality({ ...empty, ratio_sample: ASR_QUALITY_MIN_SAMPLE - 1 });
    const at = evaluateAsrQuality({ ...empty, ratio_sample: ASR_QUALITY_MIN_SAMPLE });
    expect(below.insufficient_data).toBe(true);
    expect(at.insufficient_data).toBe(false);
  });

  it("has no verdict: the roadmap sets no ASR target", () => {
    const r = evaluateAsrQuality(empty) as unknown as Record<string, unknown>;
    expect(r).not.toHaveProperty("verdict");
    expect(r).not.toHaveProperty("status");
  });
});
