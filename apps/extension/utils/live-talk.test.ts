import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_TALK_MAX_MS, LiveTalk, routeTranscript, type LiveTalkPhase } from "./live-talk";
import { PushToTalkRecorder } from "./voice";

/** Push-to-talk questions in Live Context Mode (MVP_SCOPE §3, point 11). */

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const clip = new Blob(["audio"]);

function setup() {
  const log = {
    phases: [] as LiveTalkPhase[],
    transcripts: [] as string[],
    notices: [] as string[],
  };
  const recorder = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async (): Promise<Blob | null> => clip),
    release: vi.fn(),
  };
  const transcribe = vi.fn(async (_clip: Blob) => " what is on the slide? ");
  const talk = new LiveTalk({
    recorder,
    transcribe,
    onPhase: (p) => log.phases.push(p),
    onTranscript: (t) => log.transcripts.push(t),
    onNotice: (n) => log.notices.push(n),
  });
  return { talk, recorder, transcribe, log };
}

describe("LiveTalk", () => {
  it("lets a note run longer than a question, and still not for ever", async () => {
    vi.useFakeTimers();
    const recorder = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async (): Promise<Blob | null> => clip),
      release: vi.fn(),
    };
    const talk = new LiveTalk({
      recorder,
      transcribe: async () => "note",
      onPhase: () => {},
      onTranscript: () => {},
      onNotice: () => {},
      maxMs: 5 * 60_000,
    });
    await talk.press();
    await vi.advanceTimersByTimeAsync(LIVE_TALK_MAX_MS + 1);
    expect(recorder.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(recorder.stop).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("records while held and hands over the trimmed transcript on release", async () => {
    const { talk, transcribe, log } = setup();
    await talk.press();
    expect(log.phases).toEqual(["starting", "listening"]);
    expect(transcribe).not.toHaveBeenCalled();
    await talk.release();
    expect(transcribe).toHaveBeenCalledWith(clip);
    expect(log.transcripts).toEqual(["what is on the slide?"]);
    expect(log.phases).toEqual(["starting", "listening", "transcribing", "idle"]);
    expect(log.notices).toEqual([]);
  });

  it("closes the mic when the button is released before the mic is ready", async () => {
    const { talk, recorder, transcribe, log } = setup();
    const mic = deferred<void>();
    recorder.start.mockReturnValueOnce(mic.promise);
    const pressing = talk.press();
    await talk.release();
    expect(recorder.release).not.toHaveBeenCalled();
    mic.resolve();
    await pressing;
    expect(recorder.release).toHaveBeenCalledOnce();
    expect(log.phases).toEqual(["starting", "idle"]);
    expect(log.notices).toEqual([expect.stringMatching(/hold the button/i)]);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("closes the mic when the session ends before the mic is ready", async () => {
    const { talk, recorder, log } = setup();
    const mic = deferred<void>();
    recorder.start.mockReturnValueOnce(mic.promise);
    const pressing = talk.press();
    talk.dispose();
    recorder.release.mockClear();
    mic.resolve();
    await pressing;
    // Once more after the mic opened: the call in dispose() came too early.
    expect(recorder.release).toHaveBeenCalledOnce();
    expect(log).toEqual({ phases: ["starting"], transcripts: [], notices: [] });
  });

  it("does not upload a clip when the session ends while it is being closed", async () => {
    const { talk, recorder, transcribe } = setup();
    const stopping = deferred<Blob | null>();
    recorder.stop.mockReturnValueOnce(stopping.promise);
    await talk.press();
    const releasing = talk.release();
    talk.dispose();
    stopping.resolve(clip);
    await releasing;
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("drops a transcript that arrives after the session ended", async () => {
    const { talk, transcribe, log } = setup();
    const asr = deferred<string>();
    transcribe.mockReturnValueOnce(asr.promise);
    await talk.press();
    const releasing = talk.release();
    talk.dispose();
    asr.resolve("save this");
    await releasing;
    expect(log.transcripts).toEqual([]);
    expect(log.notices).toEqual([]);
  });

  it("closes the mic by itself when a press gets stuck", async () => {
    const { talk, recorder, log } = setup();
    await talk.press();
    await vi.advanceTimersByTimeAsync(LIVE_TALK_MAX_MS - 1);
    expect(recorder.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(log.transcripts).toHaveLength(1);
    await talk.release(); // the real button-up, late
    expect(recorder.stop).toHaveBeenCalledOnce();
  });

  it("ignores a second press until the first one is done", async () => {
    const { talk, recorder, transcribe } = setup();
    const asr = deferred<string>();
    transcribe.mockReturnValueOnce(asr.promise);
    await talk.press();
    await talk.press();
    const releasing = talk.release();
    await talk.press();
    expect(recorder.start).toHaveBeenCalledOnce();
    asr.resolve("q");
    await releasing;
    await talk.press();
    expect(recorder.start).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["the mic is denied", (s: ReturnType<typeof setup>) =>
      s.recorder.start.mockRejectedValueOnce(new Error("denied")), /microphone unavailable/i],
    ["the clip is an accidental tap", (s: ReturnType<typeof setup>) =>
      s.recorder.stop.mockResolvedValueOnce(null), /too short/i],
    ["nothing was understood", (s: ReturnType<typeof setup>) =>
      s.transcribe.mockResolvedValueOnce("  "), /didn't catch/i],
    ["transcription fails", (s: ReturnType<typeof setup>) =>
      s.transcribe.mockRejectedValueOnce(new Error("Transcription failed — type")), /transcription failed/i],
  ])("explains and allows another try when %s", async (_name, arrange, message) => {
    const s = setup();
    arrange(s);
    await s.talk.press();
    await s.talk.release();
    expect(s.log.notices).toEqual([expect.stringMatching(message)]);
    expect(s.log.transcripts).toEqual([]);
    expect(s.log.phases.at(-1)).toBe("idle");
    await s.talk.press();
    await s.talk.release();
    expect(s.log.transcripts).toEqual(["what is on the slide?"]);
  });
});

describe("LiveTalk with the real recorder", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("stops the mic track when the session ends during the permission prompt", async () => {
    const track = { stop: vi.fn() };
    const prompt = deferred<unknown>();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => prompt.promise } });
    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state = "inactive";
      start() {
        this.state = "recording";
      }
    }
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const recorder = new PushToTalkRecorder();
    const talk = new LiveTalk({
      recorder,
      transcribe: async () => "",
      onPhase: () => {},
      onTranscript: () => {},
      onNotice: () => {},
    });
    const pressing = talk.press();
    talk.dispose();
    prompt.resolve({ getTracks: () => [track] });
    await pressing;
    expect(track.stop).toHaveBeenCalled();
    expect(recorder.recording).toBe(false);
  });
});

describe("routeTranscript", () => {
  it("sends a spoken question straight away", () => {
    expect(routeTranscript("what is this?", { typed: " ", busy: false })).toEqual({
      send: true,
      text: "what is this?",
    });
  });

  it("appends to typed text and leaves it for review", () => {
    expect(routeTranscript("on the slide?", { typed: "what is ", busy: false })).toEqual({
      send: false,
      text: "what is on the slide?",
    });
  });

  it("does not send while another request is running", () => {
    expect(routeTranscript("q", { typed: "", busy: true })).toEqual({ send: false, text: "q" });
  });

  it("leaves a question longer than the API accepts for review", () => {
    expect(routeTranscript("a".repeat(2000), { typed: "", busy: false }).send).toBe(true);
    expect(routeTranscript("a".repeat(2001), { typed: "", busy: false }).send).toBe(false);
  });
});
