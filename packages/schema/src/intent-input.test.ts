import { describe, expect, it } from "vitest";
import { createContextMomentRequestSchema } from "./context-moment.js";
import {
  EDIT_DISTANCE_MAX_CELLS,
  buildIntentInput,
  editDistance,
  intentInputSchema,
  isConsistentIntentInput,
} from "./intent-input.js";

describe("editDistance", () => {
  it.each([
    ["", "", 0],
    ["abc", "", 3],
    ["", "abc", 3],
    ["kitten", "sitting", 3],
    ["flaw", "lawn", 2],
    ["follow up with acme", "follow up with Acme", 1],
    ["same text", "same text", 0],
    // Shared prefix/suffix trimming must not change the answer.
    ["remind me tuesday", "remind me thursday", 2],
    ["abcXdef", "abcYYdef", 2],
  ])("%j → %j = %i", (a, b, d) => {
    expect(editDistance(a, b)).toBe(d);
    expect(editDistance(b, a)).toBe(d);
  });

  it("falls back to the max-length upper bound above the cell budget", () => {
    const side = Math.ceil(Math.sqrt(EDIT_DISTANCE_MAX_CELLS)) + 1;
    const a = "a".repeat(side);
    const b = "b".repeat(side + 5);
    expect(editDistance(a, b)).toBe(side + 5);
  });
});

describe("buildIntentInput", () => {
  it("typed only: no clips, no ASR text, distance = final length", () => {
    expect(buildIntentInput([], "  draft a task  ")).toEqual({
      voice_clips: 0,
      asr_chars: 0,
      edit_distance: "draft a task".length,
    });
  });

  it("voice sent untouched: distance 0", () => {
    expect(buildIntentInput(["follow up with Acme"], "follow up with Acme")).toEqual({
      voice_clips: 1,
      asr_chars: 19,
      edit_distance: 0,
    });
  });

  it("joins clips with one space and counts empty transcripts as clips", () => {
    const r = buildIntentInput([" follow up ", "", "with Acme"], "follow up with Acme");
    expect(r).toEqual({ voice_clips: 3, asr_chars: 19, edit_distance: 0 });
  });

  it("a corrected word shows up as distance", () => {
    const r = buildIntentInput(["follow up with Akmee"], "follow up with Acme");
    expect(r.edit_distance).toBe(2);
  });

  it("user deleted the transcript: distance = ASR length", () => {
    expect(buildIntentInput(["garbled noise"], "")).toEqual({
      voice_clips: 1,
      asr_chars: 13,
      edit_distance: 13,
    });
  });
});

describe("isConsistentIntentInput", () => {
  it("accepts what buildIntentInput produces", () => {
    for (const [clips, final] of [
      [[], "typed"],
      [["voice"], "voice"],
      [["one", "two"], "one two three"],
      [["noise"], ""],
    ] as const) {
      const input = buildIntentInput(clips, final);
      expect(isConsistentIntentInput(input, final.trim().length)).toBe(true);
    }
  });

  it("rejects ASR text without clips and impossible distances", () => {
    expect(isConsistentIntentInput({ voice_clips: 0, asr_chars: 5, edit_distance: 5 }, 5)).toBe(
      false,
    );
    expect(isConsistentIntentInput({ voice_clips: 0, asr_chars: 0, edit_distance: 3 }, 5)).toBe(
      false,
    );
    expect(isConsistentIntentInput({ voice_clips: 1, asr_chars: 4, edit_distance: 9 }, 5)).toBe(
      false,
    );
  });

  it("rejects a distance below the length difference (e.g. a fake 'untouched')", () => {
    // 5 ASR chars cannot become 100 submitted chars with 0 (or 94) edits.
    expect(isConsistentIntentInput({ voice_clips: 1, asr_chars: 5, edit_distance: 0 }, 100)).toBe(
      false,
    );
    expect(isConsistentIntentInput({ voice_clips: 1, asr_chars: 5, edit_distance: 94 }, 100)).toBe(
      false,
    );
    expect(isConsistentIntentInput({ voice_clips: 1, asr_chars: 5, edit_distance: 95 }, 100)).toBe(
      true,
    );
    // All transcripts empty: the distance must be exactly the submitted length.
    expect(isConsistentIntentInput({ voice_clips: 2, asr_chars: 0, edit_distance: 3 }, 7)).toBe(
      false,
    );
  });

  it("accepts the over-budget upper bound editDistance falls back to", () => {
    const side = Math.ceil(Math.sqrt(EDIT_DISTANCE_MAX_CELLS)) + 1;
    const asr = "a".repeat(side);
    const final = "b".repeat(side + 5);
    const input = buildIntentInput([asr], final);
    expect(isConsistentIntentInput(input, final.length)).toBe(true);
  });
});

describe("schema", () => {
  it("is strict and integer-only", () => {
    expect(
      intentInputSchema.safeParse({ voice_clips: 1, asr_chars: 3, edit_distance: 0, text: "x" })
        .success,
    ).toBe(false);
    expect(
      intentInputSchema.safeParse({ voice_clips: 1.5, asr_chars: 3, edit_distance: 0 }).success,
    ).toBe(false);
  });

  it("is optional on the capture request", () => {
    const base = { source_mode: "instant_capture" as const };
    expect(createContextMomentRequestSchema.safeParse(base).success).toBe(true);
    expect(
      createContextMomentRequestSchema.safeParse({
        ...base,
        intent_input: { voice_clips: 1, asr_chars: 3, edit_distance: 0 },
      }).success,
    ).toBe(true);
  });
});
