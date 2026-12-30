import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EXTENSION_SETTINGS, type ExtensionSettings } from "./api";
import { LiveSession } from "./live";

/** Rating a live answer from the side panel (MVP_SCOPE §1, Thesis 2). */
const settings: ExtensionSettings = { ...DEFAULT_EXTENSION_SETTINGS, deviceToken: "t" };
const ID = "11111111-1111-4111-8111-111111111111";

describe("LiveSession.rate", () => {
  let session: LiveSession;
  let answerId: string | null | undefined;
  let ratingStatus: number;
  let calls: Array<{ url: string; body: Record<string, unknown> }>;

  beforeEach(async () => {
    answerId = ID;
    ratingStatus = 204;
    calls = [];
    const event = { addListener: () => {}, removeListener: () => {} };
    vi.stubGlobal("chrome", {
      tabs: {
        query: async () => [{ id: 1, windowId: 1 }],
        onActivated: event,
        onRemoved: event,
        onDetached: event,
        onUpdated: event,
      },
      scripting: {
        executeScript: async () => [
          { result: { url: "https://a.example/", title: "A", main_text: "text" } },
        ],
      },
    });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return url.endsWith("/rating")
        ? new Response(null, { status: ratingStatus })
        : Response.json({
            answer: "ok",
            grounding: "grounded",
            model: null,
            ...(answerId === undefined ? {} : { answer_id: answerId }),
          });
    });
    session = new LiveSession();
    session.setCaptureMode("text_only");
    await session.start();
  });

  afterEach(() => {
    session.stop();
    vi.unstubAllGlobals();
  });

  const shown = () => session.state()!.qa.map((x) => [x.answerId, x.rating]);

  it("sends the rating and shows it, and rating again replaces it", async () => {
    await session.ask(settings, "q");
    expect(shown()).toEqual([[ID, null]]);
    await session.rate(settings, ID, "up");
    expect(calls.at(-1)).toEqual({
      url: `${settings.apiUrl}/v1/live/answers/${ID}/rating`,
      body: { rating: "up" },
    });
    expect(shown()).toEqual([[ID, "up"]]);
    await session.rate(settings, ID, "down");
    expect(shown()).toEqual([[ID, "down"]]);
  });

  it("does not show a rating the API did not record", async () => {
    await session.ask(settings, "q");
    ratingStatus = 404;
    await expect(session.rate(settings, ID, "up")).rejects.toThrow(/not recorded \(404\)/);
    expect(shown()).toEqual([[ID, null]]);
  });

  it.each([null, undefined])("offers no rating when answer_id is %s", async (id) => {
    answerId = id;
    await session.ask(settings, "q");
    expect(shown()).toEqual([[null, null]]);
  });

  it("keeps ratings out of the resent context and of saved moments", async () => {
    await session.ask(settings, "first");
    await session.rate(settings, ID, "up");
    await session.ask(settings, "second");
    const context = calls.at(-1)!.body.context as { recent_qa: object[] };
    const saved = session.buildSaveRequest("", null).payload as {
      live_session: { qa: object[] };
    };
    for (const x of [...context.recent_qa, ...saved.live_session.qa]) {
      expect(Object.keys(x).sort()).toEqual(["answer", "at", "question"]);
    }
    expect(context.recent_qa).toHaveLength(1);
  });

  it("keeps two overlapping votes on one answer from racing", async () => {
    await session.ask(settings, "q");
    const first = session.rate(settings, ID, "up");
    const sending = session.state()!.qa[0]!.ratingInFlight;
    const second = session.rate(settings, ID, "down");
    await Promise.all([first, second]);
    // Only one vote was sent, so what is shown is what the API stored.
    expect(calls.filter((c) => c.url.endsWith("/rating")).map((c) => c.body)).toEqual([
      { rating: "up" },
    ]);
    expect(shown()).toEqual([[ID, "up"]]);
    expect(sending).toBe(true);
    expect(session.state()!.qa[0]!.ratingInFlight).toBe(false);
  });

  it("tracks in-flight votes per answer", async () => {
    const OTHER = "22222222-2222-4222-8222-222222222222";
    await session.ask(settings, "q");
    answerId = OTHER;
    await session.ask(settings, "q2");
    const release: Array<() => void> = [];
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) =>
          release.push(() => resolve(new Response(null, { status: 204 }))),
        ),
    );
    const inFlight = () => session.state()!.qa.map((x) => x.ratingInFlight);
    const a = session.rate(settings, ID, "up");
    const b = session.rate(settings, OTHER, "up");
    expect(inFlight()).toEqual([true, true]);
    release[1]!();
    await b;
    expect(inFlight()).toEqual([true, false]);
    release[0]!();
    await a;
    expect(inFlight()).toEqual([false, false]);
  });

  it("allows voting again after a failed vote", async () => {
    await session.ask(settings, "q");
    ratingStatus = 500;
    await expect(session.rate(settings, ID, "up")).rejects.toThrow(/500/);
    ratingStatus = 204;
    await session.rate(settings, ID, "up");
    expect(shown()).toEqual([[ID, "up"]]);
  });

  it("survives the session ending while the rating is in flight", async () => {
    await session.ask(settings, "q");
    const pending = session.rate(settings, ID, "up");
    session.stop();
    await expect(pending).resolves.toBeUndefined();
  });
});
