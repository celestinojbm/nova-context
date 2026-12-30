import { beforeEach, describe, expect, it, vi } from "vitest";
import { postMoment, DEFAULT_EXTENSION_SETTINGS } from "./api";
import type { CaptureDraft } from "./capture";
import {
  clearPending,
  complyWithMode,
  keepPending,
  loadPending,
  newPending,
  parsePending,
  readyToSend,
  suggestProject,
} from "./pending-capture";

const draft = {
  page: { url: "https://example.com", title: "Ñandú 😀", main_text: "línea 1\nlínea 2" },
  screenshotDataUrl: null,
} as unknown as CaptureDraft;

let stored: Record<string, unknown>;
let windowId: number;
let set: ReturnType<typeof vi.fn>;

beforeEach(() => {
  stored = {};
  windowId = 1;
  set = vi.fn(async (v: Record<string, unknown>) => void Object.assign(stored, structuredClone(v)));
  vi.stubGlobal("chrome", {
    windows: { getCurrent: async () => ({ id: windowId }) },
    storage: {
      session: {
        set,
        get: async (k: string) => ({ [k]: stored[k] }),
        remove: async (k: string) => void delete stored[k],
      },
      local: { set: async () => undefined },
    },
  });
});

describe("a privacy setting changed with a capture on screen", () => {
  const blur = async (url: string) => `${url}+blurred`;
  const shot = (mode?: "full" | "blurred" | "text_only") =>
    newPending({ ...draft, screenshotDataUrl: "img", ...(mode ? { captureMode: mode } : {}) });

  it("blurs or drops the image already taken, and never the other way round", async () => {
    expect((await complyWithMode(shot("full"), "blurred", blur)).draft.screenshotDataUrl).toBe("img+blurred");
    expect((await complyWithMode(shot("blurred"), "text_only", blur)).draft.screenshotDataUrl).toBeNull();
    expect((await complyWithMode(shot(), "text_only", blur)).draft.screenshotDataUrl).toBeNull();
    for (const [taken, now] of [["full", "full"], ["blurred", "full"], ["text_only", "blurred"]] as const) {
      const p = shot(taken);
      expect(await complyWithMode(p, now, blur)).toBe(p);
    }
  });

  it("is not blurred twice, and is dropped if it cannot be blurred", async () => {
    const once = await complyWithMode(shot("full"), "blurred", blur);
    expect(await complyWithMode(once, "blurred", blur)).toBe(once);
    const failed = await complyWithMode(shot("full"), "blurred", async () => {
      throw new Error("decode failed");
    });
    expect(failed.draft.screenshotDataUrl).toBeNull();
  });

  it("gets a new key if it was sent before: Nova may hold the one with the image", async () => {
    const fresh = shot("full");
    expect((await complyWithMode(fresh, "text_only", blur)).key).toBe(fresh.key);
    const tried = readyToSend(fresh);
    const next = await complyWithMode(tried, "text_only", blur);
    expect(next.key).not.toBe(tried.key);
    expect(readyToSend(next).key).toBe(next.key);
  });
});

describe("a capture not saved yet", () => {
  it("comes back whole after the panel closes, with its note, project and key", async () => {
    const p = { ...newPending(draft), intent: "por qué importa", projectId: "p1", transcripts: ["por que importa", ""] };
    expect(await keepPending(p)).toBe(true);
    expect(await loadPending()).toEqual(p);
  });

  it("is never brought back once it was saved, even if a write was still running", async () => {
    let release = () => {};
    set.mockImplementationOnce(async (v: Record<string, unknown>) => {
      await new Promise<void>((r) => (release = r));
      Object.assign(stored, v);
    });
    const slow = keepPending(newPending(draft));
    const cleared = clearPending();
    await vi.waitFor(() => expect(set).toHaveBeenCalled());
    release();
    await Promise.all([slow, cleared]);
    expect(await loadPending()).toBeNull();
  });

  it("belongs to its own window", async () => {
    await keepPending(newPending(draft));
    windowId = 2;
    expect(await loadPending()).toBeNull();
  });

  it("says so when the browser refuses to keep it, and still works afterwards", async () => {
    set.mockRejectedValueOnce(new Error("QUOTA_BYTES quota exceeded"));
    expect(await keepPending(newPending(draft))).toBe(false);
    expect(await keepPending(newPending(draft))).toBe(true);
  });

  it("reads a capture kept before dictation was recorded", () => {
    const { transcripts: _, ...old } = newPending(draft);
    expect(parsePending(old)).toEqual({ ...old, transcripts: [] });
  });

  it("ignores a malformed value", () => {
    for (const v of [undefined, null, 3, {}, { key: "k" }, { key: "k", draft: {} }]) {
      expect(parsePending(v)).toBeNull();
    }
  });
});

describe("retrying", () => {
  it("keeps the key while nothing changed, so it is stored once", () => {
    const first = readyToSend({ ...newPending(draft), intent: "a" });
    expect(readyToSend(first).key).toBe(first.key);
  });

  it("takes a new key when the note or project changed, so the new text is not dropped", () => {
    const first = readyToSend({ ...newPending(draft), intent: "a" });
    const note = readyToSend({ ...first, intent: "a, corregido" });
    expect(note.key).not.toBe(first.key);
    expect(readyToSend({ ...note, projectId: "p2" }).key).not.toBe(note.key);
  });

  it("keeps the key when Nova's project suggestion arrives after the send", () => {
    // Pressing Save takes the focus off the note, which asks for a suggestion;
    // its answer comes back while the capture is on its way, or already lost.
    const first = readyToSend({ ...newPending(draft), intent: "a" });
    const later = { ...first, ...suggestProject(first, "p1") };
    expect(later.projectId).toBe("");
    expect(readyToSend(later).key).toBe(first.key);
  });

  it("preselects the suggested project before the first send, never over the user's choice", () => {
    const fresh = newPending(draft);
    expect(suggestProject(fresh, "p1")).toEqual({ projectId: "p1" });
    expect(suggestProject({ ...fresh, projectId: "p2" }, "p1")).toEqual({});
  });

  it("sends the key as Idempotency-Key", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const settings = { ...DEFAULT_EXTENSION_SETTINGS, deviceToken: "t" };
    await postMoment(settings, { source_mode: "instant_capture" }, "k-1");
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.headers).toMatchObject({ "idempotency-key": "k-1" });
  });
});
