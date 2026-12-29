import { describe, expect, it } from "vitest";
import {
  evaluateLiveBar,
  LIVE_BAR_MIN_SAMPLE,
  LIVE_BAR_TARGETS,
  type LiveBarInputs,
} from "./live-bar.js";

/** Inputs that clear the three Thesis 2 bars (docs/MVP_SCOPE.md §1). */
const passing: LiveBarInputs = {
  window_days: 14,
  measured_days: 14,
  live_sessions_started: 20,
  live_sessions_with_save: 10, // 10/20 = 0.5 > 0.4
  live_moments_saved: 31,      // several saves per session: must not affect the rate
  live_questions_total: 40,
  live_questions_grounded: 36, // proxy only: must not affect the verdict
  live_answers_rated: 20,      // most answers go unrated
  live_answers_rated_up: 18,   // 18/20 = 0.9 > 0.8
  live_answers_timed: 38,      // two answers predate the latency prop
  live_answer_latency_p50_seconds: 2.5, // < 4
};

describe("evaluateLiveBar", () => {
  it("reports `met` and passes every metric for a cohort above the bar", () => {
    const bar = evaluateLiveBar(passing);
    expect(bar.verdict).toBe("met");
    expect(bar.metrics.live_save_rate).toMatchObject({ value: 0.5, status: "pass" });
    expect(bar.metrics.live_user_groundedness).toEqual({
      value: 0.9,
      target: "> 80%",
      status: "pass",
      sample: 20,
    });
    expect(bar.proxy.live_grounding_rate).toEqual({ value: 0.9, sample: 40 });
    expect(bar.metrics.live_answer_latency_p50_seconds).toEqual({
      value: 2.5,
      target: "< 4s",
      status: "pass",
      sample: 38,
    });
    expect(bar.grounding_note).toBe("model_self_assessment");
    expect(bar.latency_note).toBe("server_side_lower_bound");
  });

  it("uses strict inequalities at the exact thresholds", () => {
    const bar = evaluateLiveBar({
      ...passing,
      live_sessions_with_save: 8, // exactly 0.4 — not "> 0.4"
      live_answers_rated_up: 16, // exactly 0.8 — not "> 0.8"
      live_answer_latency_p50_seconds: 4, // exactly 4 — not "< 4"
    });
    expect(bar.metrics.live_save_rate.status).toBe("fail");
    expect(bar.metrics.live_user_groundedness.status).toBe("fail");
    expect(bar.metrics.live_answer_latency_p50_seconds.status).toBe("fail");
    expect(bar.verdict).toBe("not_met");
  });

  it("reports `not_met` when only the latency misses the bar", () => {
    const bar = evaluateLiveBar({ ...passing, live_answer_latency_p50_seconds: 6.2 });
    expect(bar.metrics.live_answer_latency_p50_seconds).toMatchObject({
      value: 6.2,
      status: "fail",
    });
    expect(bar.verdict).toBe("not_met");
  });

  it("does not report `met` until enough answers carry a latency", () => {
    const bar = evaluateLiveBar({ ...passing, live_answers_timed: LIVE_BAR_MIN_SAMPLE - 1 });
    expect(bar.metrics.live_answer_latency_p50_seconds.status).toBe("insufficient_data");
    expect(bar.verdict).toBe("incomplete");
  });

  it("reports `not_met` when save_rate is below the bar", () => {
    const bar = evaluateLiveBar({ ...passing, live_sessions_with_save: 2 }); // 2/20 = 0.1
    expect(bar.metrics.live_save_rate.status).toBe("fail");
    expect(bar.verdict).toBe("not_met");
  });

  it("reports `not_met` when users rate the answers below the bar", () => {
    const bar = evaluateLiveBar({ ...passing, live_answers_rated_up: 10 }); // 10/20 = 0.5
    expect(bar.metrics.live_user_groundedness.status).toBe("fail");
    expect(bar.verdict).toBe("not_met");
  });

  it("keeps the model's self-assessment out of the verdict, in both directions", () => {
    const modelDoubts = evaluateLiveBar({ ...passing, live_questions_grounded: 0 });
    expect(modelDoubts.proxy.live_grounding_rate.value).toBe(0);
    expect(modelDoubts.verdict).toBe("met");

    const onlyModelVouches = evaluateLiveBar({
      ...passing,
      live_questions_grounded: 40,
      live_answers_rated: 0,
      live_answers_rated_up: 0,
    });
    expect(onlyModelVouches.metrics.live_user_groundedness).toMatchObject({
      value: null,
      status: "insufficient_data",
    });
    expect(onlyModelVouches.verdict).toBe("incomplete");
  });

  it("reports `insufficient_data` when session count is below the minimum sample", () => {
    const bar = evaluateLiveBar({
      ...passing,
      live_sessions_started: LIVE_BAR_MIN_SAMPLE - 1,
      live_sessions_with_save: 2,
    });
    expect(bar.metrics.live_save_rate.status).toBe("insufficient_data");
    // grounding may still have enough data
    expect(bar.metrics.live_user_groundedness.status).toBe("pass");
    // incomplete because one metric cannot be evaluated
    expect(bar.verdict).toBe("incomplete");
  });

  it("reports `insufficient_data` when too few answers are rated, below the minimum sample", () => {
    const bar = evaluateLiveBar({
      ...passing,
      live_answers_rated: LIVE_BAR_MIN_SAMPLE - 1,
      live_answers_rated_up: LIVE_BAR_MIN_SAMPLE - 1,
    });
    expect(bar.metrics.live_user_groundedness.status).toBe("insufficient_data");
    expect(bar.verdict).toBe("incomplete");
  });

  it("reports `incomplete` when every metric is insufficient_data", () => {
    const bar = evaluateLiveBar({
      window_days: 14,
      measured_days: 14,
      live_sessions_started: 0,
      live_sessions_with_save: 0,
      live_moments_saved: 0,
      live_questions_total: 0,
      live_questions_grounded: 0,
      live_answers_rated: 0,
      live_answers_rated_up: 0,
      live_answers_timed: 0,
      live_answer_latency_p50_seconds: null,
    });
    expect(bar.metrics.live_save_rate.status).toBe("insufficient_data");
    expect(bar.metrics.live_user_groundedness.status).toBe("insufficient_data");
    expect(bar.verdict).toBe("incomplete");
    // values must be null when denominator is 0
    expect(bar.metrics.live_save_rate.value).toBeNull();
    expect(bar.metrics.live_user_groundedness.value).toBeNull();
    expect(bar.proxy.live_grounding_rate.value).toBeNull();
    expect(bar.metrics.live_answer_latency_p50_seconds.value).toBeNull();
  });

  it("exposes detail counts verbatim", () => {
    const bar = evaluateLiveBar(passing);
    expect(bar.detail).toMatchObject({
      live_sessions_started: 20,
      live_sessions_with_save: 10,
      live_moments_saved: 31,
      live_questions_total: 40,
      live_questions_grounded: 36,
      live_answers_rated: 20,
      live_answers_rated_up: 18,
      live_answers_timed: 38,
    });
  });

  it("surfaces the MVP_SCOPE targets in each metric", () => {
    const bar = evaluateLiveBar(passing);
    expect(bar.metrics.live_save_rate.target).toContain(
      String(LIVE_BAR_TARGETS.live_save_rate * 100),
    );
    expect(bar.metrics.live_user_groundedness.target).toContain(
      String(LIVE_BAR_TARGETS.live_user_groundedness * 100),
    );
  });

  it("judges the raw ratio, not the rounded one", () => {
    const bar = evaluateLiveBar({
      ...passing,
      live_sessions_started: 2500,
      live_sessions_with_save: 1001, // 0.4004: shown as 0.4, but above the bar
      live_answers_rated: 2500,
      live_answers_rated_up: 2001, // 0.8004: shown as 0.8, but above the bar
    });
    expect(bar.metrics.live_save_rate).toMatchObject({ value: 0.4, status: "pass" });
    expect(bar.metrics.live_user_groundedness).toMatchObject({ value: 0.8, status: "pass" });
  });

  it("window_days and measured_days are passed through to the output", () => {
    const bar = evaluateLiveBar({ ...passing, window_days: 7, measured_days: 3.5 });
    expect(bar).toMatchObject({ window_days: 7, measured_days: 3.5 });
  });
});
