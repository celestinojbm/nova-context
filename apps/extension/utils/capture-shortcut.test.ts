import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import config from "../wxt.config";
import { captureActiveTab } from "./capture";
import {
  assignedCaptureShortcut,
  CAPTURE_COMMAND,
  CAPTURE_REQUEST_KEY,
  CAPTURE_REQUEST_TTL_MS,
  decideShortcut,
  registerCaptureShortcut,
  watchCaptureRequests,
  type CaptureRequest,
  type ShortcutContext,
} from "./capture-shortcut";

const NOW = 1_000_000;
const request = (over: Partial<CaptureRequest> = {}): CaptureRequest => ({
  id: "r1",
  windowId: 1,
  tabId: 7,
  requestedAt: NOW,
  ...over,
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => vi.unstubAllGlobals());

describe("manifest", () => {
  const manifest = config.manifest as chrome.runtime.ManifestV3;

  it("declares the command the background listens for, with a default key", () => {
    expect(manifest.commands?.[CAPTURE_COMMAND]?.suggested_key).toEqual({
      default: "Alt+Shift+S",
    });
  });

  it("adds no permission: host access still comes from activeTab only", () => {
    expect(manifest.permissions).toEqual(["activeTab", "scripting", "storage", "sidePanel"]);
    expect(manifest.host_permissions).toBeUndefined();
  });
});

describe("decideShortcut", () => {
  const ctx = (over: Partial<ShortcutContext> = {}): ShortcutContext => ({
    consented: true,
    connected: true,
    state: "idle",
    now: NOW,
    ...over,
  });

  it("captures from the idle panel", () => {
    expect(decideShortcut(request(), ctx())).toEqual({ kind: "capture" });
  });

  it("waits while consent or settings load", () => {
    expect(decideShortcut(request(), ctx({ consented: null })).kind).toBe("wait");
    expect(decideShortcut(request(), ctx({ connected: null })).kind).toBe("wait");
  });

  it("never captures without consent or account, nor keeps the request for later", () => {
    expect(decideShortcut(request(), ctx({ consented: false })).kind).toBe("drop");
    expect(decideShortcut(request(), ctx({ connected: false })).kind).toBe("drop");
    // Known to be blocked by one, the other still loading: do not wait.
    expect(decideShortcut(request(), ctx({ consented: false, connected: null })).kind).toBe("drop");
  });

  it("does not replace a draft or interrupt a live session, and says why", () => {
    for (const state of ["confirm", "live"] as const) {
      expect(decideShortcut(request(), ctx({ state }))).toEqual({
        kind: "drop",
        notice: expect.any(String),
      });
    }
  });

  it("ignores a repeated press while busy", () => {
    for (const state of ["capturing", "submitting"] as const) {
      expect(decideShortcut(request(), ctx({ state }))).toEqual({ kind: "drop", notice: null });
    }
  });

  it("drops a stale request, or one from the future after a clock change", () => {
    const at = (now: number) => decideShortcut(request(), ctx({ now })).kind;
    expect(at(NOW + CAPTURE_REQUEST_TTL_MS)).toBe("capture");
    expect(at(NOW + CAPTURE_REQUEST_TTL_MS + 1)).toBe("drop");
    expect(at(NOW - 1)).toBe("drop");
  });
});

describe("hand-off from the background to the panel", () => {
  let stored: Record<string, unknown>;
  let listeners: Set<(changes: Record<string, unknown>, area: string) => void>;
  let onCommand: (command: string, tab?: { id?: number; windowId: number }) => void;
  let calls: string[];
  let openPanel: () => Promise<void>;

  beforeEach(() => {
    stored = {};
    listeners = new Set();
    calls = [];
    openPanel = async () => undefined;
    vi.stubGlobal("chrome", {
      commands: {
        onCommand: { addListener: (fn: typeof onCommand) => (onCommand = fn) },
        getAll: async () => [
          { name: "_execute_action", shortcut: "Ctrl+B" },
          { name: CAPTURE_COMMAND, shortcut: "Alt+Shift+S" },
        ],
      },
      sidePanel: {
        open: ({ windowId }: { windowId: number }) => {
          calls.push(`open:${windowId}`);
          return openPanel();
        },
      },
      windows: { getCurrent: async () => ({ id: 1 }) },
      storage: {
        session: {
          get: async (key: string) => (key in stored ? { [key]: stored[key] } : {}),
          set: async (items: Record<string, unknown>) => {
            calls.push("set");
            Object.assign(stored, items);
            for (const [key, newValue] of Object.entries(items)) {
              for (const fn of listeners) fn({ [key]: { newValue } }, "session");
            }
          },
          remove: async (key: string) => {
            delete stored[key];
            for (const fn of listeners) fn({ [key]: {} }, "session");
          },
        },
        onChanged: {
          addListener: (fn: never) => listeners.add(fn),
          removeListener: (fn: never) => listeners.delete(fn),
        },
      },
    });
    registerCaptureShortcut();
  });

  it("opens the panel inside the gesture, before anything else", () => {
    onCommand(CAPTURE_COMMAND, { id: 7, windowId: 1 });
    // Checked synchronously: an await before open() would lose the gesture.
    expect(calls).toEqual(["open:1", "set"]);
  });

  it("stores ids and a time, never the page", () => {
    onCommand(CAPTURE_COMMAND, { id: 7, windowId: 1, url: "https://secret.example" } as never);
    expect(Object.keys(stored[CAPTURE_REQUEST_KEY] as object).sort()).toEqual([
      "id",
      "requestedAt",
      "tabId",
      "windowId",
    ]);
  });

  it("ignores other commands and a press without a tab", () => {
    onCommand("something-else", { id: 7, windowId: 1 });
    onCommand(CAPTURE_COMMAND, undefined);
    expect(calls).toEqual([]);
  });

  it("delivers a request made before the panel existed, once", async () => {
    onCommand(CAPTURE_COMMAND, { id: 7, windowId: 1 });
    const seen: CaptureRequest[] = [];
    watchCaptureRequests((r) => seen.push(r));
    await flush();
    expect(seen).toMatchObject([{ windowId: 1, tabId: 7 }]);
    expect(stored).toEqual({});
    // Reopening the panel must not capture again.
    watchCaptureRequests((r) => seen.push(r));
    await flush();
    expect(seen).toHaveLength(1);
  });

  it("delivers every press to a panel that is already open", async () => {
    const seen: CaptureRequest[] = [];
    watchCaptureRequests((r) => seen.push(r));
    await flush();
    onCommand(CAPTURE_COMMAND, { id: 7, windowId: 1 });
    await flush();
    onCommand(CAPTURE_COMMAND, { id: 8, windowId: 1 });
    await flush();
    expect(seen.map((r) => r.tabId)).toEqual([7, 8]);
  });

  it("delivers once when the press lands between subscribing and the first read", async () => {
    const seen: CaptureRequest[] = [];
    watchCaptureRequests((r) => seen.push(r));
    onCommand(CAPTURE_COMMAND, { id: 7, windowId: 1 }); // same tick: event AND read see it
    await flush();
    expect(seen).toHaveLength(1);
  });

  it("leaves another window's request for that window's panel", async () => {
    const seen: CaptureRequest[] = [];
    watchCaptureRequests((r) => seen.push(r));
    onCommand(CAPTURE_COMMAND, { id: 9, windowId: 2 });
    await flush();
    expect(seen).toEqual([]);
    expect(stored).toHaveProperty(CAPTURE_REQUEST_KEY);
  });

  it("stops after unsubscribing and ignores a malformed value", async () => {
    const seen: CaptureRequest[] = [];
    const stop = watchCaptureRequests((r) => seen.push(r));
    await chrome.storage.session.set({ [CAPTURE_REQUEST_KEY]: { id: "x" } });
    await flush();
    stop();
    onCommand(CAPTURE_COMMAND, { id: 7, windowId: 1 });
    await flush();
    expect(seen).toEqual([]);
  });

  it("reports the assigned key, or none", async () => {
    expect(await assignedCaptureShortcut()).toBe("Alt+Shift+S");
    chrome.commands.getAll = (async () => [{ name: CAPTURE_COMMAND }]) as never;
    expect(await assignedCaptureShortcut()).toBe("");
  });
});

describe("captureActiveTab with the tab of the gesture", () => {
  it("captures nothing if the user has moved to another tab", async () => {
    const executeScript = vi.fn(async () => [{ result: { url: "u", title: "t", main_text: "" } }]);
    vi.stubGlobal("chrome", {
      tabs: { query: async () => [{ id: 8, windowId: 1 }] },
      scripting: { executeScript },
    });
    await expect(captureActiveTab("text_only", 7)).rejects.toThrow(/switched tabs/);
    expect(executeScript).not.toHaveBeenCalled();
    await expect(captureActiveTab("text_only", 8)).resolves.toMatchObject({ page: { title: "t" } });
    await expect(captureActiveTab("text_only")).resolves.toBeTruthy(); // the button
  });

  it("drops the screenshot if the user switches tabs while the page is being read", async () => {
    let activeTab = 7;
    const captureVisibleTab = vi.fn(async () => `data:image/jpeg;base64,tab${activeTab}`);
    vi.stubGlobal("chrome", {
      tabs: { query: async () => [{ id: activeTab, windowId: 1 }], captureVisibleTab },
      scripting: {
        executeScript: async () => {
          activeTab = 8;
          return [{ result: { url: "u", title: "t", main_text: "" } }];
        },
      },
    });
    const image = vi.fn(); // reaching the image pipeline = the wrong tab was kept
    vi.stubGlobal("Image", image);
    const draft = await captureActiveTab("full", 7);
    expect(draft).toMatchObject({ page: { title: "t" }, screenshotDataUrl: null });
    expect(captureVisibleTab).toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });
});
