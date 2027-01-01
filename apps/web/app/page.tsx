import {
  capturedAfterFor,
  onboardingStatusResponseSchema,
  parseTimeRange,
  TIME_RANGES,
  type ListContextMomentsResponse,
  type ListProjectsResponse,
  type MemorySearchResponse,
  type OnboardingStatusResponse,
} from "@nova/schema";
import { revalidatePath } from "next/cache";
import { ConfirmSubmit } from "./components/ConfirmSubmit";
import { GetStarted } from "./components/GetStarted";
import { SubmitButton } from "./components/SubmitButton";
import { PUBLIC_API_URL, apiGet, apiPost, apiSend } from "./lib/api";

export const dynamic = "force-dynamic";

async function deleteMoment(formData: FormData) {
  "use server";
  const id = formData.get("id");
  if (typeof id !== "string") return;
  await apiSend("DELETE", `/v1/context/moments/${id}`);
  revalidatePath("/");
  revalidatePath("/projects");
}

async function linkMoment(formData: FormData) {
  "use server";
  const id = formData.get("id");
  const projectId = formData.get("project_id");
  if (typeof id !== "string" || typeof projectId !== "string") return;
  await apiSend("PATCH", `/v1/context/moments/${id}`, {
    project_id: projectId === "" ? null : projectId,
  });
  revalidatePath("/");
  revalidatePath("/projects");
}

export default async function TimelinePage({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string;
    project?: string;
    since?: string;
    before?: string;
    before_id?: string;
  }>;
}) {
  const { q, project, since, before, before_id } = await searchParams;
  const query = q?.trim() || null;
  const projectFilter = project?.trim() || "";
  const link = projectFilter === "unlinked" ? "unlinked" : null;
  const isUuid = (v: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  const projectId = isUuid(projectFilter) ? projectFilter : null;
  const range = parseTimeRange(since);
  const capturedAfter = range ? capturedAfterFor(range) : null;
  const filtered = Boolean(projectId || link || range);
  // Cursor del listado (no de la búsqueda): el par que devolvió la página
  // anterior. Incompleto o malformado = primera página, no un error.
  const cursor =
    !query && before && before_id && isUuid(before_id) ? { before, before_id } : null;

  const projectsResult = await apiGet<ListProjectsResponse>("/v1/projects");
  if (!projectsResult.ok) return <div className="error-banner">{projectsResult.message}</div>;
  const projects = projectsResult.data.items;
  const projectName = new Map(projects.map((p) => [p.id, p.name]));

  let items: Array<
    ListContextMomentsResponse["items"][number] & { score?: number; match?: string }
  >;
  let legsNote: string | null = null;
  let olderHref: string | null = null;
  // Los enlaces de página conservan los filtros de proyecto/vínculo y de tiempo.
  const filterParams = (): URLSearchParams => {
    const p = new URLSearchParams();
    if (projectId) p.set("project", projectId);
    else if (link) p.set("project", link);
    if (range) p.set("since", range);
    return p;
  };

  if (query) {
    const result = await apiPost<MemorySearchResponse>("/v1/memory/search", {
      query,
      limit: 50,
      ...(projectId ? { project_id: projectId } : {}),
      ...(link ? { link } : {}),
      ...(capturedAfter ? { captured_after: capturedAfter } : {}),
    });
    if (!result.ok) return <div className="error-banner">{result.message}</div>;
    items = result.data.items;
    legsNote = result.data.legs.vector
      ? "keyword + semantic search"
      : "keyword search (semantic search needs embeddings)";
  } else {
    const params = new URLSearchParams({ limit: "50" });
    if (projectId) params.set("project_id", projectId);
    if (link) params.set("link", link);
    if (capturedAfter) params.set("captured_after", capturedAfter);
    if (cursor) {
      params.set("before", cursor.before);
      params.set("before_id", cursor.before_id);
    }
    const result = await apiGet<ListContextMomentsResponse>(
      `/v1/context/moments?${params.toString()}`,
    );
    if (!result.ok) return <div className="error-banner">{result.message}</div>;
    items = result.data.items;
    const { next_before, next_before_id } = result.data;
    if (next_before && next_before_id) {
      const p = filterParams();
      p.set("before", next_before);
      p.set("before_id", next_before_id);
      olderHref = `/?${p.toString()}`;
    }
  }
  const newestQs = filterParams().toString();
  const newestHref = newestQs ? `/?${newestQs}` : "/";

  // Primeros pasos (ROADMAP Horizonte 2): con el timeline vacío de verdad (sin
  // búsqueda, filtros ni página), quien aún no ha capturado nunca ve qué paso
  // le falta en vez de un hueco. Si la API no responde o no conoce la ruta,
  // queda el mensaje de siempre.
  let onboarding: OnboardingStatusResponse | null = null;
  if (items.length === 0 && !query && !cursor && !filtered) {
    const result = await apiGet<unknown>("/v1/onboarding");
    const parsed = result.ok ? onboardingStatusResponseSchema.safeParse(result.data) : null;
    if (parsed?.success && !parsed.data.completed) onboarding = parsed.data;
  }
  if (onboarding) return <GetStarted status={onboarding} apiUrl={PUBLIC_API_URL} />;

  return (
    <>
      <form className="search-form" action="/" method="get">
        <input
          type="search"
          name="q"
          placeholder="Search your memory…"
          defaultValue={query ?? ""}
        />
        <select name="project" defaultValue={projectId ?? (link ?? "")} aria-label="Project">
          <option value="">All projects</option>
          <option value="unlinked">Not linked</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select name="since" defaultValue={range ?? ""} aria-label="Time range">
          <option value="">Any time</option>
          {Object.entries(TIME_RANGES).map(([value, { label }]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <button type="submit">Search</button>
      </form>

      {items.length === 0 ? (
        <div className="empty">
          {query ? (
            <p>
              No moments match “{query}”{filtered ? " with these filters" : ""}.
            </p>
          ) : cursor ? (
            <p>
              No older moments. <a href={newestHref}>Back to newest</a>
            </p>
          ) : filtered ? (
            <p>
              No moments match these filters. <a href="/">Show all</a>
            </p>
          ) : (
            <>
              <p>No context moments yet.</p>
              <p className="muted">
                Open the Nova side panel on any page, click “Capture this page”,
                add your instruction, and it will show up here.
              </p>
            </>
          )}
        </div>
      ) : (
        <>
          <p className="muted">
            {items.length} moment{items.length === 1 ? "" : "s"}
            {query
              ? ` matching “${query}” · ${legsNote}`
              : cursor
                ? ", older page"
                : ", newest first"}
          </p>
          {items.map((m, index) => {
            // M8: media pipeline refs first; legacy pre-backfill moments may
            // still carry an inline (already redacted) payload screenshot.
            const mediaShot = (
              m as {
                media?: Array<{
                  id: string;
                  thumbnail_url: string | null;
                  width: number | null;
                  height: number | null;
                }>;
              }
            ).media?.[0];
            const legacyShot = m.payload.screenshot_data_url;
            const imageState = (m.image_redaction?.state as string | undefined) ?? undefined;
            const blockedNote =
              imageState === "blocked_strict"
                ? "Screenshot blocked by strict redaction"
                : imageState === "storage_disabled"
                  ? "Screenshot storage is disabled"
                  : imageState === "media_unavailable"
                    ? "Screenshot dropped — media pipeline unavailable"
                    : null;
            const title = m.source_meta.title ?? "Untitled capture";
            return (
              <article className="moment-card" key={m.id} data-moment={m.id}>
                {mediaShot ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={`/media/${mediaShot.id}${mediaShot.thumbnail_url ? "?variant=thumb" : ""}`}
                    alt={`Screenshot of ${title}`}
                    width={mediaShot.width ?? undefined}
                    height={mediaShot.height ?? undefined}
                    loading={index < 4 ? undefined : "lazy"}
                    decoding="async"
                  />
                ) : typeof legacyShot === "string" ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={legacyShot} alt={`Screenshot of ${title}`} />
                ) : blockedNote ? (
                  <div className="media-note">{blockedNote}</div>
                ) : null}
                <div className="moment-body">
                  <p className="moment-title">
                    {/* `from=search` marks recall-then-open for ops:report (THEORY §6). */}
                    <a href={query ? `/moments/${m.id}?from=search` : `/moments/${m.id}`}>
                      {title}
                    </a>
                    {m.intent_parsed && (
                      <span className="badge">
                        {m.intent_parsed.action_type.replace(/_/g, " ")}
                      </span>
                    )}
                    {m.enrichment_status && m.enrichment_status !== "completed" && (
                      <span className={`badge enrich-${m.enrichment_status}`}>
                        {m.enrichment_status}
                      </span>
                    )}
                  </p>
                  {m.summary && <p className="muted">{m.summary}</p>}
                  {(() => {
                    // M11: enrichment provenance — latest version, provider/
                    // model, and how deep the history goes. Failed/skipped
                    // runs already show as a badge on the title above.
                    const meta = (
                      m as {
                        enrichment_meta?: {
                          latest_version: number;
                          versions: number;
                          provider: string | null;
                          model: string | null;
                          created_at: string;
                        } | null;
                      }
                    ).enrichment_meta;
                    if (!meta) return null;
                    return (
                      <div className="muted enrichment-meta">
                        Enrichment v{meta.latest_version}
                        {meta.provider ? ` · ${meta.provider}` : ""}
                        {meta.model ? ` (${meta.model})` : ""}
                        {" · "}
                        {new Date(meta.created_at).toLocaleDateString()}
                        {meta.versions > 1 ? ` · ${meta.versions - 1} previous` : ""}
                      </div>
                    );
                  })()}
                  {m.source_meta.url && (
                    <div className="moment-url">
                      <a href={m.source_meta.url} target="_blank" rel="noreferrer">
                        {m.source_meta.url}
                      </a>
                    </div>
                  )}
                  <div className="muted">
                    {new Date(m.captured_at).toLocaleString()} ·{" "}
                    {m.source_mode === "live_context" ? "live session" : "capture"}
                    {m.match && m.match !== "filter" ? ` · match: ${m.match}` : ""}
                    {" · "}
                    {m.project_id ? (
                      <a href={`/projects/${m.project_id}`}>
                        {projectName.get(m.project_id) ?? "project"}
                      </a>
                    ) : (
                      "no project"
                    )}
                  </div>
                  {m.intent_text && (
                    <p className="moment-intent">“{m.intent_text}”</p>
                  )}
                  <form action={linkMoment} className="moment-link">
                    <input type="hidden" name="id" value={m.id} />
                    <label>
                      Project
                      <select name="project_id" defaultValue={m.project_id ?? ""} aria-label="Project">
                        <option value="">— none —</option>
                        {projects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <SubmitButton>Save link</SubmitButton>
                  </form>
                  <form action={deleteMoment} className="moment-delete">
                    <input type="hidden" name="id" value={m.id} />
                    <ConfirmSubmit message="Delete this moment and everything derived from it (tasks, actions, embeddings)? This cannot be undone.">
                      Delete
                    </ConfirmSubmit>
                  </form>
                </div>
              </article>
            );
          })}
          {(cursor || olderHref) && (
            <nav className="pager" aria-label="Timeline pages">
              {cursor ? <a href={newestHref}>← Newest</a> : <span />}
              {olderHref && <a href={olderHref}>Older moments →</a>}
            </nav>
          )}
        </>
      )}
    </>
  );
}
