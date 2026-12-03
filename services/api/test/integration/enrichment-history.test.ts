import { enrichmentVersionsResponseSchema } from "@nova/schema";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { createUser, type TestUser } from "./helpers.js";

/**
 * Enrichment history as the web moment-detail page reads it: the response
 * honours the shared schema and says WHICH recorded version is current, so
 * the page can mark it and offer "use this version" on the others.
 */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("enrichment history (moment detail)", () => {
  let app: FastifyInstance;
  let db: pg.Pool;
  let user: TestUser;
  const stamp = Date.now();

  async function capture(): Promise<string> {
    const res = await user.inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: "https://example.com/history", title: "History" },
        extracted_text: "enrichment history page text",
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  async function addVersion(momentId: string, n: number, enrichment: string): Promise<void> {
    await db.query(
      `INSERT INTO enrichment_versions (moment_id, user_id, version, summary, enrichment, provider, model)
       VALUES ($1, $2, $3, $4, $5, 'llm', 'model-test')`,
      [momentId, user.userId, n, `v${n} summary`, enrichment],
    );
  }

  async function setCurrent(momentId: string, summary: string, enrichment: string) {
    await db.query(`UPDATE context_moments SET summary = $1, enrichment = $2 WHERE id = $3`, [
      summary,
      enrichment,
      momentId,
    ]);
  }

  async function history(momentId: string) {
    const res = await user.inject({
      method: "GET",
      url: `/v1/context/moments/${momentId}/enrichment/versions`,
    });
    expect(res.statusCode).toBe(200);
    return enrichmentVersionsResponseSchema.parse(res.json());
  }

  beforeAll(async () => {
    await migrate(databaseUrl!);
    app = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_RATE_LIMIT_PREFIX: `test-enrichment-history-${stamp}`,
      }),
    });
    db = new pg.Pool({ connectionString: databaseUrl });
    user = await createUser(app, `enrich-history-${stamp}@test.local`);
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM users WHERE id = $1`, [user?.userId]);
    await db?.end();
    await app?.close();
  });

  it("a moment with no recorded versions has current_version null", async () => {
    const momentId = await capture();
    const res = await history(momentId);
    expect(res.versions).toEqual([]);
    expect(res.current_version).toBeNull();
  });

  it("marks the version the moment currently holds, and follows select", async () => {
    const momentId = await capture();
    await addVersion(momentId, 1, '{"tags":["one"],"provider":"heuristic"}');
    await addVersion(momentId, 2, '{"tags":["two"],"provider":"llm"}');
    // Key order differs from the stored version: jsonb equality ignores it.
    await setCurrent(momentId, "v2 summary", '{"provider":"llm","tags":["two"]}');

    const before = await history(momentId);
    expect(before.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(before.current_version).toBe(2);
    expect(before.versions[0]!.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

    const select = await user.inject({
      method: "POST",
      url: `/v1/context/moments/${momentId}/enrichment/select`,
      payload: { version: 1 },
    });
    expect(select.statusCode).toBe(200);

    const after = await history(momentId);
    expect(after.current_version).toBe(1);
    expect(after.current.summary).toBe("v1 summary");
    expect(after.versions).toHaveLength(2); // history intact
  });

  it("same summary but different enrichment is not current", async () => {
    const momentId = await capture();
    await addVersion(momentId, 1, '{"tags":["one"]}');
    await setCurrent(momentId, "v1 summary", '{"tags":["edited"]}');
    expect((await history(momentId)).current_version).toBeNull();
  });

  it("identical content in two versions reports the higher one", async () => {
    const momentId = await capture();
    await addVersion(momentId, 1, '{"tags":["same"]}');
    await addVersion(momentId, 2, '{"tags":["same"]}');
    await db.query(
      `UPDATE enrichment_versions SET summary = 'same' WHERE moment_id = $1`,
      [momentId],
    );
    await setCurrent(momentId, "same", '{"tags":["same"]}');
    expect((await history(momentId)).current_version).toBe(2);
  });

  it("another user's moment is a 404, never a history", async () => {
    const momentId = await capture();
    await addVersion(momentId, 1, '{"tags":["private"]}');
    const stranger = await createUser(app, `enrich-history-b-${stamp}@test.local`);
    try {
      const res = await stranger.inject({
        method: "GET",
        url: `/v1/context/moments/${momentId}/enrichment/versions`,
      });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain("private");
    } finally {
      await db.query(`DELETE FROM users WHERE id = $1`, [stranger.userId]);
    }
  });
});
