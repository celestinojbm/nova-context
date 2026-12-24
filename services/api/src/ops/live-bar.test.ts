import { describe, expect, it } from "vitest";
import {
  evaluateLiveBar,
  LIVE_BAR_MIN_SAMPLE,
  LIVE_BAR_TARGETS,
  type LiveBarInputs,
} from "./live-bar.js";

/** Inputs that clear both Thesis 2 bars (docs/MVP_SCOPE.md §1). */
const passing: LiveBarInputs = {
  window_days: 14,
  live_sessions_started: 20,
  live_moments_saved: 10,     // 10/20 = 0.5 > 0.4
  live_questions_total: 40,
  live_questions_grounded: 36, // 36/40 = 0.9 > 0.8
};

describe("evaluateLiveBar", () => {
  it("reports `met` and passes every metric for a cohort above the bar", () => {
    const bar = evaluateLiveBar(passing);
    expect(bar.verdict).toBe("met");
    expect(bar.metrics.live_save_rate).toMatchObject({ value: 0.5, status: "pass" });
    expect(bar.metrics.live_grounding_rate).toMatchObject({ value: 0.9, status: "pass" });
    expect(bar.grounding_note).toBe("model_self_assessment");
  });

  it("uses strict inequalities at the exact thresholds", () => {
    const bar = evaluateLiveBar({
      ...passing,
      live_moments_saved: 8,  // exactly 0.4 — not "> 0.4"
      live_questions_grounded: 32, // exactly 0.8 — not "> 0.8"
    });
    expect(bar.metrics.live_save_rate.status).toBe("fail");
    expect(bar.metrics.live_grounding_rate.status).toBe("fail");
    expect(bar.verdict).toBe("not_met");
  });

  it("reports `not_met` when save_rate is below the bar", () => {
    const bar = evaluateLiveBar({ ...passing, live_moments_saved: 2 }); // 2/20 = 0.1
    expect(bar.metrics.live_save_rate.status).toBe("fail");
    expect(bar.verdict).toBe("not_met");
  });

  it("reports `not_met` when grounding_rate is below the bar", () => {
    const bar = evaluateLiveBar({ ...passing, live_questions_grounded: 20 }); // 20/40 = 0.5
    expect(bar.metrics.live_grounding_rate.status).toBe("fail");
    expect(bar.verdict).toBe("not_met");
  });

  it("reports `insufficient_data` when session count is below the minimum sample", () => {
    const bar = evaluateLiveBar({
      ...passing,
      live_sessions_started: LIVE_BAR_MIN_SAMPLE - 1,
      live_moments_saved: 2,
    });
    expect(bar.metrics.live_save_rate.status).toBe("insufficient_data");
    // grounding may still have enough data
    expect(bar.metrics.live_grounding_rate.status).toBe("pass");
    // incomplete because one metric cannot be evaluated
    expect(bar.verdict).toBe("incomplete");
  });

  it("reports `insufficient_data` when question count is below the minimum sample", () => {
    const bar = evaluateLiveBar({
      ...passing,
      live_questions_total: LIVE_BAR_MIN_SAMPLE - 1,
      live_questions_grounded: 3,
    });
    expect(bar.metrics.live_grounding_rate.status).toBe("insufficient_data");
    expect(bar.verdict).toBe("incomplete");
  });

  it("reports `incomplete` when both metrics are insufficient_data", () => {
    const bar = evaluateLiveBar({
      window_days: 14,
      live_sessions_started: 0,
      live_moments_saved: 0,
      live_questions_total: 0,
      live_questions_grounded: 0,
    });
    expect(bar.metrics.live_save_rate.status).toBe("insufficient_data");
    expect(bar.metrics.live_grounding_rate.status).toBe("insufficient_data");
    expect(bar.verdict).toBe("incomplete");
    // values must be null when denominator is 0
    expect(bar.metrics.live_save_rate.value).toBeNull();
    expect(bar.metrics.live_grounding_rate.value).toBeNull();
  });

  it("exposes detail counts verbatim", () => {
    const bar = evaluateLiveBar(passing);
    expect(bar.detail).toMatchObject({
      live_sessions_started: 20,
      live_moments_saved: 10,
      live_questions_total: 40,
      live_questions_grounded: 36,
    });
  });

  it("surfaces the ROADMAP targets in each metric", () => {
    const bar = evaluateLiveBar(passing);
    expect(bar.metrics.live_save_rate.target).toContain(
      String(LIVE_BAR_TARGETS.live_save_rate * 100),
    );
    expect(bar.metrics.live_grounding_rate.target).toContain(
      String(LIVE_BAR_TARGETS.live_grounding_rate * 100),
    );
  });

  it("window_days is passed through to the output", () => {
    const bar = evaluateLiveBar({ ...passing, window_days: 7 });
    expect(bar.window_days).toBe(7);
  });
});
