import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { loginAsDevUser, type AuthedInject } from "./helpers.js";

/**
 * The extension cuts page text at a fixed number of UTF-16 units, so a long
 * page can end in half an emoji. Postgres rejects that in jsonb (22P02), and
 * the whole capture was lost to a 500.
 */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("a lone surrogate in a JSON body", () => {
  let app: FastifyInstance;
  let inject: AuthedInject;

  beforeAll(async () => {
    await migrate(databaseUrl!);
    app = await buildApp({ ocr: null, env: loadEnv({ DATABASE_URL: databaseUrl }) });
    await app.ready();
    inject = (await loginAsDevUser(app, databaseUrl!)).inject;
  });

  afterAll(async () => {
    await app?.close();
  });

  it("does not lose the capture of a page cut in the middle of an emoji", async () => {
    const head = `${"a".repeat(49_990)} 😀 `;
    const text = `${head.padEnd(49_999, "b")}😀`.slice(0, 50_000);
    expect(text.charCodeAt(49_999)).toBe(0xd83d);
    const res = await inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: "https://example.com/long", title: "Long \ud83d" },
        payload: { dom_extract: { main_text: text, headings: ["ok 😀", "cut \ud83d"] } },
        extracted_text: text,
        intent_text: "note \ude00",
      },
    });
    expect(res.statusCode).toBe(201);
    const saved = (
      await inject({ method: "GET", url: `/v1/context/moments/${res.json().id}` })
    ).json();
    // Only the broken half changes; whole emoji and the length are kept.
    expect(saved.payload.dom_extract.main_text).toBe(`${text.slice(0, -1)}\ufffd`);
    expect(saved.payload.dom_extract.headings).toEqual(["ok 😀", "cut \ufffd"]);
    expect(saved.source_meta.title).toBe("Long \ufffd");
  });

  it("accepts it in an object key too", async () => {
    const res = await inject({
      method: "POST",
      url: "/v1/events",
      payload: { event: "live_session_started", props: { "k\ud83d": "v\ud83d" } },
    });
    expect(res.statusCode).toBeLessThan(300);
  });
});
