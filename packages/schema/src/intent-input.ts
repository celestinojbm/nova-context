import { z } from "zod";

/**
 * How the user's instruction was produced (ROADMAP Horizon 2 risk: "ASR
 * quality on accented/noisy speech breaks the spine interaction").
 *
 * The capture client reports NUMBERS ONLY — never the transcript, never the
 * instruction. The server stores them in `moment_intent_inputs` (migration
 * 0021) and `ops:report` aggregates them into `asr_quality`.
 *
 *   voice_clips    push-to-talk clips transcribed into this instruction
 *                  (0 = typed only). Empty transcripts count as clips.
 *   asr_chars      length of what the ASR produced: the non-empty
 *                  transcripts joined with one space, as the client inserted
 *                  them.
 *   edit_distance  Levenshtein distance (UTF-16 code units) between that ASR
 *                  text and the instruction the user finally submitted
 *                  (trimmed). 0 = sent exactly as transcribed.
 *
 * What it can and cannot say: a high distance means the user had to type on
 * top of the ASR — corrections, and also anything they typed before or after
 * speaking. It cannot tell an accent from background noise from a user who
 * just changed their mind; it measures the friction, not its cause.
 */
export const intentInputSchema = z
  .object({
    voice_clips: z.number().int().min(0).max(100),
    asr_chars: z.number().int().min(0).max(100_000),
    edit_distance: z.number().int().min(0).max(110_000),
  })
  .strict();
export type IntentInput = z.infer<typeof intentInputSchema>;

/**
 * Above this many cells (|a| × |b| after trimming the shared prefix and
 * suffix) `editDistance` returns the max(|a|, |b|) upper bound instead of
 * running the O(n·m) table, so a pathological paste cannot freeze the side
 * panel. Push-to-talk instructions are far below it (2,000 × 2,000 chars).
 */
export const EDIT_DISTANCE_MAX_CELLS = 4_000_000;

/** Levenshtein distance; exact below EDIT_DISTANCE_MAX_CELLS, upper bound above. */
export function editDistance(a: string, b: string): number {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  if (x.length === 0) return y.length;
  if (y.length === 0) return x.length;
  if (x.length * y.length > EDIT_DISTANCE_MAX_CELLS) return Math.max(x.length, y.length);

  let prev = new Array<number>(y.length + 1);
  let curr = new Array<number>(y.length + 1);
  for (let j = 0; j <= y.length; j++) prev[j] = j;
  for (let i = 1; i <= x.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[y.length]!;
}

/**
 * Build the report for one submitted instruction from the transcripts the
 * client received (in order) and the text the user finally submitted.
 */
export function buildIntentInput(transcripts: readonly string[], finalText: string): IntentInput {
  const asrText = transcripts
    .map((t) => t.trim())
    .filter(Boolean)
    .join(" ");
  return {
    voice_clips: transcripts.length,
    asr_chars: asrText.length,
    edit_distance: editDistance(asrText, finalText.trim()),
  };
}

/**
 * Server-side sanity check against the instruction actually received (its
 * trimmed length). Levenshtein lies between the length difference and the
 * longer string (the over-budget upper bound in `editDistance` too), and a
 * typed-only instruction has no ASR text. A report that breaks any rule is
 * dropped, never stored — and never fails the capture.
 */
export function isConsistentIntentInput(input: IntentInput, finalChars: number): boolean {
  if (input.voice_clips === 0) {
    return input.asr_chars === 0 && input.edit_distance === finalChars;
  }
  return (
    input.edit_distance >= Math.abs(input.asr_chars - finalChars) &&
    input.edit_distance <= Math.max(input.asr_chars, finalChars)
  );
}
