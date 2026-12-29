import { describe, expect, it } from "vitest";
import { ALPHA_BAR_MIN_SAMPLE, evaluateAlphaBar, type AlphaBarInputs } from "./alpha-bar.js";

/** A cohort that clears every Horizon-2 bar (docs/ROADMAP.md). */
const passing: AlphaBarInputs = {
  window_days: 14,
  active_users: 25,
  window_captures: 200, // 200 / 25 / 2 weeks = 4 per user per week
  linked_captures: 100, // 0.5
  linked_captures_incl_inbox: 150,
  confirmed_actions: 40,
  capture_to_action_p50_seconds: 8,
  capture_to_action_p75_seconds: 21.34,
  week4_eligible_users: 10,
  week4_retained_users: 6,
  captures_with_intent: 120,
  captures_with_intent_actioned: 60,
  captures_with_intent_linked: 72,
  captures_with_intent_retrieved: 30,
  captures_with_intent_opened: 24,
  captures_with_intent_search_opened: 18,
  captures_without_intent: 80,
  captures_without_intent_actioned: 8,
  captures_without_intent_linked: 28,
  captures_without_intent_retrieved: 4,
  captures_without_intent_opened: 8,
  captures_without_intent_search_opened: 2,
  complaining_users: 6,
  complaining_users_active: 5,
};

describe("evaluateAlphaBar", () => {
  it("passes every metric and reports `met` for a cohort above the bar", () => {
    const bar = evaluateAlphaBar(passing);
    expect(bar.verdict).toBe("met");
    expect(bar.metrics.active_users).toMatchObject({ value: 25, status: "pass" });
    expect(bar.metrics.captures_per_user_per_week).toMatchObject({ value: 4, status: "pass" });
    expect(bar.metrics.linked_share).toMatchObject({ value: 0.5, status: "pass" });
    expect(bar.metrics.capture_to_action_p75_seconds).toMatchObject({ value: 21.3, status: "pass" });
    expect(bar.metrics.week4_retention).toMatchObject({ value: 0.6, status: "pass" });
    expect(bar.metrics.complaining_users).toEqual({
      value: 6,
      target: ">= 5",
      status: "pass",
      sample: 6,
    });
    expect(bar.detail.linked_share_incl_inbox).toBe(0.75);
    expect(bar.detail.complaining_users_active).toBe(5);
  });

  it("uses the roadmap's strict inequalities at the exact thresholds", () => {
    const bar = evaluateAlphaBar({
      ...passing,
      window_captures: 150, // exactly 3/user/week → not "> 3"
      linked_captures: 60, // exactly 0.4 → not "> 40%"
      capture_to_action_p75_seconds: 30, // not "< 30s"
      week4_retained_users: 5, // exactly 0.5 → not "> 50%"
      complaining_users: 5, // ">= 5": inclusive, like active users
    });
    expect(bar.metrics.captures_per_user_per_week.status).toBe("fail");
    expect(bar.metrics.linked_share.status).toBe("fail");
    expect(bar.metrics.capture_to_action_p75_seconds.status).toBe("fail");
    expect(bar.metrics.week4_retention.status).toBe("fail");
    // The two head counts are inclusive: 25 active users, 5 complainers.
    expect(bar.metrics.active_users.status).toBe("pass");
    expect(bar.metrics.complaining_users.status).toBe("pass");
    expect(bar.verdict).toBe("not_met");
  });

  it("reports insufficient_data instead of a verdict on tiny samples", () => {
    const bar = evaluateAlphaBar({
      ...passing,
      confirmed_actions: ALPHA_BAR_MIN_SAMPLE - 1,
      week4_eligible_users: 0,
      week4_retained_users: 0,
    });
    expect(bar.metrics.capture_to_action_p75_seconds.status).toBe("insufficient_data");
    expect(bar.metrics.week4_retention).toMatchObject({ value: null, status: "insufficient_data" });
    // No failure, but not everything passed → incomplete, never "met".
    expect(bar.verdict).toBe("incomplete");
  });

  it("an empty alpha fails the head count but makes no claim about ratios", () => {
    const bar = evaluateAlphaBar({
      window_days: 14,
      active_users: 0,
      window_captures: 0,
      linked_captures: 0,
      linked_captures_incl_inbox: 0,
      confirmed_actions: 0,
      capture_to_action_p50_seconds: null,
      capture_to_action_p75_seconds: null,
      week4_eligible_users: 0,
      week4_retained_users: 0,
      captures_with_intent: 0,
      captures_with_intent_actioned: 0,
      captures_with_intent_linked: 0,
      captures_with_intent_retrieved: 0,
      captures_with_intent_opened: 0,
      captures_with_intent_search_opened: 0,
      captures_without_intent: 0,
      captures_without_intent_actioned: 0,
      captures_without_intent_linked: 0,
      captures_without_intent_retrieved: 0,
      captures_without_intent_opened: 0,
      captures_without_intent_search_opened: 0,
      complaining_users: 0,
      complaining_users_active: 0,
    });
    expect(bar.metrics.active_users).toMatchObject({ value: 0, status: "fail" });
    // Nobody complaining is an answer too, not missing data.
    expect(bar.metrics.complaining_users).toMatchObject({ value: 0, status: "fail" });
    for (const key of [
      "captures_per_user_per_week",
      "linked_share",
      "capture_to_action_p75_seconds",
      "week4_retention",
    ] as const) {
      expect(bar.metrics[key]).toMatchObject({ value: null, status: "insufficient_data" });
    }
    expect(bar.verdict).toBe("not_met");
    expect(bar.intent_split.with_intent.action_rate).toBeNull();
    expect(bar.intent_split.with_intent.retrieval_rate).toBeNull();
    expect(bar.intent_split.with_intent.open_rate).toBeNull();
    expect(bar.intent_split.without_intent.search_open_rate).toBeNull();
    expect(bar.intent_split.without_intent.linked_rate).toBeNull();
  });

  it("splits action, linking, retrieval and open rates by intent utterance (THEORY §6)", () => {
    const bar = evaluateAlphaBar(passing);
    expect(bar.intent_split.with_intent).toEqual({
      captures: 120,
      action_rate: 0.5,
      linked_rate: 0.6,
      retrieval_rate: 0.25,
      open_rate: 0.2,
      search_open_rate: 0.15,
    });
    expect(bar.intent_split.without_intent).toEqual({
      captures: 80,
      action_rate: 0.1,
      linked_rate: 0.35,
      retrieval_rate: 0.05,
      open_rate: 0.1,
      search_open_rate: 0.025,
    });
    expect(bar.intent_split.retrieval).toEqual({ source: "text_search", top_k: 10 });
    expect(bar.intent_split.opens).toEqual({ source: "web_detail_view" });
  });

  it("fails the whole bar on too few complainers, even if usage clears every other bar", () => {
    const bar = evaluateAlphaBar({ ...passing, complaining_users: 4, complaining_users_active: 4 });
    expect(bar.metrics.complaining_users).toMatchObject({ value: 4, status: "fail", sample: 4 });
    for (const key of [
      "active_users",
      "captures_per_user_per_week",
      "linked_share",
      "capture_to_action_p75_seconds",
      "week4_retention",
    ] as const) {
      expect(bar.metrics[key].status).toBe("pass");
    }
    expect(bar.verdict).toBe("not_met");
  });

  it("normalizes captures/user/week by the window length", () => {
    const bar = evaluateAlphaBar({ ...passing, window_days: 7, window_captures: 100 });
    expect(bar.metrics.captures_per_user_per_week.value).toBe(4); // 100 / 25 / 1
  });

  it("judges thresholds on the raw value, not the rounded one shown", () => {
    // Each raw value clears its strict bar by a hair that display rounding
    // would erase (0.4004 → 0.4, 3.004 → 3, 29.96 → 30).
    const bar = evaluateAlphaBar({
      ...passing,
      window_days: 7,
      active_users: 250,
      window_captures: 751, // 3.004 per user per week
      linked_captures: 301, // 301 / 751 = 0.4008
      capture_to_action_p75_seconds: 29.96,
      week4_eligible_users: 2500,
      week4_retained_users: 1251, // 0.5004
    });
    expect(bar.metrics.captures_per_user_per_week.status).toBe("pass");
    expect(bar.metrics.linked_share.status).toBe("pass");
    expect(bar.metrics.capture_to_action_p75_seconds.status).toBe("pass");
    expect(bar.metrics.week4_retention.status).toBe("pass");
    expect(bar.verdict).toBe("met");
    // The displayed value is still rounded.
    expect(bar.metrics.capture_to_action_p75_seconds.value).toBe(30);
  });
});
