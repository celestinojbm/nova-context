import { describe, expect, it } from "vitest";
import { evaluateHabitWeek4, type HabitWeek4Inputs } from "./habit-week4.js";

const inputs = (over: Partial<HabitWeek4Inputs> = {}): HabitWeek4Inputs => ({
  eligible_users: 10,
  capturing_users: 10,
  week4_captures: 40,
  capture_days: 35,
  return_users: 10,
  return_days: 40,
  median_return_days: 4,
  ...over,
});

describe("evaluateHabitWeek4", () => {
  it("is met when both targets are exceeded", () => {
    const bar = evaluateHabitWeek4(inputs());
    expect(bar.verdict).toBe("met");
    expect(bar.kill_signal).toBe(false);
    expect(bar.metrics.captures_per_user).toEqual({
      value: 4,
      target: "> 3",
      status: "pass",
      sample: 10,
    });
    expect(bar.metrics.median_return_days).toMatchObject({ value: 4, status: "pass" });
    expect(bar.detail).toEqual({
      eligible_users: 10,
      capturing_users: 10,
      week4_captures: 40,
      return_users: 10,
      mean_return_days: 4,
      mean_capture_days: 3.5,
    });
  });

  it("treats both targets as strict", () => {
    const bar = evaluateHabitWeek4(inputs({ week4_captures: 30, median_return_days: 3 }));
    expect(bar.metrics.captures_per_user.status).toBe("fail");
    expect(bar.metrics.median_return_days.status).toBe("fail");
    expect(bar.verdict).toBe("not_met");
  });

  it("judges the raw average, not the rounded one", () => {
    const bar = evaluateHabitWeek4(inputs({ eligible_users: 1000, week4_captures: 3001 }));
    expect(bar.metrics.captures_per_user).toMatchObject({ value: 3, status: "pass" });
  });

  it("raises the kill signal only below a 1.5-day median", () => {
    expect(evaluateHabitWeek4(inputs({ median_return_days: 1 })).kill_signal).toBe(true);
    expect(evaluateHabitWeek4(inputs({ median_return_days: 1.5 })).kill_signal).toBe(false);
  });

  it("reports a small cohort as insufficient and gives no kill signal", () => {
    const bar = evaluateHabitWeek4(
      inputs({ eligible_users: 4, return_users: 4, week4_captures: 0, median_return_days: 0 }),
    );
    expect(bar.verdict).toBe("incomplete");
    expect(bar.metrics.captures_per_user.status).toBe("insufficient_data");
    expect(bar.metrics.median_return_days.status).toBe("insufficient_data");
    expect(bar.kill_signal).toBeNull();
  });

  it("judges return days only on users whose events were not pruned", () => {
    const bar = evaluateHabitWeek4(
      inputs({ return_users: 4, return_days: 4, median_return_days: 1 }),
    );
    expect(bar.metrics.captures_per_user).toMatchObject({ status: "pass", sample: 10 });
    expect(bar.metrics.median_return_days).toMatchObject({
      status: "insufficient_data",
      sample: 4,
    });
    expect(bar.kill_signal).toBeNull();
    expect(bar.verdict).toBe("incomplete");
    expect(bar.detail).toMatchObject({ mean_return_days: 1, mean_capture_days: 3.5 });
  });

  it("has no values with an empty cohort", () => {
    const bar = evaluateHabitWeek4(
      inputs({
        eligible_users: 0,
        capturing_users: 0,
        week4_captures: 0,
        capture_days: 0,
        return_users: 0,
        return_days: 0,
        median_return_days: null,
      }),
    );
    expect(bar.verdict).toBe("incomplete");
    expect(bar.metrics.captures_per_user).toMatchObject({ value: null, sample: 0 });
    expect(bar.kill_signal).toBeNull();
    expect(bar.detail.mean_return_days).toBeNull();
    expect(bar.detail.mean_capture_days).toBeNull();
  });
});
