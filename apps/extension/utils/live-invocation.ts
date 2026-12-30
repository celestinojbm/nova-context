/**
 * What a live session keeps to freeze on invocation (docs/CONTEXT_BUFFER.md
 * §5), used by utils/live.ts only when LIVE_FREEZE_AND_SUMMARY is on.
 *
 * Frames go into the 60 s ContextRing. An invocation freezes it (RingFreeze),
 * and the question (ring-qa.ts) and "save this" (ring-promotion.ts) both read
 * that one snapshot until it is released. The ring has no slot for page text,
 * so the visible text LiveSession already samples is frozen next to it, at
 * the same moment, and dropped with it.
 */

import {
  LIVE_LIMITS,
  type CreateContextMomentRequest,
  type LiveAnswerRequest,
  type LiveQaExchange,
} from "@nova/schema";
import { ContextRing, type PurgeReason } from "./context-ring.js";
import { RingFreeze } from "./ring-freeze.js";
import { promoteSlice } from "./ring-promotion.js";
import { buildGroundedQuestion, INSUFFICIENT_CONTEXT_ANSWER } from "./ring-qa.js";

export interface PageAtFreeze {
  url: string | undefined;
  title: string | undefined;
  viewport: { w: number; h: number } | undefined;
  /** Text snippets as a question sends them, oldest first. */
  snippets: string[];
  /** The newest page text, uncut, as a save keeps it. */
  latestText: string;
}

export type FrozenQuestion =
  | { ok: true; request: LiveAnswerRequest }
  /** `empty`: the snapshot has nothing to ground any question in. */
  | { ok: false; message: string; empty: boolean };

function dataUrlBytes(dataUrl: string): Uint8Array | null {
  try {
    const binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export class LiveInvocation {
  private ring: ContextRing;
  private readonly holder = new RingFreeze();
  private page: PageAtFreeze | null = null;
  private readonly startedAt: number;
  private readonly wallStartedAt = Date.now();
  private frames = 0;
  private questionsAnswered = 0;
  private promotions = 0;

  /** `clock` must be monotonic: the ring is not placed on wall-clock time. */
  constructor(private readonly clock: () => number) {
    this.startedAt = clock();
    this.ring = new ContextRing(this.startedAt);
  }

  addFrame(dataUrl: string, meta: { url?: string; title?: string }): void {
    const bytes = dataUrlBytes(dataUrl);
    if (!bytes) return;
    const now = this.clock();
    if (this.ring.pushFrame({ capturedAt: now, bytes, meta }, now).accepted) this.frames++;
    bytes.fill(0);
  }

  get held(): boolean {
    return this.holder.status().state === "frozen";
  }

  /** Wall-clock ms of the held snapshot, or null. */
  get frozenAt(): number | null {
    const { frozenAt } = this.holder.status();
    return frozenAt === null ? null : this.wallStartedAt + (frozenAt - this.startedAt);
  }

  /** The new snapshot's generation; null if refused (already_frozen, purged). */
  freeze(page: PageAtFreeze): number | null {
    const result = this.holder.freeze(this.ring, this.clock());
    if (!result.ok) return null;
    this.page = { ...page, snippets: [...page.snippets] };
    return result.generation;
  }

  /** Zeroize the snapshot. With a generation, only if it is still that one. */
  release(generation?: number): void {
    if (generation !== undefined && this.holder.status().generation !== generation) return;
    this.holder.release();
    this.page = null;
  }

  /** A stricter screenshot setting: no frame taken before it survives. */
  dropFrames(): void {
    this.release();
    this.ring.purge("session_end", this.clock());
    this.ring = new ContextRing(this.startedAt);
  }

  question(question: string, recentQa: LiveQaExchange[]): FrozenQuestion {
    const shown = this.holder.presented();
    const page = this.page;
    if (!shown.ok || !page) {
      return { ok: false, message: INSUFFICIENT_CONTEXT_ANSWER, empty: true };
    }
    const built = buildGroundedQuestion({
      question,
      promoted: shown.snapshot,
      sessionStartedAtWallMs: this.wallStartedAt,
      recentQa,
    });
    if (built.ok) {
      const { context } = built.request;
      const room = LIVE_LIMITS.maxTextSnippets - context.text_snippets.length;
      return {
        ok: true,
        request: {
          question: built.request.question,
          context: {
            ...context,
            url: context.url ?? page.url ?? null,
            title: context.title ?? page.title ?? null,
            text_snippets: [...context.text_snippets, ...page.snippets.slice(-room)],
          },
        },
      };
    }
    if (built.reason !== "insufficient_context") {
      return { ok: false, message: `This question cannot be sent (${built.reason}).`, empty: false };
    }
    // Text-only mode leaves the ring empty; the page text is still grounding.
    if (page.snippets.length === 0) {
      return { ok: false, message: INSUFFICIENT_CONTEXT_ANSWER, empty: true };
    }
    return {
      ok: true,
      request: {
        question,
        context: {
          url: page.url ?? null,
          title: page.title ?? null,
          frames: [],
          text_snippets: page.snippets,
          recent_qa: recentQa,
          session_started_at: new Date(this.wallStartedAt).toISOString(),
        },
      },
    };
  }

  /** "save this" on the held snapshot. Throws if there is nothing to save. */
  saveRequest(
    intent: string,
    projectId: string | null,
    qa: LiveQaExchange[],
  ): CreateContextMomentRequest {
    const shown = this.holder.presented();
    const page = this.page;
    if (!shown.ok || !page) throw new Error("Nothing to save yet.");
    const promotion = promoteSlice({
      promoted: shown.snapshot,
      confirmed: true,
      sessionStartedAtWallMs: this.wallStartedAt,
      note: intent,
      projectId,
      qa,
    });
    if (!promotion.ok && (promotion.reason !== "empty_slice" || !page.latestText)) {
      throw new Error(`Nothing to save (${promotion.reason}).`);
    }
    const wall = (sessionMs: number) =>
      new Date(this.wallStartedAt + (sessionMs - this.startedAt)).toISOString();
    const promoted = promotion.ok ? promotion.request.payload : undefined;
    const request: CreateContextMomentRequest = {
      source_mode: "live_context",
      source_meta: {
        url: page.url,
        title: page.title || "Live session moment",
        viewport: page.viewport,
      },
      payload: {
        dom_extract: { main_text: page.latestText || undefined },
        ...(promoted?.screenshot_data_url
          ? { screenshot_data_url: promoted.screenshot_data_url }
          : {}),
        live_session: promoted?.live_session ?? {
          started_at: wall(this.startedAt),
          saved_at: wall(shown.snapshot.promotedAt),
          duration_ms: Math.max(0, Math.round(shown.snapshot.durationMs)),
          frame_count: 0,
          qa,
        },
      },
      extracted_text: [page.title, page.latestText].filter(Boolean).join(". "),
      intent_text: intent,
      project_id: projectId,
    };
    this.promotions++;
    return request;
  }

  recordAnswer(): void {
    this.questionsAnswered++;
  }

  /** Aggregates for the session summary. No buffer contents. */
  facts(): {
    durationMs: number;
    counters: {
      frames: number;
      transcriptSegments: number;
      questionsAnswered: number;
      promotions: number;
    };
  } {
    return {
      durationMs: Math.max(0, this.clock() - this.startedAt),
      counters: {
        frames: this.frames,
        // Tab audio is not wired (it needs tabCapture).
        transcriptSegments: 0,
        questionsAnswered: this.questionsAnswered,
        promotions: this.promotions,
      },
    };
  }

  /** Session over: the ring and the snapshot are zeroized. */
  end(reason: PurgeReason): void {
    this.ring.purge(reason, this.clock());
    this.holder.discard(reason);
    this.page = null;
  }

  get purged(): boolean {
    return (
      this.ring.status(this.clock()).state === "purged" &&
      this.holder.status().state === "discarded"
    );
  }
}
