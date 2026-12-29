import type { ListProjectsResponse, ReviewMoment, WeeklyReviewResponse } from "@nova/schema";
import { revalidatePath } from "next/cache";
import { API_URL, apiGet, authHeaders } from "../lib/api";

export const dynamic = "force-dynamic";

/**
 * Weekly review (ROADMAP Horizon 2 risk: "alpha users capture but never
 * revisit"). One page to close the week: sort what landed without a project,
 * see captures nothing has brought back, and clear open tasks/approvals.
 *
 * Resurfaced captures deliberately link to the source page and project, not
 * to a search: a search would log a retrieval (moment_retrievals) and inflate
 * the THEORY §6 falsification metric with clicks this page itself prompted.
 */

async function linkMoment(formData: FormData) {
  "use server";
  const id = formData.get("id");
  const projectId = formData.get("project_id");
  if (typeof id !== "string" || typeof projectId !== "string" || projectId === "") return;
  await fetch(`${API_URL}/v1/context/moments/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", ...(await authHeaders()) },
    body: JSON.stringify({ project_id: projectId }),
  });
  revalidatePath("/review");
  revalidatePath("/");
  revalidatePath("/projects");
}

function MomentRow({
  m,
  projects,
  assign,
}: {
  m: ReviewMoment;
  projects: ListProjectsResponse["items"];
  assign: boolean;
}) {
  return (
    <article className="moment-card">
      <div className="moment-body">
        <p className="moment-title">
          {m.title}
          {m.source_mode === "live_context" && <span className="badge">live session</span>}
        </p>
        {m.summary && <p className="muted">{m.summary}</p>}
        {m.intent_text && <p className="moment-intent">“{m.intent_text}”</p>}
        <div className="muted">
          {new Date(m.captured_at).toLocaleString()}
          {" · "}
          {m.project_id ? (
            <a href={`/projects/${m.project_id}`}>{m.project_name ?? "project"}</a>
          ) : (
            "no project"
          )}
          {m.url && (
            <>
              {" · "}
              <a href={m.url} target="_blank" rel="noreferrer">
                open source page
              </a>
            </>
          )}
        </div>
        {assign && (
          <form action={linkMoment} className="moment-link">
            <input type="hidden" name="id" value={m.id} />
            <label>
              Project
              <select name="project_id" defaultValue="">
                <option value="" disabled>
                  — choose —
                </option>
                {projects
                  .filter((p) => p.id !== m.project_id)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            </label>
            <button type="submit">Link</button>
          </form>
        )}
      </div>
    </article>
  );
}

export default async function WeeklyReviewPage() {
  const [reviewResult, projectsResult] = await Promise.all([
    apiGet<WeeklyReviewResponse>("/v1/review/weekly"),
    apiGet<ListProjectsResponse>("/v1/projects"),
  ]);
  if (!reviewResult.ok) return <div className="error-banner">{reviewResult.message}</div>;
  if (!projectsResult.ok) return <div className="error-banner">{projectsResult.message}</div>;
  const r = reviewResult.data;
  const projects = projectsResult.data.items;
  const s = r.stats;

  const nothingToDo =
    s.captures === 0 &&
    r.resurface.length === 0 &&
    r.open_tasks.length === 0 &&
    s.pending_approvals === 0;

  return (
    <>
      <h2>Your week</h2>
      <p className="muted">
        {new Date(r.window.start).toLocaleDateString()} –{" "}
        {new Date(r.window.end).toLocaleDateString()} (last {r.window.days} days)
      </p>
      <p>
        {s.captures} capture{s.captures === 1 ? "" : "s"} · {s.linked_captures} linked to a
        project · {s.tasks_completed} task{s.tasks_completed === 1 ? "" : "s"} done
        {s.pending_approvals > 0 && (
          <>
            {" · "}
            <a href="/approvals">
              {s.pending_approvals} approval{s.pending_approvals === 1 ? "" : "s"} waiting
            </a>
          </>
        )}
      </p>
      {r.by_project.length > 0 && (
        <p className="muted">
          {r.by_project.map((p, i) => (
            <span key={p.project_id}>
              {i > 0 && " · "}
              <a href={`/projects/${p.project_id}`}>{p.name}</a> {p.captures}
            </span>
          ))}
        </p>
      )}

      {nothingToDo && (
        <div className="empty">
          <p>Nothing to review this week.</p>
          <p className="muted">
            Capture a page from the extension and it will show up here at the end of the week.
          </p>
        </div>
      )}

      {r.needs_project.length > 0 && (
        <section>
          <h3>Needs a project ({s.needs_project})</h3>
          <p className="muted">
            Captured this week without a project or left in Inbox. Linking them is what makes
            them findable by project later.
          </p>
          {r.needs_project.map((m) => (
            <MomentRow key={m.id} m={m} projects={projects} assign />
          ))}
          {s.needs_project > r.needs_project.length && (
            <p className="muted">
              {s.needs_project - r.needs_project.length} more —{" "}
              <a href="/?project=unlinked">see unlinked captures</a> (Inbox ones are under the
              Inbox project).
            </p>
          )}
        </section>
      )}

      {r.resurface.length > 0 && (
        <section>
          <h3>Captured, never found again ({s.forgotten_captures})</h3>
          <p className="muted">
            From the four weeks before this one. No search has brought these back yet — still
            useful, or safe to let go?
          </p>
          {r.resurface.map((m) => (
            <MomentRow key={m.id} m={m} projects={projects} assign={false} />
          ))}
        </section>
      )}

      {r.open_tasks.length > 0 && (
        <section>
          <h3>Open tasks ({s.open_tasks})</h3>
          {r.open_tasks.map((t) => (
            <div className="task-row" key={t.id}>
              <span className="task-title">{t.title}</span>
              {t.priority !== "normal" && (
                <span className={`task-meta priority-${t.priority}`}>{t.priority}</span>
              )}
              <span className="task-meta">{t.project_name ?? "no project"}</span>
              <span className="task-meta">{new Date(t.created_at).toLocaleDateString()}</span>
            </div>
          ))}
          {s.open_tasks > r.open_tasks.length && (
            <p className="muted">
              <a href="/tasks">All {s.open_tasks} open tasks</a>
            </p>
          )}
        </section>
      )}
    </>
  );
}
