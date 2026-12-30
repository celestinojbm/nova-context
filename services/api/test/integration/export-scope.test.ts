import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { createUser, type TestUser } from "./helpers.js";

/** An export holds what was asked for: no more (other projects), no less (memory). */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("what an export contains", () => {
  let app: FastifyInstance;
  let db: pg.Pool;
  let user: TestUser;
  let wanted: string;
  let secret: string;

  const project = async (name: string) =>
    (await user.inject({ method: "POST", url: "/v1/projects", payload: { name } })).json().id as string;
  const capture = async (projectId: string | null, note: string) =>
    (
      await user.inject({
        method: "POST",
        url: "/v1/context/moments",
        payload: {
          source_mode: "instant_capture",
          source_meta: { url: "https://example.com/e", title: note },
          extracted_text: note,
          intent_text: `create a task to ${note}`,
          project_id: projectId,
        },
      })
    ).json().id as string;

  beforeAll(async () => {
    await migrate(databaseUrl!);
    db = new pg.Pool({ connectionString: databaseUrl, max: 3 });
    app = await buildApp({ ocr: null, env: loadEnv({ DATABASE_URL: databaseUrl }) });
    await app.ready();
    user = await createUser(app, `export-${randomUUID()}@nova.local`);
    wanted = await project("Wanted");
    secret = await project("Confidential merger");
    await capture(wanted, "review the wanted plan");
    await capture(secret, "review the merger papers");
  });
  afterAll(async () => {
    await app?.close();
    await db?.end();
  });

  it("one project's export carries nothing from the others", async () => {
    const res = await user.inject({ method: "GET", url: `/v1/export?project_id=${wanted}` });
    const body = res.json();
    expect(body.moments).toHaveLength(1);
    expect(body.tasks).toHaveLength(1);
    expect(body.actions).toHaveLength(1);
    expect(body.projects.map((p: { id: string }) => p.id)).toEqual([wanted]);
    expect(res.body).not.toMatch(/merger/i);
  });

  it("a range of dates limits tasks and actions as well", async () => {
    const res = await user.inject({ method: "GET", url: "/v1/export?to=2020-01-01T00:00:00Z" });
    expect(res.json()).toMatchObject({ moments: [], tasks: [], actions: [] });
    const all = (await user.inject({ method: "GET", url: "/v1/export" })).json();
    expect([all.moments.length, all.tasks.length, all.actions.length, all.projects.length]).toEqual([2, 2, 2, 3]); // the two of the test and the Inbox
  });

  it("the account export includes what Nova remembers, and no token secret", async () => {
    const write = await user.inject({
      method: "POST",
      url: "/v1/namespaces/default/memory",
      payload: { content: "Prefers window seats" },
    });
    expect(write.statusCode).toBe(201);
    const issued = await user.inject({
      method: "POST",
      url: "/v1/namespace-tokens",
      payload: { label: "assistant", grants: [{ namespace: "default", scopes: ["memory:read"] }] },
    });
    await user.inject({ method: "POST", url: "/v1/feedback", payload: { category: "ux", message: "Nice" } });

    const res = await user.inject({ method: "GET", url: "/v1/export/account" });
    const body = res.json();
    expect(body.memory_items).toEqual([
      expect.objectContaining({ content: "Prefers window seats", namespace: "default", author: "user" }),
    ]);
    expect(body.memory_namespaces.map((n: { slug: string }) => n.slug)).toContain("default");
    expect(body.namespace_tokens).toEqual([
      expect.objectContaining({ label: "assistant", grants: [{ namespace: "default", scopes: ["memory:read"] }] }),
    ]);
    expect(body.feedback).toEqual([expect.objectContaining({ category: "ux", message: "Nice" })]);
    expect(Array.isArray(body.entities)).toBe(true);
    expect(res.body).not.toContain(issued.json().token);
    expect(res.body).not.toContain("token_hash");
  });
});
