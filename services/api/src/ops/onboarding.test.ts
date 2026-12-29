import { describe, expect, it } from "vitest";
import { ALPHA_BAR_MIN_SAMPLE } from "./alpha-bar.js";
import {
  evaluateOnboarding,
  ONBOARDING_TARGET_SECONDS,
  type OnboardingInputs,
} from "./onboarding.js";

/** 10 signups, 9 captured, 8 of them in under five minutes. */
const passing: OnboardingInputs = {
  window_days: 14,
  eligible_signups: 10,
  captured_users: 9,
  captured_within_target: 8,
  first_capture_p50_seconds: 95.04,
  first_capture_p75_seconds: 212.36,
};

describe("evaluateOnboarding", () => {
  it("passes when p75 time to first capture is under five minutes", () => {
    const o = evaluateOnboarding(passing);
    expect(o.metrics.time_to_first_capture_p75_seconds).toEqual({
      value: 212.4,
      target: `< ${ONBOARDING_TARGET_SECONDS}`,
      status: "pass",
      sample: 10,
    });
    expect(o.detail).toEqual({
      eligible_signups: 10,
      captured_users: 9,
      never_captured: 1,
      captured_within_target: 8,
      share_within_target: 0.8,
      first_capture_p50_seconds: 95,
    });
  });

  it("uses the strict inequality at exactly 300 s and compares the raw value", () => {
    const at = evaluateOnboarding({ ...passing, first_capture_p75_seconds: 300 });
    expect(at.metrics.time_to_first_capture_p75_seconds.status).toBe("fail");
    // 299.96 rounds to 300.0 for display but is still under the target.
    const under = evaluateOnboarding({ ...passing, first_capture_p75_seconds: 299.96 });
    expect(under.metrics.time_to_first_capture_p75_seconds).toMatchObject({
      value: 300,
      status: "pass",
    });
  });

  it("fails (not insufficient) when p75 lands on a signup that never captured", () => {
    const o = evaluateOnboarding({
      ...passing,
      captured_users: 6,
      captured_within_target: 6,
      first_capture_p75_seconds: Number.POSITIVE_INFINITY,
    });
    expect(o.metrics.time_to_first_capture_p75_seconds).toMatchObject({
      value: null,
      status: "fail",
      sample: 10,
    });
    expect(o.detail.never_captured).toBe(4);
  });

  it("reports null p50 when the median signup has not captured", () => {
    const o = evaluateOnboarding({
      ...passing,
      first_capture_p50_seconds: Number.POSITIVE_INFINITY,
      first_capture_p75_seconds: Number.POSITIVE_INFINITY,
    });
    expect(o.detail.first_capture_p50_seconds).toBeNull();
  });

  it("reports insufficient_data below the minimum cohort, even if fast", () => {
    const o = evaluateOnboarding({
      ...passing,
      eligible_signups: ALPHA_BAR_MIN_SAMPLE - 1,
      captured_users: ALPHA_BAR_MIN_SAMPLE - 1,
      captured_within_target: ALPHA_BAR_MIN_SAMPLE - 1,
      first_capture_p75_seconds: 10,
    });
    expect(o.metrics.time_to_first_capture_p75_seconds).toMatchObject({
      value: 10,
      status: "insufficient_data",
    });
  });

  it("handles an empty cohort without dividing by zero", () => {
    const o = evaluateOnboarding({
      window_days: 14,
      eligible_signups: 0,
      captured_users: 0,
      captured_within_target: 0,
      first_capture_p50_seconds: null,
      first_capture_p75_seconds: null,
    });
    expect(o.metrics.time_to_first_capture_p75_seconds).toMatchObject({
      value: null,
      status: "insufficient_data",
      sample: 0,
    });
    expect(o.detail.share_within_target).toBeNull();
    expect(o.detail.never_captured).toBe(0);
  });
});
