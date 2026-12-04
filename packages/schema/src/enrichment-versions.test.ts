import { describe, expect, it } from "vitest";
import { enrichmentVersionsResponseSchema } from "./enrichment.js";

const MOMENT = "00000000-0000-4000-8000-000000000001";

const version = (n: number, summary = `v${n} summary`) => ({
  version: n,
  summary,
  enrichment: { tags: [`t${n}`] },
  provider: "heuristic",
  model: null,
  created_at: "2026-12-01T10:00:00.000Z",
});

describe("enrichmentVersionsResponseSchema", () => {
  it("accepts a history whose current_version names a listed version", () => {
    const parsed = enrichmentVersionsResponseSchema.parse({
      moment_id: MOMENT,
      current: { summary: "v1 summary", enrichment: { tags: ["t1"] } },
      current_version: 1,
      versions: [version(2), version(1)],
    });
    expect(parsed.current_version).toBe(1);
    expect(parsed.versions.map((v) => v.version)).toEqual([2, 1]);
  });

  it("accepts current_version null (legacy or never-enriched moment)", () => {
    const parsed = enrichmentVersionsResponseSchema.parse({
      moment_id: MOMENT,
      current: { summary: null, enrichment: null },
      current_version: null,
      versions: [],
    });
    expect(parsed.current_version).toBeNull();
  });

  it("rejects a current_version that is not in the list", () => {
    const res = enrichmentVersionsResponseSchema.safeParse({
      moment_id: MOMENT,
      current: { summary: "x", enrichment: {} },
      current_version: 3,
      versions: [version(2), version(1)],
    });
    expect(res.success).toBe(false);
    expect(res.error?.issues[0]?.path).toEqual(["current_version"]);
  });

  it("keeps stored enrichment verbatim, even shapes older than enrichmentResultSchema", () => {
    const legacy = { tags: ["old"], some_removed_field: 1 };
    const parsed = enrichmentVersionsResponseSchema.parse({
      moment_id: MOMENT,
      current: { summary: "old", enrichment: legacy },
      current_version: 1,
      versions: [{ ...version(1, "old"), enrichment: legacy, model: "m" }],
    });
    expect(parsed.versions[0]!.enrichment).toEqual(legacy);
  });
});
