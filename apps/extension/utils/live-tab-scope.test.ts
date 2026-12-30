import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EXTENSION_SETTINGS, type ExtensionSettings } from "./api";
import { captureActiveTab, NO_TAB_ACCESS_HINT } from "./capture";
import { LiveSession, type SurfaceLostReason } from "./live";

/**
 * The live buffer is scoped to the tab the session started on
 * (docs/CONTEXT_BUFFER.md §3.1) and dies with that surface (§6).
 */
const settings: ExtensionSettings = { ...DEFAULT_EXTENSION_SETTINGS, deviceToken: "t" };
const SESSION_TAB = 1;
const OTHER_TAB = 2;

function fakeEvent<A extends unknown[]>() {
  const listeners = new Set<(...args: A) => void>();
  return {
    listeners,
    addListener: (fn: (...args: A) => void) => void listeners.add(fn),
    removeListener: (fn: (...args: A) => void) => void listeners.delete(fn),
    emit: (...args: A) => listeners.forEach((fn) => fn(...args)),
  };
}

/** A window with two tabs. Like activeTab, only the session tab is readable. */
function fakeBrowser() {
  const browser = {
    activeTab: SESSION_TAB,
    windowId: 10,
    url: "https://a.example/watch",
    /** false once activeTab is gone (cross-origin navigation, no click yet). */
    readable: true,
    capturable: true,
    /** Runs while captureVisibleTab is in progress. */
    duringCapture: null as (() => void) | null,
    events: {
      onActivated: fakeEvent<[{ tabId: number; windowId: number }]>(),
      onRemoved: fakeEvent<[number]>(),
      onDetached: fakeEvent<[number]>(),
      onUpdated: fakeEvent<[number, { status?: string }]>(),
    },
    switchTo(tabId: number) {
      browser.activeTab = tabId;
      browser.events.onActivated.emit({ tabId, windowId: 10 });
    },
  };
  // Like Chrome: `url` is only there while the extension has access to the tab.
  const visibleUrl = (id: number) =>
    id === SESSION_TAB && browser.readable ? browser.url : undefined;
  vi.stubGlobal("chrome", {
    tabs: {
      ...browser.events,
      query: async () => [{ id: browser.activeTab, windowId: 10, url: visibleUrl(browser.activeTab) }],
      get: async (id: number) => ({
        id,
        windowId: browser.windowId,
        active: browser.activeTab === id,
        url: visibleUrl(id),
      }),
      captureVisibleTab: async () => {
        if (!browser.capturable) throw new Error("no activeTab");
        const shown = browser.activeTab;
        browser.duringCapture?.();
        return `data:image/jpeg;base64,tab${shown}`;
      },
    },
    scripting: {
      executeScript: async () => {
        if (!browser.readable) throw new Error("Cannot access contents of the page");
        return [{ result: { url: browser.url, title: "A", main_text: "session tab text" } }];
      },
    },
  });
  return browser;
}

/** captureVisibleTab data URLs go through downscaleDataUrl: pass them through. */
function stubImagePipeline() {
  vi.stubGlobal(
    "Image",
    class {
      width = 100;
      height = 100;
      onload: (() => void) | null = null;
      set src(value: string) {
        canvasSource = value;
        queueMicrotask(() => this.onload?.());
      }
    },
  );
  vi.stubGlobal("document", {
    createElement: () => {
      const context = { filter: "", drawImage: () => {} };
      return {
        getContext: () => context,
        toDataURL: () => canvasSource + (context.filter ? "+blurred" : ""),
      };
    },
  });
}
let canvasSource = "";

describe("LiveSession tab scope", () => {
  let browser: ReturnType<typeof fakeBrowser>;
  let session: LiveSession;
  let lost: SurfaceLostReason[];
  let sent: string[][];

  beforeEach(() => {
    vi.useFakeTimers();
    browser = fakeBrowser();
    stubImagePipeline();
    sent = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(init.body as string).context.frames);
      return Response.json({ answer: "ok", grounding: "grounded", model: null });
    });
    lost = [];
    session = new LiveSession();
    session.onSurfaceLost = (reason) => lost.push(reason);
  });

  afterEach(() => {
    session.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const frames = () => session.state()!.frames;
  const nextFrameTick = () => vi.advanceTimersByTimeAsync(5_000);

  it("a stricter privacy setting applies at once, also to what was already buffered", async () => {
    await session.start();
    session.setCaptureMode("blurred");
    expect(frames()).toBe(0);
    await session.ask(settings, "what is on screen?");
    expect(sent.at(-1)).toEqual(["data:image/jpeg;base64,tab1+blurred"]);

    session.setCaptureMode("text_only");
    await nextFrameTick();
    await session.ask(settings, "and now?");
    expect(sent.at(-1)).toEqual([]);
    expect(session.buildSaveRequest("", null).payload?.screenshot_data_url).toBeUndefined();
    expect(session.state()!.texts).toBe(1);
  });

  it("a frame taken under the old setting does not slip in after the change", async () => {
    await session.start();
    browser.duringCapture = () => session.setCaptureMode("blurred");
    await nextFrameTick();
    expect(frames()).toBe(0);
  });

  it("a looser setting keeps what there is", async () => {
    session.setCaptureMode("blurred");
    await session.start();
    session.setCaptureMode("full");
    expect(frames()).toBe(1);
  });

  it("never samples another tab, and resumes on return", async () => {
    expect(await session.start()).toBe(true);
    expect(frames()).toBe(1);

    browser.switchTo(OTHER_TAB);
    await nextFrameTick();
    await nextFrameTick();
    expect(frames()).toBe(1);
    expect(session.state()!.lastError).toMatch(/only observes the tab/);

    await session.ask(settings, "what is on screen?");
    session.buildSaveRequest("", null);
    expect(sent).toEqual([["data:image/jpeg;base64,tab1"]]);

    browser.switchTo(SESSION_TAB);
    await nextFrameTick();
    expect(frames()).toBe(2);
    expect(session.state()!.lastError).toBeNull();
  });

  it.each([
    ["switches away", [OTHER_TAB]],
    ["switches away and back", [OTHER_TAB, SESSION_TAB]],
  ])("drops a frame when the user %s while it is being captured", async (_name, switches) => {
    await session.start();
    browser.duringCapture = () => switches.forEach((tab) => browser.switchTo(tab));
    await nextFrameTick();
    expect(frames()).toBe(1);
  });

  it("ignores tab switches in other windows", async () => {
    await session.start();
    browser.duringCapture = () =>
      browser.events.onActivated.emit({ tabId: 99, windowId: 11 });
    await nextFrameTick();
    expect(frames()).toBe(2);
  });

  it.each<[SurfaceLostReason, () => void]>([
    ["tab_closed", () => browser.events.onRemoved.emit(SESSION_TAB)],
    ["tab_moved", () => browser.events.onDetached.emit(SESSION_TAB)],
    [
      "navigated",
      () => {
        browser.url = "https://b.example/";
        browser.events.onUpdated.emit(SESSION_TAB, { status: "complete" });
      },
    ],
    [
      "navigated",
      () => {
        browser.readable = false;
        browser.events.onUpdated.emit(SESSION_TAB, { status: "complete" });
      },
    ],
  ])("purges the buffer on %s", async (reason, trigger) => {
    await session.start();
    trigger();
    await vi.advanceTimersByTimeAsync(0);
    expect(lost).toEqual([reason]);
    expect(session.active).toBe(false);
    expect(session.state()).toBeNull();
    for (const event of Object.values(browser.events)) {
      expect(event.listeners.size).toBe(0);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  // The new page is still loading (no `complete` yet) and the user already
  // clicked Nova on it, so it can be photographed.
  it("ends instead of sending a frame of a site the tab navigated to", async () => {
    await session.start();
    browser.url = "https://b.example/";
    await expect(session.ask(settings, "q")).rejects.toThrow(/ended before/);
    expect(lost).toEqual(["navigated"]);
    expect(sent).toEqual([]);
  });

  it.each([
    ["access was revoked", () => void (browser.readable = false)],
    ["another site is granted", () => void (browser.url = "https://b.example/")],
  ])("drops a frame when the tab navigates while it is captured: %s", async (_name, navigate) => {
    await session.start();
    browser.duringCapture = navigate;
    await session.ask(settings, "q").catch(() => {});
    expect(session.state()?.frames ?? 1).toBe(1);
    expect(sent.flat()).toHaveLength(sent.length); // never more than the first frame
  });

  it("keeps the session on same-origin navigation and on events for other tabs", async () => {
    await session.start();
    browser.url = "https://a.example/next";
    browser.events.onUpdated.emit(SESSION_TAB, { status: "complete" });
    browser.events.onRemoved.emit(OTHER_TAB);
    browser.events.onDetached.emit(OTHER_TAB);
    await vi.advanceTimersByTimeAsync(0);
    expect(lost).toEqual([]);
    expect(session.active).toBe(true);
    expect(session.state()!.page.url).toBe("https://a.example/next");
  });

  it("does not leave timers behind when the tab closes during start", async () => {
    const starting = session.start();
    await Promise.resolve();
    browser.events.onRemoved.emit(SESSION_TAB);
    // false: the panel must not log a session that never ran as started.
    expect(await starting).toBe(false);
    expect(session.active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not send a question if the tab closes while its frame is captured", async () => {
    await session.start();
    browser.duringCapture = () => browser.events.onRemoved.emit(SESSION_TAB);
    await expect(session.ask(settings, "q")).rejects.toThrow(/ended before/);
    expect(sent).toEqual([]);
  });

  it("refuses to start on a tab it cannot observe, instead of showing LIVE", async () => {
    browser.readable = false;
    browser.capturable = false;
    await expect(session.start()).rejects.toThrow(NO_TAB_ACCESS_HINT);
    expect(session.active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("instant capture keeps the screenshot of its own tab and drops another tab's", async () => {
    expect((await captureActiveTab()).screenshotDataUrl).toBe("data:image/jpeg;base64,tab1");
    browser.duringCapture = () => browser.switchTo(OTHER_TAB);
    const draft = await captureActiveTab();
    expect(draft.page.main_text).toBe("session tab text");
    expect(draft.screenshotDataUrl).toBeNull();
  });

  it("tells instant capture how to grant access, instead of Chrome's raw error", async () => {
    browser.readable = false;
    await expect(captureActiveTab()).rejects.toThrow(NO_TAB_ACCESS_HINT);
  });
});
