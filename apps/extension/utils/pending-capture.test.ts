import { beforeEach, describe, expect, it, vi } from "vitest";
import { postMoment, DEFAULT_EXTENSION_SETTINGS } from "./api";
import type { CaptureDraft } from "./capture";
import {
  clearPending,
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
