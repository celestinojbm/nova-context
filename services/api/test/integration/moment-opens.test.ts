import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Analytics } from "../../src/analytics.js";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { createUser, type TestUser } from "./helpers.js";

/**
 * Open instrumentation (migration 0022) for the theory's falsification test:
 * the web detail view reports that the user opened a moment, and whether the
 * open came from a search result. One row per moment, timestamps only.
 */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("moment opens (falsification-test instrumentation)", () => {
  let app: FastifyInstance;
  let appOff: FastifyInstance;
  let db: pg.Pool;
  let alice: TestUser;
  let bob: TestUser;
  const stamp = Date.now();
  const SECRET = `open secret page text ${stamp}`;
  let fromSearch: string;
  let browsed: string;
  let untouched: string;

  async function capture(user: TestUser): Promise<string> {
    const res = await user.inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: "https://example.com/open", title: "Open" },
        extracted_text: SECRET,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  function open(user: TestUser, id: string, payload: unknown) {
    return user.inject({
      method: "POST",
      url: `/v1/context/moments/${id}/opens`,
      payload: payload as Record<string, unknown>,
    });
  }

  async function rowsFor(ids: string[]) {
    const { rows } = await db.query<{
      moment_id: string;
      user_id: string;
      first_opened_at: Date;
      last_opened_at: Date;
      search_opened_at: Date | null;
    }>(
      `SELECT moment_id, user_id, first_opened_at, last_opened_at, search_opened_at
       FROM moment_opens WHERE moment_id = ANY($1::uuid[])`,
      [ids],
    );
    return rows;
  }

  beforeAll(async () => {
    await migrate(databaseUrl!);
    app = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_RATE_LIMIT_PREFIX: `test-opens-${stamp}`,
      }),
    });
    await app.ready();
    appOff = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_ANALYTICS: "off",
        NOVA_RATE_LIMIT_PREFIX: `test-opens-off-${stamp}`,
      }),
    });
    await appOff.ready();
    db = new pg.Pool({ connectionString: databaseUrl, max: 3 });

    alice = await createUser(app, `opens-alice-${stamp}@example.test`);
    bob = await createUser(app, `opens-bob-${stamp}@example.test`);
    fromSearch = await capture(alice);
    browsed = await capture(alice);
    untouched = await capture(alice);
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
      [alice?.userId, bob?.userId].filter(Boolean),
    ]);
    await db?.end();
    await app?.close();
    await appOff?.close();
  });

  it("records an open from a search result", async () => {
    const res = await open(alice, fromSearch, { source: "search" });
    expect(res.statusCode).toBe(204);
    const [row] = await rowsFor([fromSearch]);
    expect(row).toMatchObject({ moment_id: fromSearch, user_id: alice.userId });
    expect(row!.search_opened_at).not.toBeNull();
    expect(row!.first_opened_at.getTime()).toBe(row!.last_opened_at.getTime());
  });

  it("records a browse open without a search open", async () => {
    expect((await open(alice, browsed, { source: "browse" })).statusCode).toBe(204);
    const [row] = await rowsFor([browsed]);
    expect(row!.search_opened_at).toBeNull();
    expect(await rowsFor([untouched])).toEqual([]);
  });

  it("keeps one row per moment: later opens move last_opened_at, never erase the search open", async () => {
    const [before] = await rowsFor([fromSearch]);
    await new Promise((r) => setTimeout(r, 20));
    expect((await open(alice, fromSearch, { source: "browse" })).statusCode).toBe(204);
    expect((await open(alice, fromSearch, { source: "search" })).statusCode).toBe(204);
    const rows = await rowsFor([fromSearch]);
    expect(rows).toHaveLength(1);
    const after = rows[0]!;
    expect(after.first_opened_at.getTime()).toBe(before!.first_opened_at.getTime());
    expect(after.last_opened_at.getTime()).toBeGreaterThan(before!.last_opened_at.getTime());
    // The FIRST search open is kept.
    expect(after.search_opened_at!.getTime()).toBe(before!.search_opened_at!.getTime());

    // A browse moment later opened from search gains its search open.
    expect((await open(alice, browsed, { source: "search" })).statusCode).toBe(204);
    expect((await rowsFor([browsed]))[0]!.search_opened_at).not.toBeNull();
  });

  it("rejects an unknown source or extra fields", async () => {
    expect((await open(alice, untouched, { source: "email" })).statusCode).toBe(400);
    expect((await open(alice, untouched, {})).statusCode).toBe(400);
    expect(
      (await open(alice, untouched, { source: "search", query: "leak" })).statusCode,
    ).toBe(400);
    expect(await rowsFor([untouched])).toEqual([]);
  });

  it("answers 404 for another user's moment or a malformed id, and records nothing", async () => {
    expect((await open(bob, untouched, { source: "search" })).statusCode).toBe(404);
    expect((await open(alice, "not-a-uuid", { source: "search" })).statusCode).toBe(404);
    expect(await rowsFor([untouched])).toEqual([]);
    // Analytics.trackOpen re-checks ownership on its own as well.
    await new Analytics(db, true).trackOpen(bob.userId, untouched, "search");
    expect(await rowsFor([untouched])).toEqual([]);
  });

  it("requires a session", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/context/moments/${untouched}/opens`,
      payload: { source: "search" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("honors the analytics off-switch without changing what it reveals", async () => {
    const offAlice = await createUser(appOff, alice.email);
    expect((await open(offAlice, untouched, { source: "search" })).statusCode).toBe(204);
    expect(await rowsFor([untouched])).toEqual([]);
    const offBob = await createUser(appOff, bob.email);
    expect((await open(offBob, untouched, { source: "search" })).statusCode).toBe(404);
  });

  it("stores no content", async () => {
    const { rows } = await db.query(`SELECT * FROM moment_opens WHERE user_id = $1`, [
      alice.userId,
    ]);
    expect(rows.length).toBe(2);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(Object.keys(rows[0]!).sort()).toEqual(
      ["first_opened_at", "last_opened_at", "moment_id", "search_opened_at", "user_id"].sort(),
    );
  });

  it("is part of the account export", async () => {
    const res = await alice.inject({ method: "GET", url: "/v1/export/account" });
    expect(res.statusCode).toBe(200);
    const exported = res.json().moment_opens as Array<{ moment_id: string }>;
    expect(exported.map((r) => r.moment_id).sort()).toEqual([fromSearch, browsed].sort());
  });

  it("goes away with the moment", async () => {
    const res = await alice.inject({ method: "DELETE", url: `/v1/context/moments/${browsed}` });
    expect(res.statusCode).toBeLessThan(300);
    expect(await rowsFor([browsed])).toEqual([]);
    expect(await rowsFor([fromSearch])).toHaveLength(1);
  });
});
