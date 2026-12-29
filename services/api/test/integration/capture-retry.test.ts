import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { momentIdForCapture } from "../../src/capture-key.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { createUser, loginAsDevUser, type AuthedInject } from "./helpers.js";

/**
 * A capture whose answer was lost (network drop, closed panel) is sent again.
 * It used to be stored twice, with two tasks.
 */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("retrying a capture", () => {
  let app: FastifyInstance;
  let pool: pg.Pool;
  let inject: AuthedInject;
  let other: AuthedInject;

  beforeAll(async () => {
    await migrate(databaseUrl!);
    pool = new pg.Pool({ connectionString: databaseUrl });
    app = await buildApp({ ocr: null, env: loadEnv({ DATABASE_URL: databaseUrl }) });
    await app.ready();
    inject = (await loginAsDevUser(app, databaseUrl!)).inject;
    other = (await createUser(app, `retry-${randomUUID()}@nova.local`)).inject;
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const send = (as: AuthedInject, key: string | null, marker: string) =>
    as({
      method: "POST",
      url: "/v1/context/moments",
      ...(key ? { headers: { "idempotency-key": key } } : {}),
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: "https://example.com/r", title: marker },
        extracted_text: `línea 1\nlínea 2 · ñ 漢字 😀 ${marker}`,
        intent_text: `create a task to review ${marker}`,
      },
    });
  const count = async (marker: string) => ({
    moments: (
      await pool.query("SELECT 1 FROM context_moments WHERE source_meta->>'title' = $1", [marker])
    ).rowCount,
    tasks: (await pool.query("SELECT 1 FROM tasks WHERE notes LIKE '%' || $1", [marker])).rowCount,
  });

  it("stores it once and answers with the stored one", async () => {
    const key = randomUUID();
    const marker = randomUUID();
    const first = await send(inject, key, marker);
    expect(first.statusCode).toBe(201);
    expect(first.json().task).toBeTruthy();
    const again = await send(inject, key.toUpperCase(), marker);
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(first.json().id);
    expect(again.json().task).toEqual(first.json().task);
    expect(again.json().intent).toEqual(first.json().intent);
    expect(await count(marker)).toEqual({ moments: 1, tasks: 1 });
    const read = await inject({ method: "GET", url: first.json().links.self });
    expect(read.json().extracted_text).toBe(`línea 1\nlínea 2 · ñ 漢字 😀 ${marker}`);
  });

  it("stores it once when ten sends arrive together", async () => {
    const key = randomUUID();
    const marker = randomUUID();
    const all = await Promise.all(Array.from({ length: 10 }, () => send(inject, key, marker)));
    expect(all.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(all.filter((r) => r.statusCode === 200)).toHaveLength(9);
    expect(new Set(all.map((r) => r.json().id)).size).toBe(1);
    expect(await count(marker)).toEqual({ moments: 1, tasks: 1 });
  });

  it("does not let another account reach a capture through its key", async () => {
    const key = randomUUID();
    const mine = await send(inject, key, randomUUID());
    const marker = randomUUID();
    const theirs = await send(other, key, marker);
    expect(theirs.statusCode).toBe(201);
    expect(theirs.json().id).not.toBe(mine.json().id);
    expect(theirs.json().task.title).toContain(marker.slice(0, 8));
  });

  it("refuses a malformed key and leaves clients without one as they were", async () => {
    const marker = randomUUID();
    expect((await send(inject, "x", marker)).statusCode).toBe(400);
    expect((await send(inject, null, marker)).statusCode).toBe(201);
    expect((await send(inject, null, marker)).statusCode).toBe(201);
    expect((await count(marker)).moments).toBe(2);
  });

  it("maps a key to a valid, stable id", () => {
    const id = momentIdForCapture("u1", "k1");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(momentIdForCapture("u1", "k1")).toBe(id);
    expect(momentIdForCapture("u2", "k1")).not.toBe(id);
  });
});
