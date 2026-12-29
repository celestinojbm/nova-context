import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { memoryQueryTerms } from "../../src/routes-namespaces.js";
import { createUser, type TestUser } from "./helpers.js";

/** M20: GET /memory?q= ranks with tsvector + ts_rank; trigram only as fallback. */
const databaseUrl = process.env.DATABASE_URL;

describe("memoryQueryTerms", () => {
  it("drops EN/ES stopwords and keeps the tsquery safe", () => {
    expect(memoryQueryTerms("¿Qué coche tiene el usuario? & | !")).toEqual([
      "coche",
      "tiene",
      "usuario",
    ]);
    expect(memoryQueryTerms("the")).toEqual(["the"]);
  });
  it("has no searchable terms for 1-char or punctuation-only input", () => {
    expect(memoryQueryTerms("a")).toEqual([]);
    expect(memoryQueryTerms("a b ? ! & |")).toEqual([]);
    expect(memoryQueryTerms("   ")).toEqual([]);
  });
});

describe.skipIf(!databaseUrl)("M20: memory full-text ranking", () => {
  let app: FastifyInstance;
  let u: TestUser;
  beforeAll(async () => {
    await migrate(databaseUrl!);
    app = await buildApp({
      ocr: null,
      env: loadEnv({ DATABASE_URL: databaseUrl }),
    });
    await app.ready();
    u = await createUser(app, `fts-m20-${Date.now()}@test.local`);
    expect(
      (
        await u.inject({
          method: "POST",
          url: "/v1/namespaces",
          payload: { slug: "asistente/claude", kind: "assistant" },
        })
      ).statusCode,
    ).toBe(201);
    for (const content of [
      "Tiene un perro llamado Toby",
      "Su coche es un Mazda rojo",
      "Vive en Caracas y su coche anterior era un Fiat",
      "Le gusta el café",
    ])
      expect(
        (
          await u.inject({
            method: "POST",
            url: "/v1/namespaces/asistente/claude/memory",
            payload: { content },
          })
        ).statusCode,
      ).toBe(201);
  });
  afterAll(async () => {
    await app?.close();
  });
  const search = async (q: string) =>
    (
      (
        await u.inject({
          method: "GET",
          url: `/v1/namespaces/asistente/claude/memory?q=${encodeURIComponent(q)}`,
        })
      ).json() as { items: { content: string }[] }
    ).items.map((i) => i.content);

  it("ranks by ts_rank across words, not substring order", async () => {
    const r = await search("coche Mazda");
    expect(r[0]).toBe("Su coche es un Mazda rojo");
    expect(r).toContain("Vive en Caracas y su coche anterior era un Fiat");
    expect(r).not.toContain("Le gusta el café");
  });
  // Review fix: q with no searchable term used to send to_tsquery('simple', "''")
  // → "syntax error in tsquery" → 500. Now: 200 with no results.
  it.each(["a", "x", "a b", "?", "& | !", "'", "a'", "é"])("q=%j → 200 and no results, never a tsquery error", async (q) => {
    const res = await u.inject({ method: "GET", url: `/v1/namespaces/asistente/claude/memory?q=${encodeURIComponent(q)}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toEqual([]);
  });
  it("whitespace-only q behaves like no q (unfiltered list), not a 500", async () => {
    const res = await u.inject({ method: "GET", url: `/v1/namespaces/asistente/claude/memory?q=${encodeURIComponent("   ")}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toHaveLength(4);
  });
  it("stopword-only q keeps the documented fallback (searches the stopwords) and never 500s", async () => {
    for (const q of ["the of", "el de la", "qué"]) {
      const res = await u.inject({ method: "GET", url: `/v1/namespaces/asistente/claude/memory?q=${encodeURIComponent(q)}` });
      expect(res.statusCode).toBe(200);
    }
    expect(await search("el")).toContain("Le gusta el café");
  });
  it("falls back to trigrams for typos", async () => {
    expect(await search("Mazdaa")).toContain("Su coche es un Mazda rojo");
  });

  it("un byte NUL en q o en el slug no llega a Postgres (antes, 500)", async () => {
    const status = async (method: "GET" | "PATCH" | "DELETE", url: string) =>
      (
        await u.inject({ method, url, ...(method === "PATCH" ? { payload: { slug: "otro" } } : {}) })
      ).statusCode;
    expect(await status("GET", "/v1/namespaces/asistente/claude/memory?q=co%00che")).toBe(400);
    // El slug se decodifica dos veces: %2500 también acaba en NUL.
    for (const slug of ["a%00", "a%2500"]) {
      expect(await status("GET", `/v1/namespaces/${slug}/memory`), slug).toBe(404);
      expect(await status("PATCH", `/v1/namespaces/${slug}`), slug).toBe(404);
      expect(await status("DELETE", `/v1/namespaces/${slug}`), slug).toBe(404);
    }
  });

  it("un slug con un escape mal formado o un id que no es UUID es un 404 (antes, 500)", async () => {
    const status = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) =>
      (await u.inject({ method, url, ...(payload ? { payload } : {}) })).statusCode;
    const id = "00000000-0000-4000-8000-000000000000";
    // El router ya decodifica una vez: a%25 llega al handler como "a%".
    for (const slug of ["a%25", "a%25zz", "a%25E0%25A4"]) {
      expect(await status("GET", `/v1/namespaces/${slug}/memory`), slug).toBe(404);
      expect(await status("POST", `/v1/namespaces/${slug}/memory`, { content: "x" }), slug).toBe(404);
      expect(await status("PATCH", `/v1/namespaces/${slug}/memory/${id}`, { content: "x" }), slug).toBe(404);
      expect(await status("PATCH", `/v1/namespaces/${slug}`, { slug: "otro" }), slug).toBe(404);
      expect(await status("DELETE", `/v1/namespaces/${slug}`), slug).toBe(404);
      expect(await status("GET", `/v1/export/namespace/${slug}.md`), slug).toBe(404);
    }
    // Un slug válido con la "/" escapada una o dos veces sigue funcionando.
    for (const slug of ["asistente%2Fclaude", "asistente%252Fclaude"]) {
      expect(await status("GET", `/v1/namespaces/${slug}/memory`), slug).toBe(200);
    }
    // Un salto de línea en el slug (el "." de una regex no lo cruza).
    for (const slug of ["a%0Ab", "a%E2%80%A8b"]) {
      expect(await status("PATCH", `/v1/namespaces/${slug}/memory/${id}`, { content: "x" }), slug).toBe(404);
    }
    // 36 caracteres del alfabeto de un UUID, pero no un UUID.
    for (const bad of ["-".repeat(36), "a".repeat(36)]) {
      expect(await status("PATCH", `/v1/namespaces/asistente/claude/memory/${bad}`, { content: "x" }), bad).toBe(404);
    }
  });
});
