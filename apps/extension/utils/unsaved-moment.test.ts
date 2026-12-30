import type { CreateContextMomentRequest } from "@nova/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EXTENSION_SETTINGS } from "./api";
import { newUnsaved, sendUnsaved } from "./unsaved-moment";

const settings = { ...DEFAULT_EXTENSION_SETTINGS, deviceToken: "t" };
const body: CreateContextMomentRequest = {
  source_mode: "live_context",
  source_meta: { title: "Talk" },
  payload: { screenshot_data_url: "data:image/jpeg;base64,AAAA", dom_extract: { main_text: "x" } },
  extracted_text: "x",
  intent_text: "save this",
  project_id: null,
};
afterEach(() => vi.unstubAllGlobals());

describe("a live moment the user asked to save", () => {
  function api(...statuses: number[]) {
    const sent: Array<{ key: string | null; body: CreateContextMomentRequest }> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push({ key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(String(init.body)) });
      return Response.json({ id: "m1" }, { status: statuses.shift() ?? 201 });
    });
    return sent;
  }

  it("retries with the same key and content, so it is stored once", async () => {
    const sent = api(500, 201);
    const moment = newUnsaved(body, "full");
    await expect(sendUnsaved(settings, moment)).rejects.toThrow(/500/);
    expect((await sendUnsaved(settings, moment)).id).toBe("m1");
    expect(sent[0]!.key).toBe(moment.key);
    expect(sent[1]).toEqual(sent[0]);
    expect(newUnsaved(body, "full").key).not.toBe(moment.key);
  });

  it("leaves its image behind if screenshots became stricter meanwhile", async () => {
    const sent = api();
    const moment = newUnsaved(body, "full");
    await sendUnsaved({ ...settings, captureMode: "blurred" }, moment);
    expect(sent[0]!.body.payload).toEqual({ dom_extract: { main_text: "x" } });
    // Nova may already hold the one with the image: this is another capture.
    expect(sent[0]!.key).not.toBe(moment.key);
    // Its answer was lost: trying again is still that other capture.
    await sendUnsaved({ ...settings, captureMode: "text_only" }, moment);
    expect(sent[1]).toEqual(sent[0]);
    await sendUnsaved(settings, newUnsaved(body, "blurred"));
    expect(sent[2]!.body.payload?.screenshot_data_url).toBeTruthy();
  });
});
