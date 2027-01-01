import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
const auditPage = readFileSync(new URL("../app/audit/page.tsx", import.meta.url), "utf8");
const timelinePage = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
const reviewPage = readFileSync(new URL("../app/review/page.tsx", import.meta.url), "utf8");
const momentPage = readFileSync(new URL("../app/moments/[id]/page.tsx", import.meta.url), "utf8");
const settingsPage = readFileSync(new URL("../app/settings/page.tsx", import.meta.url), "utf8");

/** First declaration block of a selector that is not inside a max-width query. */
function baseBlock(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]+)\\}`));
  if (!match) throw new Error(`missing base rule for ${selector}`);
  return match[1]!;
}

describe("la web cabe en móvil, tablet y escritorio", () => {
  it("la cabecera y la navegación envuelven en cualquier ancho", () => {
    expect(baseBlock(".site-header")).toMatch(/flex-wrap:\s*wrap/);
    expect(baseBlock(".site-nav")).toMatch(/flex-wrap:\s*wrap/);
  });

  it("las filas no aplastan el título cuando un metadato es largo", () => {
    expect(baseBlock(".task-row")).toMatch(/flex-wrap:\s*wrap/);
    expect(baseBlock(".task-title")).toMatch(/min-width:\s*min\(100%,\s*12rem\)/);
    const meta = baseBlock(".task-meta");
    expect(meta).toMatch(/white-space:\s*normal/);
    expect(meta).toMatch(/overflow-wrap:\s*anywhere/);
    expect(meta).not.toMatch(/white-space:\s*nowrap/);
  });

  it("el detalle de auditoría se lee entero, sin recorte a 320 px", () => {
    const detail = baseBlock(".detail-json");
    expect(detail).toMatch(/white-space:\s*normal/);
    expect(detail).toMatch(/overflow-wrap:\s*anywhere/);
    expect(detail).not.toMatch(/text-overflow:\s*ellipsis/);
    expect(detail).not.toMatch(/max-width:\s*320px/);
  });

  it("los desplegables y campos no ensanchan la página", () => {
    expect(css).toMatch(/\.search-form select[\s\S]*?max-width:\s*100%/);
    expect(baseBlock(".search-form input")).toMatch(/min-width:\s*0/);
    expect(baseBlock(".search-form input")).toMatch(/max-width:\s*100%/);
  });

  it("en escritorio grande la columna usa más ancho sin pasar de una medida de lectura", () => {
    expect(css).toMatch(/@media \(min-width:\s*1100px\)\s*\{[^}]*main\s*\{[^}]*max-width:\s*1040px/s);
  });

  it("en tablet la cabecera deja sitio al menú y a la sesión", () => {
    expect(css).toMatch(/@media \(max-width:\s*960px\)/);
    expect(css).toMatch(/@media \(max-width:\s*960px\)[\s\S]*?\.site-nav\s*\{[^}]*width:\s*100%/);
  });

  it("el foco de teclado sigue visible", () => {
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid #6366f1/);
  });

  it("el verde de éxito y de aprobar llega al contraste de texto normal", () => {
    expect(css).toMatch(/--ok:\s*#166534/);
    expect(css).toMatch(/--ok-fill:\s*#166534/);
    expect(baseBlock(".success")).toMatch(/color:\s*var\(--ok\)/);
    expect(css).toMatch(/\.approval-card button\.approve\s*\{[^}]*background:\s*var\(--ok-fill\)/);
  });
});

describe("los desplegables de filtro y enlace tienen nombre", () => {
  it("auditoría nombra el filtro de tipo de evento", () => {
    expect(auditPage).toMatch(/<select[^>]*name="type"[^>]*aria-label="Event type"/);
  });

  it("timeline, revisión, detalle y ajustes nombran sus selects", () => {
    expect(timelinePage).toMatch(/name="project_id"[^>]*aria-label="Project"/);
    expect(reviewPage).toMatch(/name="project_id"[^>]*aria-label="Project"/);
    expect(momentPage).toMatch(/name="project_id"[^>]*aria-label="Project"/);
    expect(settingsPage).toMatch(/aria-label="Default Notion destination"/);
    expect(settingsPage).toMatch(/aria-label="Feedback category"/);
  });
});
