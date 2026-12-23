import { describe, expect, it } from "vitest";
import { listMomentsQuerySchema } from "./context-moment.js";
import { memorySearchRequestSchema } from "./search.js";
import { capturedAfterFor, parseTimeRange } from "./time-range.js";

describe("rangos de tiempo", () => {
  it("parseTimeRange solo acepta rangos conocidos", () => {
    expect(parseTimeRange("7d")).toBe("7d");
    // "toString"/"__proto__": claves heredadas, no rangos.
    for (const bad of ["", "7D", "1y", "toString", "__proto__", undefined, ["7d", "24h"]]) {
      expect(parseTimeRange(bad)).toBeNull();
    }
  });

  it("capturedAfterFor resta la ventana exacta a now", () => {
    const now = new Date("2026-03-31T12:00:00.000Z");
    expect(capturedAfterFor("24h", now)).toBe("2026-03-30T12:00:00.000Z");
    expect(capturedAfterFor("7d", now)).toBe("2026-03-24T12:00:00.000Z");
    expect(capturedAfterFor("30d", now)).toBe("2026-03-01T12:00:00.000Z");
  });

  it("lo que produce lo aceptan el listado y la búsqueda", () => {
    const captured_after = capturedAfterFor("7d");
    expect(listMomentsQuerySchema.parse({ captured_after }).captured_after).toBe(captured_after);
    expect(memorySearchRequestSchema.parse({ captured_after }).captured_after).toBe(captured_after);
  });
});

describe("captured_after", () => {
  it("es opcional, admite offset y rechaza lo que no es un instante", () => {
    for (const schema of [listMomentsQuerySchema, memorySearchRequestSchema]) {
      expect(schema.parse({}).captured_after).toBeUndefined();
      expect(schema.safeParse({ captured_after: "2026-03-01T10:00:00-05:00" }).success).toBe(true);
      expect(schema.safeParse({ captured_after: "2026-03-01" }).success).toBe(false);
      expect(schema.safeParse({ captured_after: "" }).success).toBe(false);
    }
  });

  it("rechaza instantes bien formados que Postgres no admite", () => {
    const at = (captured_after: string) =>
      listMomentsQuerySchema.safeParse({ captured_after }).success;
    expect(at("0000-01-01T00:00:00Z")).toBe(false);
    expect(at("2026-03-10T12:00:00+23:59")).toBe(false);
    expect(at("2026-03-10T12:00:00-16:00")).toBe(false);
    expect(at("2026-03-10T12:00:00-1600")).toBe(false);
    expect(at("2026-03-10T12:00:00+14:60")).toBe(false);
    expect(at("2026-03-10T12:00:00-0599")).toBe(false);
    expect(at(`2026-03-10T12:00:00.${"1".repeat(200)}Z`)).toBe(false);
    expect(at("2026-03-10T12:00:00.123456789Z")).toBe(true);
    expect(at("2026-03-10T12:00:00+15:59")).toBe(true);
    expect(at("0001-01-01T00:00:00Z")).toBe(true);
  });
});
