import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpNotionClient, NotionTransientError } from "./notion-client.js";

const ACTION = "7d9f2c1a-0000-4000-8000-000000000001";
const SINCE = new Date("2026-05-04T10:20:30Z");
const text = (content: string) => ({ paragraph: { rich_text: [{ plain_text: content }] } });
const mine = { results: [text(`Privacy: … action ${ACTION} (see your Nova audit log)`)] };
const other = { results: [text("action 00000000-0000-4000-8000-000000000009")] };

/** Notion, answering each path with what is stored for it. */
function notion(pages: Record<string, unknown>) {
  const asked: Array<{ path: string; body: unknown }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(init.signal).toBeInstanceOf(AbortSignal); // never waits forever
    const path = url.replace("https://api.notion.com/v1", "");
    asked.push({ path, body: init.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(pages[path]), { status: pages[path] ? 200 : 404 });
  });
  return asked;
}
afterEach(() => vi.unstubAllGlobals());

describe("looking for a page whose creation got no answer", () => {
  it("finds it under a page, past the first screenful, by the action it names", async () => {
    notion({
      "/blocks/home/children?page_size=100": {
        results: [
          { id: "old", type: "child_page", created_time: "2026-05-01T00:00:00Z" },
          { id: "text", type: "paragraph", created_time: "2026-05-04T10:21:00Z" },
        ],
        has_more: true,
        next_cursor: "c2",
      },
      "/blocks/home/children?page_size=100&start_cursor=c2": {
        results: [
          { id: "someone-else", type: "child_page", created_time: "2026-05-04T10:20:00Z" },
          { id: "aa-bb", type: "child_page", created_time: "2026-05-04T10:20:00Z" },
        ],
        has_more: false,
      },
      "/blocks/someone-else/children?page_size=100": other,
      "/blocks/aa-bb/children?page_size=100": mine,
    });
    const parent = { type: "page_id", id: "home" } as const;
    expect(await new HttpNotionClient().findCreatedPage("t", parent, ACTION, SINCE)).toEqual({
      id: "aa-bb",
      url: "https://www.notion.so/aabb",
    });
  });

  it("asks a database only for what is new since then", async () => {
    const asked = notion({
      "/databases/db/query": {
        results: [{ id: "row", created_time: "2026-05-04T10:20:00Z", url: "https://notion.so/row" }],
        has_more: false,
      },
      "/blocks/row/children?page_size=100": mine,
    });
    const parent = { type: "database_id", id: "db" } as const;
    expect(await new HttpNotionClient().findCreatedPage("t", parent, ACTION, SINCE)).toEqual({
      id: "row",
      url: "https://notion.so/row",
    });
    expect(asked[0]!.body).toMatchObject({
      filter: { created_time: { on_or_after: "2026-05-04T10:15:30.000Z" } },
    });
  });

  it("says so when it is not there", async () => {
    notion({ "/blocks/home/children?page_size=100": { results: [], has_more: false } });
    const parent = { type: "page_id", id: "home" } as const;
    expect(await new HttpNotionClient().findCreatedPage("t", parent, ACTION, SINCE)).toBeNull();
  });

  it("an answer cut short is retried, not treated as a refusal", async () => {
    vi.stubGlobal("fetch", async () => new Response('{"id": "pa'));
    await expect(new HttpNotionClient().findParent("t")).rejects.toThrow(NotionTransientError);
  });
});
