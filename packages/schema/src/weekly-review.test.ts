import { describe, expect, it } from "vitest";
import {
  RESURFACE_WEEKS,
  WEEKLY_REVIEW_DAYS,
  reviewMomentTitle,
  weeklyReviewResponseSchema,
  weeklyReviewWindows,
} from "./weekly-review.js";

const DAY = 24 * 60 * 60 * 1000;

describe("weeklyReviewWindows", () => {
  it("la semana son los 7 días anteriores a now y las olvidadas, las 4 semanas previas", () => {
    const now = new Date("2026-11-30T12:00:00.000Z");
    const w = weeklyReviewWindows(now);
    expect(w.weekEnd.toISOString()).toBe(now.toISOString());
    expect(now.getTime() - w.weekStart.getTime()).toBe(WEEKLY_REVIEW_DAYS * DAY);
    expect(w.weekStart.getTime() - w.resurfaceStart.getTime()).toBe(RESURFACE_WEEKS * 7 * DAY);
    expect(w.weekStart.toISOString()).toBe("2026-11-23T12:00:00.000Z");
    expect(w.resurfaceStart.toISOString()).toBe("2026-10-26T12:00:00.000Z");
  });

  it("no comparte la instancia de now (mutarla no mueve la ventana)", () => {
    const now = new Date("2026-11-30T12:00:00.000Z");
    const w = weeklyReviewWindows(now);
    now.setUTCFullYear(2000);
    expect(w.weekEnd.toISOString()).toBe("2026-11-30T12:00:00.000Z");
  });
});

describe("reviewMomentTitle", () => {
  it("usa el título de la página, recortado", () => {
    expect(reviewMomentTitle({ title: "  Pricing — Acme  ", url: "https://acme.test/p" })).toBe(
      "Pricing — Acme",
    );
    expect(reviewMomentTitle({ title: "x".repeat(500) })).toHaveLength(200);
  });

  it("sin título cae al host de la URL, y sin URL válida a un genérico", () => {
    expect(reviewMomentTitle({ title: "   ", url: "https://docs.acme.test/a?b=1" })).toBe(
      "docs.acme.test",
    );
    expect(reviewMomentTitle({ url: "https://user:pw@Docs.Acme.Test:8443/x" })).toBe(
      "docs.acme.test",
    );
    expect(reviewMomentTitle({ url: "no es una url" })).toBe("Untitled capture");
    expect(reviewMomentTitle({})).toBe("Untitled capture");
    expect(reviewMomentTitle(null)).toBe("Untitled capture");
  });

  it("ignora valores que no son texto", () => {
    expect(reviewMomentTitle({ title: 42, url: { href: "https://x.test" } })).toBe(
      "Untitled capture",
    );
  });
});

describe("weeklyReviewResponseSchema", () => {
  const empty = {
    window: { start: "2026-11-23T12:00:00.000Z", end: "2026-11-30T12:00:00.000Z", days: 7 },
    stats: {
      captures: 0,
      linked_captures: 0,
      needs_project: 0,
      tasks_completed: 0,
      open_tasks: 0,
      pending_approvals: 0,
      forgotten_captures: 0,
    },
    by_project: [],
    needs_project: [],
    resurface_available: true,
    resurface: [],
    open_tasks: [],
  };

  it("acepta una revisión vacía (usuario nuevo)", () => {
    expect(weeklyReviewResponseSchema.safeParse(empty).success).toBe(true);
  });

  it("rechaza recuentos negativos y una ventana que no sea de 7 días", () => {
    expect(
      weeklyReviewResponseSchema.safeParse({ ...empty, stats: { ...empty.stats, captures: -1 } })
        .success,
    ).toBe(false);
    expect(
      weeklyReviewResponseSchema.safeParse({ ...empty, window: { ...empty.window, days: 14 } })
        .success,
    ).toBe(false);
  });
});
