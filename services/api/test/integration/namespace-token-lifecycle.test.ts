import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { operatorPasswordReset } from "../../src/auth/operator-reset.js";
import { sha256Hex } from "../../src/auth/sessions.js";
import { authedInject, createUser, type TestUser } from "./helpers.js";

/**
 * A namespace token is a credential of its own. It must die with the ones the
 * user kills in an emergency, and a paired extension must not mint one: it
 * would outlive the extension's own session.
 */
const databaseUrl = process.env.DATABASE_URL;
const PASSWORD = "integration-test-password";

describe.skipIf(!databaseUrl)("namespace tokens and account security", () => {
  let app: FastifyInstance;
  let db: pg.Pool;

  beforeAll(async () => {
    await migrate(databaseUrl!);
    db = new pg.Pool({ connectionString: databaseUrl, max: 3 });
    app = await buildApp({
      ocr: null,
      env: loadEnv({ DATABASE_URL: databaseUrl, NOVA_RATE_LIMIT_PREFIX: `test-nt-${Date.now()}` }),
    });
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    await db?.end();
  });

  const account = () => createUser(app, `nt-${randomUUID()}@nova.local`, PASSWORD);
  async function issue(user: TestUser): Promise<string> {
    const res = await user.inject({
      method: "POST",
      url: "/v1/namespace-tokens",
      payload: { label: "assistant", grants: [{ namespace: "default", scopes: ["memory:read"] }] },
    });
    expect(res.statusCode).toBe(201);
    return res.json().token;
  }
  const reads = async (token: string) =>
    (await authedInject(app, token)({ method: "GET", url: "/v1/namespaces/default/memory" })).statusCode;

  it("the panic button revokes them too, and says how many", async () => {
    const user = await account();
    const token = await issue(user);
    expect(await reads(token)).toBe(200);
    const res = await user.inject({ method: "POST", url: "/v1/auth/sessions/revoke-all" });
    expect(res.json()).toMatchObject({ revoked: 0, revoked_tokens: 1 });
    expect(await reads(token)).toBe(401);
  });

  it("changing the password revokes them", async () => {
    const user = await account();
    const token = await issue(user);
    const res = await user.inject({
      method: "POST",
      url: "/v1/auth/password",
      payload: { current_password: PASSWORD, new_password: "another-long-password" },
    });
    expect(res.json()).toMatchObject({ changed: true, revoked_tokens: 1 });
    expect(await reads(token)).toBe(401);
  });

  it("resetting the password revokes them, and only that user's", async () => {
    const [user, other] = [await account(), await account()];
    const [token, foreign] = [await issue(user), await issue(other)];
    await db.query(
      `INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '5 minutes')`,
      [user.userId, sha256Hex(`nova_reset_${user.userId}`)],
    );
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/password-reset/confirm",
      payload: { token: `nova_reset_${user.userId}`, new_password: "another-long-password" },
    });
    expect(res.statusCode).toBe(200);
    expect(await reads(token)).toBe(401);
    expect(await reads(foreign)).toBe(200);
  });

  it("so does the operator's reset, and the new password works", async () => {
    const [user, other] = [await account(), await account()];
    const [token, foreign] = [await issue(user), await issue(other)];
    const { rows } = await db.query(`SELECT email FROM users WHERE id = $1`, [user.userId]);
    const client = await db.connect();
    try {
      const done = await operatorPasswordReset(client, rows[0].email, "another-long-password");
      expect(done).toEqual({ sessions: 1, tokens: 1 });
      expect(await operatorPasswordReset(client, "nobody@nova.local", "another-long-password")).toBeNull();
    } finally {
      client.release();
    }
    expect(await reads(token)).toBe(401);
    expect((await user.inject({ method: "GET", url: "/v1/projects" })).statusCode).toBe(401);
    expect(await reads(foreign)).toBe(200);
    const login = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { email: rows[0].email, password: "another-long-password" },
    });
    expect(login.statusCode).toBe(200);
  });

  it("a paired extension cannot issue or rotate one", async () => {
    const user = await account();
    await issue(user);
    const { id } = (await user.inject({ method: "GET", url: "/v1/namespace-tokens" })).json().items[0];
    const { code } = (await user.inject({ method: "POST", url: "/v1/auth/pairing-codes" })).json();
    const paired = await app.inject({ method: "POST", url: "/v1/auth/pairing/claim", payload: { code } });
    const extension = authedInject(app, paired.json().token);
    const payload = { label: "x", grants: [{ namespace: "default", scopes: ["memory:read"] }] };
    expect((await extension({ method: "POST", url: "/v1/namespace-tokens", payload })).statusCode).toBe(403);
    expect((await extension({ method: "POST", url: `/v1/namespace-tokens/${id}/rotate` })).statusCode).toBe(403);
  });
});
