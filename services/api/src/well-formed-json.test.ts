import { describe, expect, it } from "vitest";
import { wellFormedJson } from "./well-formed-json.js";

describe("wellFormedJson", () => {
  it("repairs only broken halves, in values and keys at any depth", () => {
    expect(
      wellFormedJson({ a: ["ok 😀", "x\ud83d", { "k\ude00": "\ude00\ud83d" }], n: 1, z: null, b: true }),
    ).toEqual({ a: ["ok 😀", "x\ufffd", { "k\ufffd": "\ufffd\ufffd" }], n: 1, z: null, b: true });
  });

  it("handles bare and missing bodies", () => {
    expect(wellFormedJson("\ud83d")).toBe("\ufffd");
    expect(wellFormedJson(undefined)).toBeUndefined();
    expect(wellFormedJson(null)).toBeNull();
  });

  it("does not overflow the stack on a deeply nested body", () => {
    const depth = 200_000;
    const body = JSON.parse("[".repeat(depth) + '"\\ud83d"' + "]".repeat(depth));
    let node = wellFormedJson(body);
    while (Array.isArray(node)) node = node[0];
    expect(node).toBe("\ufffd");
  });

  it("leaves non-JSON objects alone", () => {
    const buf = Buffer.from("x");
    expect(wellFormedJson(buf)).toBe(buf);
  });
});
