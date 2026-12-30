import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { createUser, type TestUser } from "./helpers.js";

/**
 * Page addresses carry secrets too: reset links, magic links, signed files.
 * They were stored whole and travelled to the model, Notion and exports.
 */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("secrets in captured addresses", () => {
  let app: FastifyInstance;
  let db: pg.Pool;
  let user: TestUser;
  const asked: Array<{ url?: string | null }> = [];

  beforeAll(async () => {
    await migrate(databaseUrl!);
    db = new pg.Pool({ connectionString: databaseUrl, max: 3 });
    app = await buildApp({
      ocr: null,
      env: loadEnv({ DATABASE_URL: databaseUrl }),
      liveQa: {
        answer: async (request) => {
          asked.push(request.context);
          return { answer: "ok", grounding: "grounded", model: null };
        },
      } as never,
    });
    await app.ready();
    user = await createUser(app, `url-${randomUUID()}@nova.local`);
  });
  afterAll(async () => {
    await app?.close();
    await db?.end();
  });

  it("stores the address without its secrets and counts them in the audit", async () => {
    const res = await user.inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: "https://app.example.com/reset?token=abc123&lang=es", title: "Reset" },
        extracted_text: "Set a new password",
      },
    });
    expect(res.statusCode).toBe(201);
    const { rows } = await db.query("SELECT source_meta FROM context_moments WHERE id = $1", [res.json().id]);
    expect(rows[0].source_meta.url).toBe("https://app.example.com/reset?token=REDACTED&lang=es");
    const audit = await db.query(
      "SELECT detail FROM audit_log WHERE event_type = 'capture' AND subject_id = $1",
      [res.json().id],
    );
    expect(audit.rows[0].detail.redactions).toEqual({ api_key: 1 });
  });

  it("keeps an ordinary address exactly as it was", async () => {
    const url = "https://example.com/A%20b/?q=caf%C3%A9&page=2#Sección";
    const res = await user.inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: { source_mode: "instant_capture", source_meta: { url }, extracted_text: "x" },
    });
    const { rows } = await db.query("SELECT source_meta FROM context_moments WHERE id = $1", [res.json().id]);
    expect(rows[0].source_meta.url).toBe(url);
  });

  it("does not hand them to the live model either", async () => {
    const res = await user.inject({
      method: "POST",
      url: "/v1/live/answers",
      payload: { question: "what is this?", context: { url: "https://u:p@example.com/a?code=xyz" } },
    });
    expect(res.statusCode).toBe(200);
    expect(asked.at(-1)!.url).toBe("https://example.com/a?code=REDACTED");
  });
});
