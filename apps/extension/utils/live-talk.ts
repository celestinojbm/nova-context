import { liveAnswerRequestSchema } from "@nova/schema";
import type { PushToTalkRecorder } from "./voice.js";

/**
 * Push-to-talk for Live Context Mode (docs/MVP_SCOPE.md §3, point 11) and for
 * the note of a capture. Owns
 * one hold of the talk button: open the mic, record while held, transcribe
 * on release, hand over the text. No React and no chrome.*.
 *
 * The mic is never open unless the button is held. getUserMedia can take
 * seconds (first-use permission prompt), so a release or the end of the
 * session may arrive before the recorder has started: the recording is then
 * dropped as soon as it starts. After dispose() nothing is handed over, so a
 * late transcript cannot ask or save anything on a session that has ended.
 */

/** A stuck press must not leave the mic open; well past any spoken question. */
export const LIVE_TALK_MAX_MS = 60_000;

export type LiveTalkPhase = "idle" | "starting" | "listening" | "transcribing";

export interface LiveTalkDeps {
  recorder: Pick<PushToTalkRecorder, "start" | "stop" | "release">;
  transcribe: (clip: Blob) => Promise<string>;
  onPhase: (phase: LiveTalkPhase) => void;
  onTranscript: (transcript: string) => void;
  onNotice: (message: string) => void;
  /** Longest hold; a question by default. */
  maxMs?: number;
}

export class LiveTalk {
  private phase: LiveTalkPhase = "idle";
  private held = false;
  private disposed = false;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: LiveTalkDeps) {}

  /** Button down. Ignored until the previous hold has been handed over. */
  async press(): Promise<void> {
    if (this.disposed || this.phase !== "idle") return;
    this.held = true;
    this.setPhase("starting");
    try {
      await this.deps.recorder.start();
    } catch {
      this.deps.recorder.release();
      this.finish("Microphone unavailable or permission denied — type instead.");
      return;
    }
    if (this.disposed || !this.held) {
      this.deps.recorder.release();
      this.finish("Hold the button while you speak.");
      return;
    }
    this.setPhase("listening");
    this.maxTimer = setTimeout(() => void this.release(), this.deps.maxMs ?? LIVE_TALK_MAX_MS);
  }

  /** Button up (or the hold was interrupted). */
  async release(): Promise<void> {
    this.held = false;
    if (this.phase !== "listening") return;
    this.clearTimer();
    this.setPhase("transcribing");
    try {
      const clip = await this.deps.recorder.stop();
      if (this.disposed) return;
      if (!clip) {
        this.finish("That was too short — hold the button while you speak.");
        return;
      }
      const transcript = (await this.deps.transcribe(clip)).trim();
      if (!transcript) {
        this.finish("Didn't catch that — try again or type instead.");
        return;
      }
      this.finish(null);
      if (!this.disposed) this.deps.onTranscript(transcript);
    } catch (err) {
      this.finish((err as Error).message);
    }
  }

  /** Session over: close the mic and drop whatever was in progress. */
  dispose(): void {
    this.disposed = true;
    this.held = false;
    this.clearTimer();
    this.deps.recorder.release();
  }

  private finish(notice: string | null): void {
    this.setPhase("idle");
    if (notice && !this.disposed) this.deps.onNotice(notice);
  }

  private setPhase(phase: LiveTalkPhase): void {
    this.phase = phase;
    if (!this.disposed) this.deps.onPhase(phase);
  }

  private clearTimer(): void {
    if (this.maxTimer) clearTimeout(this.maxTimer);
    this.maxTimer = null;
  }
}

/**
 * What to do with a transcript. It is sent straight away, so speaking is
 * enough to ask, unless that would send something the user has not finished:
 * text already typed, a request still running, or more than the API accepts.
 * Then it goes to the question box to be reviewed.
 */
export function routeTranscript(
  transcript: string,
  { typed, busy }: { typed: string; busy: boolean },
): { send: boolean; text: string } {
  const text = [typed.trim(), transcript.trim()].filter(Boolean).join(" ");
  const fits = liveAnswerRequestSchema.shape.question.safeParse(text).success;
  return { send: !typed.trim() && !busy && fits, text };
}
