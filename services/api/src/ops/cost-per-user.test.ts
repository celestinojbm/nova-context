import type pg from "pg";
import { describe, expect, it } from "vitest";
import {
  ASSUMED_UNIT_PRICES,
  COST_ASSUMPTIONS,
  COST_PRICE_SOURCE,
  computeCostPerUser,
  evaluateCostPerUser,
  parseCostPrices,
  percentileCont,
  type UserCostUsage,
} from "./cost-per-user.js";

const empty = (user_id: string, patch: Partial<UserCostUsage> = {}): UserCostUsage => ({
  user_id,
  asr_calls: 0,
  asr_audio_bytes: 0,
  llm_calls: 0,
  embedding_rows: 0,
  instant_captures: 0,
  live_sessions: 0,
  live_duration_ms: 0,
  live_qa_calls: 0,
  media_bytes: 0,
  ...patch,
});

describe("percentileCont", () => {
  it("interpolates like Postgres percentile_cont", () => {
    const sample = [1, 2, 3, 4];
    expect(percentileCont(sample, 0.5)).toBe(2.5);
    expect(percentileCont(sample, 0.75)).toBe(3.25);
    expect(percentileCont(sample, 0.95)).toBeCloseTo(3.85, 10);
    expect(percentileCont(sample, 1)).toBe(4);
  });

  it("returns the only value, and null for an empty sample", () => {
    expect(percentileCont([7], 0.95)).toBe(7);
    expect(percentileCont([], 0.5)).toBeNull();
  });
});

describe("evaluateCostPerUser", () => {
  it("prices §6 assumptions and keeps zeros in the distribution", () => {
    // Sorted costs: 0, 0.001 (asr), 0.0125 (capture path), 0.55 (30-min live).
    const report = evaluateCostPerUser(
      [
        empty("idle"),
        empty("asr", { asr_calls: 1, asr_audio_bytes: 12_345 }),
        empty("capture", { asr_calls: 1, llm_calls: 1, embedding_rows: 1, instant_captures: 1 }),
        empty("live", { live_sessions: 1, live_duration_ms: 30 * 60 * 1000, live_qa_calls: 3 }),
      ],
      { days: 30 },
    );

    expect(report.currency).toBe("USD");
    expect(report.prices_are_assumptions).toBe(true);
    expect(report.source).toBe(COST_PRICE_SOURCE);
    expect(report.assumptions).toEqual(COST_ASSUMPTIONS);
    expect(report.prices).toEqual(ASSUMED_UNIT_PRICES);
    expect(report.population).toEqual({ users: 4, users_with_cost: 3, include_synthetic: false });

    // audio_bytes is visible and not added as a rate.
    expect(report.components.asr).toEqual({ calls: 2, audio_bytes: 12_345, usd: 0.002 });
    // 0.001 + 0.010 + 0.0005 + 0.001
    expect(report.components.llm_enrichment.usd).toBe(0.01);
    expect(report.components.embeddings.usd).toBe(0.0005);
    expect(report.components.overhead.usd).toBe(0.001);
    // 3 Q&A × $0.01 = $0.03, which loses to the $0.55 session bundle.
    expect(report.components.live).toMatchObject({
      saved_sessions: 1,
      duration_ms: 1_800_000,
      qa_calls: 3,
      usd: 0.55,
    });

    const capture = 0.001 + 0.01 + 0.0005 + 0.001;
    expect(report.total_usd).toBeCloseTo(0.001 + capture + 0.55, 6);
    // p50 of [0, 0.001, capture, 0.55] sits between 0.001 and the capture path.
    expect(report.per_user_usd.p50).toBeCloseTo((0.001 + capture) / 2, 6);
    expect(report.per_user_usd.max).toBe(0.55);
    expect(report.top_users.map((u) => u.user_id)).toEqual(["live", "capture", "asr"]);
    expect(report.top_users[0]).toMatchObject({
      user_id: "live",
      estimated_usd: 0.55,
      usd: { live: 0.55, asr: 0 },
    });
    expect(JSON.stringify(report)).not.toContain("@");
  });

  it("bills recorded live Q&A when it exceeds the saved-session bundle", () => {
    // 1 minute at $0.55/30min is ~$0.0183; five answers at $0.01 are $0.05.
    const report = evaluateCostPerUser(
      [empty("qa", { live_sessions: 1, live_duration_ms: 60_000, live_qa_calls: 5 })],
      { days: 7 },
    );
    expect(report.components.live.usd).toBe(0.05);
    expect(report.per_user_usd.p50).toBe(0.05);
    expect(report.per_user_usd.p95).toBe(0.05);
    expect(report.per_user_usd.max).toBe(0.05);
  });

  it("prorates the current media footprint and does not invent a per-byte ASR rate", () => {
    const report = evaluateCostPerUser(
      [empty("disk", { media_bytes: 1_000_000_000, asr_audio_bytes: 9_999 })],
      { days: 7 },
    );
    // $0.40 * 7/30, nearest micro-dollar.
    expect(report.components.storage.usd).toBe(93_333 / 1_000_000);
    expect(report.components.asr.usd).toBe(0);
    expect(report.total_usd).toBe(93_333 / 1_000_000);
  });

  it("applies a partial price override and rejects a bad rate", () => {
    const report = evaluateCostPerUser([empty("a", { asr_calls: 2 })], {
      days: 14,
      prices: { asr_per_call_usd: 2 },
    });
    expect(report.prices.asr_per_call_usd).toBe(2);
    expect(report.prices.llm_enrichment_usd).toBe(ASSUMED_UNIT_PRICES.llm_enrichment_usd);
    expect(report.total_usd).toBe(4);
    expect(report.prices_are_assumptions).toBe(true);

    expect(() => evaluateCostPerUser([], { days: 0 })).toThrow(/positive integer/);
    expect(() => evaluateCostPerUser([], { days: 7, top: 0 })).toThrow(/positive integer/);
    expect(() => evaluateCostPerUser([], { days: 7, prices: { embedding_usd: -1 } })).toThrow(
      /non-negative/,
    );
  });

  it("does not round a sub-micro-dollar unit price to zero before multiplying", () => {
    // text-embedding-3-small is $0.02 per 1M tokens: a ~20-token embedding
    // costs $0.0000004. Rounding the unit price first billed 1000 of them as $0.
    const tiny = evaluateCostPerUser([empty("u1", { embedding_rows: 1000 })], {
      days: 14,
      prices: { embedding_usd: 0.0000004 },
    });
    expect(tiny.components.embeddings.usd).toBe(0.0004);
    expect(tiny.total_usd).toBe(0.0004);

    // 1.5 micro-dollars rounded up to 2 overbilled by a third.
    const half = evaluateCostPerUser([empty("u1", { asr_calls: 1000 })], {
      days: 14,
      prices: { asr_per_call_usd: 0.0000015 },
    });
    expect(half.components.asr.usd).toBe(0.0015);
  });

  it("limits the top list and breaks ties by user id", () => {
    const report = evaluateCostPerUser(
      [empty("b", { asr_calls: 1 }), empty("a", { asr_calls: 1 }), empty("c", { asr_calls: 3 })],
      { days: 7, top: 2 },
    );
    expect(report.top_users.map((u) => u.user_id)).toEqual(["c", "a"]);
  });

  it("reports an empty population without inventing a percentile", () => {
    const report = evaluateCostPerUser([], { days: 28, includeSynthetic: true });
    expect(report.population).toEqual({ users: 0, users_with_cost: 0, include_synthetic: true });
    expect(report.total_usd).toBe(0);
    expect(report.per_user_usd).toEqual({ p50: null, p75: null, p95: null, max: null });
    expect(report.top_users).toEqual([]);
  });
});

describe("parseCostPrices", () => {
  it("accepts a partial table and rejects anything that is not a rate", () => {
    expect(parseCostPrices('{"storage_usd_per_gb_month":0.5}')).toEqual({
      storage_usd_per_gb_month: 0.5,
    });
    expect(() => parseCostPrices("not json")).toThrow(/JSON/);
    expect(() => parseCostPrices("[]")).toThrow(/object/);
    expect(() => parseCostPrices('{"official_price":1}')).toThrow(/unknown cost price/);
    expect(() => parseCostPrices('{"asr_per_call_usd":"0.001"}')).toThrow(/non-negative/);
  });
});

describe("computeCostPerUser guards", () => {
  const db = {
    async query() {
      throw new Error("should not query");
    },
  } as unknown as pg.Pool;

  it("rejects a bad window before touching the database", async () => {
    await expect(computeCostPerUser(db, { days: 1.5 })).rejects.toThrow(/positive integer/);
  });
});
