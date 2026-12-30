import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiSend } from "../app/lib/api";
import { failureText } from "../app/lib/failure";
import { PAGE_TURN } from "../app/lib/page-turn";
import { sectionOf } from "../app/lib/sections";
import { middleware } from "../middleware";

let referer: string | null = null;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "session-token" }) }),
  headers: async () => new Headers(referer ? { referer } : {}),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`→ ${url}`);
  },
}));
afterEach(() => {
  vi.unstubAllGlobals();
  referer = null;
});

describe("which pages open without signing in", () => {
  const visit = (path: string) =>
    middleware(new NextRequest(`https://nova.test${path}`)).headers.get("location");

  it("a reset link works for someone who cannot sign in", () => {
    expect(visit("/reset?token=nova_reset_x")).toBeNull();
    expect(visit("/login")).toBeNull();
  });

  it("everything else asks for a session and remembers where you were going", () => {
    expect(visit("/approvals")).toBe("https://nova.test/login?next=%2Fapprovals");
    expect(visit("/resetting")).toBe("https://nova.test/login?next=%2Fresetting");
  });
});

describe("a change made from the web", () => {
  function api(status: number) {
    const calls: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      calls.push(init);
      return new Response(status === 204 ? null : "{}", { status });
    });
    return calls;
  }

  it("announces JSON only when it sends some: the API refuses an empty JSON body", async () => {
    const calls = api(204);
    await apiSend("POST", "/v1/actions/a/reject");
    await apiSend("POST", "/v1/actions/a/approve", { media_ids: ["m"] });
    expect(new Headers(calls[0]!.headers).get("content-type")).toBeNull();
    expect(calls[0]!.body).toBeUndefined();
    expect(new Headers(calls[1]!.headers).get("content-type")).toBe("application/json");
    expect(calls[1]!.body).toBe('{"media_ids":["m"]}');
  });

  it("goes back to the same view and says so when the API refuses it", async () => {
    api(409);
    referer = "https://nova.test/?q=quantum&failed=500";
    await expect(apiSend("DELETE", "/v1/x")).rejects.toThrow("→ /?q=quantum&failed=409");
    referer = "https://nova.test//evil.test/x";
    await expect(apiSend("DELETE", "/v1/x")).rejects.toThrow("→ /evil.test/x?failed=409");
  });

  it("says so when the API cannot be reached, too", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await expect(apiSend("PATCH", "/v1/x", {})).rejects.toThrow("→ /?failed=0");
  });

  it("asks to sign in again when the session is over", async () => {
    api(401);
    await expect(apiSend("DELETE", "/v1/x")).rejects.toThrow("→ /login?error=expired");
  });

  it("has words for every failure, and none for a made-up one", () => {
    expect(failureText("0")).toMatch(/did not answer/);
    expect(failureText("409")).toMatch(/already/);
    expect(failureText("500")).toMatch(/500/);
    expect(failureText("<b>x")).toBeNull();
    expect(failureText(null)).toBeNull();
  });
});

describe("moving around the web", () => {
  it("marks the section a page belongs to", () => {
    expect(["/", "/moments/abc", "/projects/abc", "/tasks", "/login"].map(sectionOf)).toEqual([
      "/", "/", "/projects", "/tasks", "/login",
    ]);
  });

  it("only the picture of the moment being opened travels, and it forgets the name", async () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const picture = { style: { viewTransitionName: "" } };
    const asked: string[] = [];
    const page = {
      addEventListener: (name: string, run: (event: unknown) => void) => listeners.set(name, run),
      document: { querySelector: (selector: string) => (asked.push(selector), picture) },
      location: { href: "https://nova.test/" },
      window: {},
    };
    new Function(...Object.keys(page), PAGE_TURN)(...Object.values(page));
    const swap = (url: string) => ({
      viewTransition: { finished: Promise.resolve() },
      activation: { entry: { url } },
    });
    listeners.get("pageswap")!(swap("https://nova.test/moments/0a1b-2c"));
    expect(asked).toEqual(['[data-moment="0a1b-2c"] img']);
    expect(picture.style.viewTransitionName).toBe("moment-shot");
    await Promise.resolve();
    expect(picture.style.viewTransitionName).toBe("");
    listeners.get("pageswap")!(swap("https://nova.test/tasks"));
    listeners.get("pagereveal")!({ viewTransition: null });
    expect(asked).toHaveLength(1);
  });
});
