import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { createUser, type TestUser } from "./helpers.js";

/**
 * Postgres no admite U+0000 ni en text ni en jsonb: un NUL en el cuerpo JSON
 * que llegaba a una consulta era un 500. Ahora es un 400 en cualquier ruta.
 */
const databaseUrl = process.env.DATABASE_URL;
const NUL = "a\0b";

describe.skipIf(!databaseUrl)("byte NUL en el cuerpo JSON", () => {
  let app: FastifyInstance;
  let user: TestUser;

  beforeAll(async () => {
    await migrate(databaseUrl!);
    app = await buildApp({ env: loadEnv({ ...process.env, DATABASE_URL: databaseUrl }) });
    user = await createUser(app, `nul-body-${Date.now()}@test.local`);
    const ns = await user.inject({
      method: "POST",
      url: "/v1/namespaces",
      payload: { slug: "nul-body", kind: "assistant" },
    });
    expect(ns.statusCode).toBe(201);
  });

  afterAll(async () => {
    await app?.close();
  });

  const moment = {
    source_mode: "instant_capture",
    source_meta: { url: "https://example.com/nul", title: "NUL" },
  };

  it.each<[string, string, unknown]>([
    ["búsqueda", "/v1/memory/search", { query: NUL }],
    ["proyecto", "/v1/projects", { name: NUL }],
    ["feedback", "/v1/feedback", { category: "bug", message: NUL }],
    ["props de un evento", "/v1/events", { event: "live_session_started", props: { a: NUL } }],
    ["clave de un evento", "/v1/events", { event: "live_session_started", props: { [NUL]: "a" } }],
    ["token", "/v1/namespace-tokens", { label: NUL, grants: [{ namespace: "nul-body", scopes: ["read"] }] }],
    ["memoria", "/v1/namespaces/nul-body/memory", { content: NUL }],
    ["texto capturado", "/v1/context/moments", { ...moment, extracted_text: NUL }],
    [
      "payload anidado",
      "/v1/context/moments",
      { ...moment, payload: { dom_extract: { main_text: "a", headings: ["b", NUL] } } },
    ],
  ])("%s → 400", async (_name, url, payload) => {
    const res = await user.inject({ method: "POST", url, payload });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toEqual({ error: "invalid_request" });
  });

  it("sin sesión manda el 401, no la validación", async () => {
    const res = await app.inject({ method: "POST", url: "/v1/projects", payload: { name: NUL } });
    expect(res.statusCode).toBe(401);
  });

  it("el texto literal \\u0000 (escapado) no es un NUL: se guarda tal cual", async () => {
    const name = "literal \\u0000 %00";
    const res = await user.inject({ method: "POST", url: "/v1/projects", payload: { name } });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.body).toContain(JSON.stringify(name));
  });

  it("un cuerpo muy anidado no agota la pila", async () => {
    const depth = 500_000;
    const send = (leaf: string) =>
      user.inject({
        method: "POST",
        url: "/v1/projects",
        payload: `{"name":"x","extra":${"[".repeat(depth)}${leaf}${"]".repeat(depth)}}`,
        headers: { "content-type": "application/json" },
      });
    expect((await send('"\\u0000"')).statusCode).toBe(400);
    expect((await send('"a"')).statusCode).toBeLessThan(500);
  });
});
