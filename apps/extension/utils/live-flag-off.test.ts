import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_LIMITS } from "@nova/schema";
import { DEFAULT_EXTENSION_SETTINGS, type ExtensionSettings } from "./api";
import { LiveSession } from "./live";

/**
 * Live Mode as it ships, with every build flag off. The expected values are
 * literals, and this file uses only the API LiveSession already had before
 * the freeze/summary wiring, so it passes unchanged against that code too.
 */

const settings: ExtensionSettings = { ...DEFAULT_EXTENSION_SETTINGS, deviceToken: "t" };
const WALL0 = Date.UTC(2026, 11, 30, 12, 0, 0);
const iso = (ms: number) => new Date(WALL0 + ms).toISOString();
/** JPEG magic plus a marker byte, so each capture is distinct. */
const jpeg = (marker: number) =>
  `data:image/jpeg;base64,${btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, marker))}`;

let shown = 0;
let pageText = "";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(WALL0);
  shown = 0;
  pageText = "first text";
  const event = { addListener: () => {}, removeListener: () => {} };
  vi.stubGlobal("chrome", {
    tabs: {
      query: async () => [{ id: 1, windowId: 10, url: "https://a.example/watch" }],
      get: async () => ({ id: 1, windowId: 10, active: true, url: "https://a.example/watch" }),
      captureVisibleTab: async () => jpeg(++shown),
      onActivated: event,
      onRemoved: event,
      onDetached: event,
      onUpdated: event,
    },
    scripting: {
      executeScript: async () => [
        {
          result: {
            url: "https://a.example/watch",
            title: "Demo",
            main_text: pageText,
            viewport: { w: 800, h: 600 },
          },
        },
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
    createElement: () => ({
      getContext: () => ({ drawImage: () => {} }),
      toDataURL: () => source,
    }),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Live Mode with the flags off", () => {
  it("asks from the live buffer, saves from it, and ends without a trace", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe(`${settings.apiUrl}/v1/live/answers`);
      bodies.push(JSON.parse(init.body as string));
      return Response.json({ answer: `answer ${bodies.length}`, grounding: "grounded", model: null });
    });
    const session = new LiveSession();
    expect(await session.start()).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    await session.ask(settings, "first?");
    pageText = "second text";
    await vi.advanceTimersByTimeAsync(10_000);
    await session.ask(settings, "second?");

    // Each question takes its own fresh frame: nothing is frozen between them.
    expect(bodies).toEqual([
      {
        question: "first?",
        context: {
          url: "https://a.example/watch",
          title: "Demo",
          frames: [jpeg(1), jpeg(2)],
          text_snippets: ["first text"],
          recent_qa: [],
          session_started_at: iso(0),
        },
      },
      {
        question: "second?",
        context: {
          url: "https://a.example/watch",
          title: "Demo",
          frames: [jpeg(3), jpeg(4), jpeg(5)],
          text_snippets: ["first text", "second text"],
          recent_qa: [{ question: "first?", answer: "answer 1", at: iso(1_000) }],
          session_started_at: iso(0),
        },
      },
    ]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(session.buildSaveRequest("", null)).toEqual({
      source_mode: "live_context",
      source_meta: { url: "https://a.example/watch", title: "Demo", viewport: { w: 800, h: 600 } },
      payload: {
        dom_extract: { main_text: "second text" },
        screenshot_data_url: jpeg(5),
        live_session: {
          started_at: iso(0),
          saved_at: iso(13_000),
          duration_ms: 13_000,
          frame_count: 5,
          qa: [
            { question: "first?", answer: "answer 1", at: iso(1_000) },
            { question: "second?", answer: "answer 2", at: iso(11_000) },
          ],
        },
      },
      extracted_text: "Demo. second text",
      intent_text: 'Save this moment. Context: asked "second?"',
      project_id: null,
    });

    expect(Object.keys(session.state()!).sort()).toEqual(
      ["active", "bytes", "frames", "lastError", "page", "qa", "remainingMs", "startedAt", "texts"],
    );

    session.stop();
    expect(session.active).toBe(false);
    expect(session.state()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends at the 30-minute cap with no handler attached", async () => {
    const session = new LiveSession();
    await session.start();
    await vi.advanceTimersByTimeAsync(LIVE_LIMITS.sessionMaxMs);
    expect(session.active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends at the 30-minute cap", async () => {
    let expired = 0;
    const session = new LiveSession();
    session.onExpired = () => expired++;
    await session.start();
    await vi.advanceTimersByTimeAsync(LIVE_LIMITS.sessionMaxMs);
    expect(expired).toBe(1);
    expect(session.active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
