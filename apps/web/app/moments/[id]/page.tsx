import type {
  ContextMomentWithMedia,
  EnrichmentMeta,
  EnrichmentVersionsResponse,
  ListProjectsResponse,
} from "@nova/schema";
import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { ConfirmSubmit } from "../../components/ConfirmSubmit";
import { SubmitButton } from "../../components/SubmitButton";
import { API_URL, apiGet, apiSend, authHeaders } from "../../lib/api";

export const dynamic = "force-dynamic";

/**
 * One moment, whole: full screenshot, page text, intent, enrichment and its
 * version history (M10 API, no UI until now), with link/select/delete.
 * The timeline and project pages link here.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function linkMoment(formData: FormData) {
  "use server";
  const id = formData.get("id");
  const projectId = formData.get("project_id");
  if (typeof id !== "string" || typeof projectId !== "string") return;
  await apiSend("PATCH", `/v1/context/moments/${id}`, {
    project_id: projectId === "" ? null : projectId,
  });
  revalidatePath(`/moments/${id}`);
  revalidatePath("/");
  revalidatePath("/projects");
}

async function selectVersion(formData: FormData) {
  "use server";
  const id = formData.get("id");
  const version = Number(formData.get("version"));
  if (typeof id !== "string" || !Number.isInteger(version) || version < 1) return;
  await apiSend("POST", `/v1/context/moments/${id}/enrichment/select`, { version });
  revalidatePath(`/moments/${id}`);
  revalidatePath("/");
}

async function deleteMoment(formData: FormData) {
  "use server";
  const id = formData.get("id");
  if (typeof id !== "string") return;
  await apiSend("DELETE", `/v1/context/moments/${id}`);
  revalidatePath("/");
  revalidatePath("/projects");
  redirect("/");
}

/**
 * Tell the API this moment was opened, and whether from a search result
 * (`?from=search`, set by the search results list) or by browsing. It feeds
 * the theory's falsification test (ops:report `intent_split`). Best effort:
 * the page never waits on it to fail, and never shows its outcome. Re-renders
 * after an edit on this page report again; the API keeps one row per moment.
 */
async function reportOpen(id: string, from: string | string[] | undefined): Promise<void> {
  try {
    await fetch(`${API_URL}/v1/context/moments/${id}/opens`, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json", ...(await authHeaders()) },
      body: JSON.stringify({ source: from === "search" ? "search" : "browse" }),
    });
  } catch {
    /* instrumentation only */
  }
}

function tagsOf(enrichment: unknown): string[] {
  const tags = (enrichment as { tags?: unknown } | null)?.tags;
  return Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [];
}

export default async function MomentDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string | string[] }>;
}) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const { from } = await searchParams;

  const [momentResult, projectsResult, historyResult] = await Promise.all([
    apiGet<ContextMomentWithMedia & { enrichment_meta?: EnrichmentMeta | null }>(
      `/v1/context/moments/${id}`,
    ),
    apiGet<ListProjectsResponse>("/v1/projects"),
    apiGet<EnrichmentVersionsResponse>(`/v1/context/moments/${id}/enrichment/versions`),
    reportOpen(id, from),
  ]);
  if (!momentResult.ok) {
    // The API answers 404 for missing AND for other users' moments alike.
    if (momentResult.message.endsWith(" 404")) notFound();
    return <div className="error-banner">{momentResult.message}</div>;
  }
  const m = momentResult.data;
  const projects = projectsResult.ok ? projectsResult.data.items : [];
  const history = historyResult.ok ? historyResult.data : null;

  const title = m.source_meta.title ?? "Untitled capture";
  const shot = m.media?.[0];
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
  const projectName = projects.find((p) => p.id === m.project_id)?.name ?? null;
  const tags = tagsOf(m.enrichment);

  return (
    <>
      <p>
        <a href="/">← Timeline</a>
        {m.project_id && (
          <>
            {" · "}
            <a href={`/projects/${m.project_id}`}>{projectName ?? "project"}</a>
          </>
        )}
      </p>
      <h2>
        {title}
        {m.intent_parsed && (
          <span className="badge">{m.intent_parsed.action_type.replace(/_/g, " ")}</span>
        )}
        {m.enrichment_status && m.enrichment_status !== "completed" && (
          <span className={`badge enrich-${m.enrichment_status}`}>{m.enrichment_status}</span>
        )}
      </h2>
      <p className="muted">
        {new Date(m.captured_at).toLocaleString()} ·{" "}
        {m.source_mode === "live_context" ? "live session" : "capture"} · redaction{" "}
        {m.redaction_state}
      </p>
      {m.source_meta.url && (
        <div className="moment-url">
          <a href={m.source_meta.url} target="_blank" rel="noreferrer">
            {m.source_meta.url}
          </a>
        </div>
      )}

      {shot ? (
        <a href={`/media/${shot.id}`} target="_blank" rel="noreferrer">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            className="moment-detail-shot"
            src={`/media/${shot.id}`}
            alt={`Screenshot of ${title}`}
            width={shot.width ?? undefined}
            height={shot.height ?? undefined}
            // The small one is already here from the timeline: it holds the place until the full one lands.
            style={
              shot.thumbnail_url
                ? { backgroundImage: `url(/media/${shot.id}?variant=thumb)` }
                : undefined
            }
          />
        </a>
      ) : typeof legacyShot === "string" ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img className="moment-detail-shot" src={legacyShot} alt={`Screenshot of ${title}`} />
      ) : blockedNote ? (
        <div className="media-note">{blockedNote}</div>
      ) : null}

      {m.intent_text && <p className="moment-intent">“{m.intent_text}”</p>}
      {m.summary && <p>{m.summary}</p>}
      {tags.length > 0 && (
        <p>
          {tags.map((t) => (
            <span className="badge" key={t}>
              {t}
            </span>
          ))}
        </p>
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

      {m.extracted_text && (
        <details className="moment-text">
          <summary>Page text ({m.extracted_text.length.toLocaleString()} characters)</summary>
          <pre>{m.extracted_text}</pre>
        </details>
      )}

      <h3>Enrichment history</h3>
      {!history ? (
        <p className="muted">Could not load the enrichment history.</p>
      ) : history.versions.length === 0 ? (
        <p className="muted">No enrichment versions recorded for this moment.</p>
      ) : (
        <>
          {history.current_version === null && (
            <p className="muted">
              The current enrichment matches none of the recorded versions.
            </p>
          )}
          {history.versions.map((v) => {
            const isCurrent = v.version === history.current_version;
            const vTags = tagsOf(v.enrichment);
            return (
              <div className="task-row" key={v.version}>
                <span className="task-title">
                  v{v.version}
                  {isCurrent && <span className="badge status-done">current</span>}
                  {v.summary ? ` — ${v.summary}` : ""}
                </span>
                <span className="task-meta">
                  {v.provider ?? "unknown"}
                  {v.model ? ` (${v.model})` : ""} · {new Date(v.created_at).toLocaleString()}
                  {vTags.length > 0 ? ` · ${vTags.join(", ")}` : ""}
                </span>
                {!isCurrent && (
                  <form action={selectVersion} className="task-toggle">
                    <input type="hidden" name="id" value={m.id} />
                    <input type="hidden" name="version" value={v.version} />
                    <SubmitButton>Use this version</SubmitButton>
                  </form>
                )}
              </div>
            );
          })}
        </>
      )}

      <form action={deleteMoment} className="moment-delete">
        <input type="hidden" name="id" value={m.id} />
        <ConfirmSubmit message="Delete this moment and everything derived from it (tasks, actions, embeddings)? This cannot be undone.">
          Delete
        </ConfirmSubmit>
      </form>
    </>
  );
}
