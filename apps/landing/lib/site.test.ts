import assert from "node:assert/strict";
import { test } from "node:test";
import { siteUrl } from "./site.ts";

test("la dirección propia manda; si no, la de producción de Vercel", () => {
  assert.equal(siteUrl({ LANDING_URL: "https://nova.example", VERCEL_PROJECT_PRODUCTION_URL: "x.vercel.app" })?.href, "https://nova.example/");
  assert.equal(siteUrl({ VERCEL_PROJECT_PRODUCTION_URL: "x.vercel.app" })?.href, "https://x.vercel.app/");
});

test("sin dirección, o con una que no lo es, la página se compila igual", () => {
  assert.equal(siteUrl({}), undefined);
  assert.equal(siteUrl({ LANDING_URL: "nova.example" }), undefined);
});
