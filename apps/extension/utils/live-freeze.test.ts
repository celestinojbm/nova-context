import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createContextMomentRequestSchema,
  LIVE_LIMITS,
  liveAnswerRequestSchema,
  type LiveAnswerRequest,
} from "@nova/schema";
import { DEFAULT_EXTENSION_SETTINGS, type ExtensionSettings } from "./api";
import { ContextRing, type PromotedContext } from "./context-ring";
import { LIVE_FREEZE_AND_SUMMARY } from "./flags";
import { LiveSession } from "./live";
import { LiveInvocation } from "./live-invocation";
import { saveLiveSessionSummary, type LiveSessionSummary } from "./live-session-summary";
import { RingFreeze } from "./ring-freeze";
import { INSUFFICIENT_CONTEXT_ANSWER } from "./ring-qa";

/** The wiring of ring-freeze.ts and live-session-summary.ts into Live Mode. */

const settings: ExtensionSettings = { ...DEFAULT_EXTENSION_SETTINGS, deviceToken: "t" };
const jpeg = (marker: number) =>
  `data:image/jpeg;base64,${btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, marker))}`;

function fakeEvent<A extends unknown[]>() {
  const listeners = new Set<(...args: A) => void>();
  return {
    addListener: (fn: (...args: A) => void) => void listeners.add(fn),
    removeListener: (fn: (...args: A) => void) => void listeners.delete(fn),
    emit: (...args: A) => listeners.forEach((fn) => fn(...args)),
  };
}

let shown = 0;
let pageText = "";
let sent: LiveAnswerRequest[] = [];
const onRemoved = fakeEvent<[number]>();

beforeEach(() => {
  vi.useFakeTimers();
  shown = 0;
  pageText = "the price is 40 euros";
  sent = [];
  const event = fakeEvent();
  vi.stubGlobal("chrome", {
    tabs: {
      query: async () => [{ id: 1, windowId: 10, url: "https://a.example/watch" }],
      get: async () => ({ id: 1, windowId: 10, active: true, url: "https://a.example/watch" }),
      captureVisibleTab: async () => jpeg(++shown),
      onActivated: event,
      onRemoved,
      onDetached: event,
      onUpdated: event,
    },
    scripting: {
      executeScript: async () => [
        { result: { url: "https://a.example/watch", title: "Demo", main_text: pageText } },
      ],
    },
  });
  let source = "";
  vi.stubGlobal(
    "Image",
    class {
      width = 100;
      height = 100;
      onload: (() => void) | null = null;
      set src(value: string) {
        source = value;
        queueMicrotask(() => this.onload?.());
      }
    },
  );
  vi.stubGlobal("document", {
    createElement: () => ({ getContext: () => ({ drawImage: () => {} }), toDataURL: () => source }),
  });
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return Response.json({ answer: `answer ${sent.length}`, grounding: "grounded", model: null });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sessions = (freezeAndSummary: boolean) =>
  new LiveSession({ freezeAndSummary, clock: () => Date.now() });

async function started(): Promise<LiveSession> {
  const session = sessions(true);
  await session.start();
  return session;
}

/** Every snapshot RingFreeze hands out, with its frame buffers kept aside so
 * zeroing can be checked after the snapshot drops them. */
function watchSnapshots() {
  const held: Array<{ snapshot: PromotedContext; bytes: Uint8Array[] }> = [];
  const freeze = RingFreeze.prototype.freeze;
  const spy = vi.spyOn(RingFreeze.prototype, "freeze").mockImplementation(function (
    this: RingFreeze,
    ring,
    now,
  ) {
    const result = freeze.call(this, ring, now);
    if (result.ok) {
      held.push({ snapshot: result.snapshot, bytes: result.snapshot.frames.map((f) => f.bytes) });
    }
    return result;
  });
  return { held, spy };
}

function expectWiped({ snapshot, bytes }: { snapshot: PromotedContext; bytes: Uint8Array[] }) {
  expect(bytes.length).toBeGreaterThan(0);
  for (const b of bytes) expect([...b].every((x) => x === 0)).toBe(true);
  expect(snapshot.frames).toEqual([]);
  expect(snapshot.purged).toBe(true);
}

describe("flag off", () => {
  it("is off unless the build turns it on", () => {
    expect(LIVE_FREEZE_AND_SUMMARY).toBe(false);
    expect(new LiveSession().freezeAndSummary).toBe(false);
  });

  it("creates no ring, freezes nothing and returns no summary", async () => {
    const pushed = vi.spyOn(ContextRing.prototype, "pushFrame");
    const { spy } = watchSnapshots();
    const session = sessions(false);
    await session.start();
    expect(await session.invoke()).toBeNull();
    await session.ask(settings, "what is the price?");
    session.buildSaveRequest("", null);
    session.dismiss();
    expect(session.state()).not.toHaveProperty("frozenAt");
    expect(session.end("manual")).toBeNull();
    expect(session.active).toBe(false);
    expect(pushed).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
  });

  it("hands no summary to the cap handler", async () => {
    const session = sessions(false);
    const ends: unknown[] = [];
    session.onExpired = (summary) => ends.push(summary);
    await session.start();
    await vi.advanceTimersByTimeAsync(LIVE_LIMITS.sessionMaxMs);
    expect(ends).toEqual([null]);
  });
});

describe("freeze on invocation", () => {
  it("the question and save-this read the same snapshot while the tab moves on", async () => {
    const { held } = watchSnapshots();
    const session = await started();
    // The ring keeps one frame per second.
    await vi.advanceTimersByTimeAsync(1_000);
    await session.ask(settings, "what is the price?");
    const atFreeze = sent[0]!.context.frames;
    // ring-qa.ts: with no transcript, only the newest frame of the snapshot.
    expect(atFreeze).toEqual([jpeg(2)]);

    pageText = "a completely different page";
    await vi.advanceTimersByTimeAsync(20_000);
    await session.ask(settings, "and the currency?");
    expect(sent[1]!.context.frames).toEqual(atFreeze);
    expect(sent[1]!.context.text_snippets).toEqual(sent[0]!.context.text_snippets);
    expect(sent[1]!.context.text_snippets.at(-1)).toBe("the price is 40 euros");
    expect(sent[1]!.context.recent_qa).toHaveLength(1);
    for (const body of sent) expect(liveAnswerRequestSchema.safeParse(body).success).toBe(true);

    const save = session.buildSaveRequest("", null);
    expect(createContextMomentRequestSchema.safeParse(save).success).toBe(true);
    expect(save.payload?.screenshot_data_url).toBe(jpeg(2));
    expect(save.payload?.dom_extract?.main_text).toBe("the price is 40 euros");
    expect(save.extracted_text).toBe("Demo. the price is 40 euros");
    expect(save.payload?.live_session).toMatchObject({ frame_count: 2 });
    expect(save.intent_text).toBe('Save this moment. Context: asked "and the currency?"');
    expect(held).toHaveLength(1);
  });

  it("rejects a second freeze while a snapshot is held (already_frozen)", async () => {
    const { spy } = watchSnapshots();
    const invocation = new LiveInvocation(() => Date.now());
    const page = { url: undefined, title: "A", viewport: undefined, snippets: ["x"], latestText: "x" };
    invocation.addFrame(jpeg(1), {});
    expect(invocation.freeze(page)).toBe(1);
    invocation.addFrame(jpeg(2), {});
    expect(invocation.freeze({ ...page, latestText: "y" })).toBeNull();
    expect(spy.mock.results[1]!.value).toEqual({ ok: false, reason: "already_frozen" });
    expect(invocation.saveRequest("note", null, []).payload?.dom_extract?.main_text).toBe("x");
  });

  it("a second invocation of the session keeps the first snapshot", async () => {
    const session = await started();
    expect(await session.invoke()).toBe(1);
    const at = session.state()!.frozenAt;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await session.invoke()).toBeNull();
    expect(session.state()!.frozenAt).toBe(at);
  });

  it("a save that arrives while the press is still freezing reads that freeze", async () => {
    const { held } = watchSnapshots();
    const session = await started();
    const press = session.invoke();
    const save = session.invoke().then(() => session.buildSaveRequest("", null));
    expect(await press).toBe(1);
    expect((await save).payload?.screenshot_data_url).toBe(jpeg(2));
    expect(held).toHaveLength(1);
  });

  it("dismiss zeroes the bytes and lets the next invocation freeze afresh", async () => {
    const { held } = watchSnapshots();
    const session = await started();
    await session.invoke();
    expect([...held[0]!.bytes[0]!].some((x) => x !== 0)).toBe(true);
    session.dismiss();
    expectWiped(held[0]!);
    expect(session.state()!.frozenAt).toBeNull();

    await session.ask(settings, "what now?");
    expect(sent[0]!.context.frames).toEqual([jpeg(3)]);
  });

  it("a stale cancel does not release a later snapshot", async () => {
    const session = await started();
    const first = await session.invoke();
    session.dismiss();
    await session.invoke();
    session.dismiss(first!);
    expect(session.state()!.frozenAt).not.toBeNull();
  });

  it("saving confirms the invocation: the snapshot is released, the request keeps its copy", async () => {
    const { held } = watchSnapshots();
    const session = await started();
    await session.invoke();
    const save = session.buildSaveRequest("keep it", null);
    expectWiped(held[0]!);
    expect(session.state()!.frozenAt).toBeNull();
    expect(save.payload?.screenshot_data_url).toBe(jpeg(2));
    expect(save.intent_text).toBe("keep it");
  });

  it.each<[string, (session: LiveSession) => unknown, string]>([
    ["the End button", (s) => s.end("manual"), "session_end"],
    ["Nova forget", (s) => s.end("panic"), "panic"],
    ["the panel closing", (s) => s.stop(), "surface_close"],
    ["its tab closing", () => onRemoved.emit(1), "surface_close"],
    ["the 30-minute cap", () => vi.advanceTimersByTimeAsync(LIVE_LIMITS.sessionMaxMs), "session_cap"],
  ])("releases the snapshot and purges the ring on %s", async (_name, finish, reason) => {
    const { held } = watchSnapshots();
    const discard = vi.spyOn(RingFreeze.prototype, "discard");
    const purge = vi.spyOn(ContextRing.prototype, "purge");
    const session = await started();
    await session.invoke();
    await finish(session);
    expect(session.active).toBe(false);
    expectWiped(held[0]!);
    expect(discard).toHaveBeenCalledWith(reason);
    // The ring may have purged itself at the cap first; either way it says why.
    expect(purge.mock.calls[0]![0]).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("freezes nothing when the session ends while the invocation is sampling", async () => {
    const { spy } = watchSnapshots();
    const session = await started();
    const press = session.invoke();
    session.stop();
    expect(await press).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("a stricter screenshot setting drops the snapshot and every earlier frame", async () => {
    const { held } = watchSnapshots();
    const session = await started();
    await session.invoke();
    session.setCaptureMode("text_only");
    expectWiped(held[0]!);
    await session.ask(settings, "what is the price?");
    expect(sent[0]!.context.frames).toEqual([]);
    expect(sent[0]!.context.text_snippets).toEqual(["the price is 40 euros"]);
    const save = session.buildSaveRequest("", null);
    expect(save.payload?.screenshot_data_url).toBeUndefined();
    expect(save.payload?.dom_extract?.main_text).toBe("the price is 40 euros");
    expect(save.payload?.live_session).toMatchObject({ frame_count: 0 });
    expect(createContextMomentRequestSchema.safeParse(save).success).toBe(true);
  });

  it("sends nothing and holds nothing when there is no context at all", async () => {
    const session = await started();
    session.setCaptureMode("text_only");
    pageText = "";
    session.stop();
    await session.start();
    await expect(session.ask(settings, "what is the price?")).rejects.toThrow(
      INSUFFICIENT_CONTEXT_ANSWER,
    );
    expect(sent).toEqual([]);
    expect(session.state()!.frozenAt).toBeNull();
  });
});

describe("session summary", () => {
  async function used(): Promise<LiveSession> {
    const session = await started();
    await session.ask(settings, "what is the price?");
    session.buildSaveRequest("", null);
    await vi.advanceTimersByTimeAsync(60_000);
    return session;
  }

  it("after the End button: aggregates, page, and an explicit save", async () => {
    const summary = (await used()).end("manual")!;
    expect(summary).toEqual({
      durationMs: 60_000,
      endReason: "manual",
      // First sample, the invocation's, and one every 5 s for a minute.
      counters: { frames: 14, transcriptSegments: 0, questionsAnswered: 1, promotions: 1 },
      page: { app: "browser", url: "https://a.example/watch", title: "Demo" },
      bufferPurged: true,
      reconstructable: false,
      saveOffered: true,
    });
    expect(JSON.stringify(summary)).not.toContain("40 euros");
    expect(saveLiveSessionSummary(summary, { confirmed: false })).toEqual({
      ok: false,
      reason: "not_confirmed",
    });
    expect(saveLiveSessionSummary(summary, { confirmed: true }).ok).toBe(true);
  });

  it("after the 30-minute cap, through onExpired", async () => {
    const ends: Array<LiveSessionSummary | null> = [];
    const session = await started();
    session.onExpired = (summary) => ends.push(summary);
    await vi.advanceTimersByTimeAsync(LIVE_LIMITS.sessionMaxMs);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      endReason: "limit",
      durationMs: LIVE_LIMITS.sessionMaxMs,
      saveOffered: true,
    });
  });

  it("after Nova forget there is nothing to save and no page", async () => {
    const summary = (await used()).end("panic")!;
    expect(summary).toMatchObject({ endReason: "panic", saveOffered: false, page: null });
    expect(saveLiveSessionSummary(summary, { confirmed: true })).toEqual({
      ok: false,
      reason: "panic",
    });
  });

  it("is not built when the session was not ended explicitly", async () => {
    const session = await started();
    const lost: string[] = [];
    session.onSurfaceLost = (reason) => lost.push(reason);
    onRemoved.emit(1);
    expect(lost).toEqual(["tab_closed"]);
    expect(session.end("manual")).toBeNull();
  });
});
