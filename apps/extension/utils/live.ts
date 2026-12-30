import { framesAllowed, isStricter, LiveBuffer, type CaptureMode } from "@nova/context-engine";
import {
  LIVE_LIMITS,
  type LiveAnswerRating,
  type LiveAnswerRequest,
  type LiveAnswerResult,
  type LiveQaExchange,
} from "@nova/schema";
import type { CreateContextMomentRequest } from "@nova/schema";
import {
  extractPageContext,
  downscaleDataUrl,
  LIVE_FRAME_MAX_WIDTH,
  LIVE_FRAME_QUALITY,
  NO_TAB_ACCESS_HINT,
  type PageContext,
} from "./capture.js";
import { authFetch, type ExtensionSettings } from "./api.js";
import type { PurgeReason } from "./context-ring.js";
import { LIVE_FREEZE_AND_SUMMARY } from "./flags.js";
import { LiveInvocation } from "./live-invocation.js";
import { buildLiveSessionSummary, type LiveSessionSummary } from "./live-session-summary.js";
import { purgeReasonFor } from "./live-session.js";

/**
 * Live Context Session controller (M3). Explicit lifecycle: the user starts
 * it, a visible indicator runs the whole time, and it ends on stop, on the
 * 30-minute hard cap, when the side panel goes away, or when its tab is
 * closed, moved or navigated to another origin — taking the buffer with it.
 * The buffer is scoped to that one tab (docs/CONTEXT_BUFFER.md §3.1, §6).
 * Frame sampling uses chrome.tabs.captureVisibleTab (the safest available
 * API needing no new permissions); no continuous video capture, no audio, no
 * background recording.
 *
 * With LIVE_FREEZE_AND_SUMMARY on (utils/flags.ts), questions and "save this"
 * read a frozen snapshot (utils/live-invocation.ts) and an explicit end
 * returns a session summary. Off, none of that is created.
 */

const FRAME_INTERVAL_MS = 5_000;
const TEXT_INTERVAL_MS = 10_000;
const OFF_TAB_NOTICE =
  "Frames paused — Nova only observes the tab where this session started.";

/** Why a session ended on its own: its surface is gone. */
export type SurfaceLostReason = "tab_closed" | "tab_moved" | "navigated";

/** A Q&A exchange as the panel shows it. `answerId` null = cannot be rated. */
export interface RatedQaExchange extends LiveQaExchange {
  answerId: string | null;
  rating: LiveAnswerRating | null;
  /** A vote on this answer is being sent: no other can start meanwhile. */
  ratingInFlight: boolean;
}

interface RatingEntry {
  answerId: string;
  rating: LiveAnswerRating | null;
  inFlight: boolean;
}

export interface LiveSessionState {
  active: boolean;
  startedAt: number;
  remainingMs: number;
  frames: number;
  texts: number;
  bytes: number;
  qa: RatedQaExchange[];
  page: { url: string | null; title: string | null };
  lastError: string | null;
  /** Only with the flag on: when the held snapshot was frozen, or null. */
  frozenAt?: number | null;
}

export interface LiveSessionOptions {
  /** Defaults to the build flag. */
  freezeAndSummary?: boolean;
  /** Monotonic ms for the ring. Defaults to performance.now(). */
  clock?: () => number;
}

/** The ends the user is shown a summary for. */
export type ExplicitEndReason = "manual" | "limit" | "panic";

function originOf(url: string | undefined): string | null {
  return url && URL.canParse(url) ? new URL(url).origin : null;
}

export class LiveSession {
  private buffer: LiveBuffer | null = null;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private textTimer: ReturnType<typeof setInterval> | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private tabId: number | null = null;
  private windowId: number | null = null;
  private page: PageContext | null = null;
  private origin: string | null = null;
  /** Tab switches seen in the session window: a frame that spans one is dropped. */
  private activations = 0;
  private unwatch: (() => void) | null = null;
  private lastError: string | null = null;
  /** Kept beside the buffer, not in it: exchanges are resent as context and
   * saved with moments, and neither should carry rating data. */
  private ratings = new WeakMap<LiveQaExchange, RatingEntry>();
  onUpdate: (() => void) | null = null;
  onExpired: ((summary: LiveSessionSummary | null) => void) | null = null;
  onSurfaceLost: ((reason: SurfaceLostReason) => void) | null = null;
  private captureMode: CaptureMode = "full";
  readonly freezeAndSummary: boolean;
  private readonly clock: () => number;
  private invocation: LiveInvocation | null = null;
  private freezing: Promise<number | null> | null = null;

  constructor(options: LiveSessionOptions = {}) {
    this.freezeAndSummary = options.freezeAndSummary ?? LIVE_FREEZE_AND_SUMMARY;
    this.clock = options.clock ?? (() => performance.now());
  }

  /** Applies at once: frames already buffered under a looser setting go. */
  setCaptureMode(mode: CaptureMode): void {
    const stricter = isStricter(mode, this.captureMode);
    this.captureMode = mode;
    if (!stricter) return;
    this.buffer?.dropFrames();
    this.invocation?.dropFrames();
    this.onUpdate?.();
  }

  get active(): boolean {
    return this.buffer !== null;
  }

  state(): LiveSessionState | null {
    if (!this.buffer) return null;
    const size = this.buffer.size();
    return {
      active: true,
      startedAt: this.buffer.startedAt,
      remainingMs: this.buffer.remainingMs(Date.now()),
      frames: size.frames,
      texts: size.texts,
      bytes: size.bytes,
      qa: this.buffer.recentQa().map((x) => {
        const entry = this.ratings.get(x);
        return {
          ...x,
          answerId: entry?.answerId ?? null,
          rating: entry?.rating ?? null,
          ratingInFlight: entry?.inFlight ?? false,
        };
      }),
      page: { url: this.page?.url ?? null, title: this.page?.title ?? null },
      lastError: this.lastError,
      ...(this.invocation ? { frozenAt: this.invocation.frozenAt } : {}),
    };
  }

  /** Resolves to true when the session is running, false when it ended while
   * its first samples were being taken. */
  async start(): Promise<boolean> {
    if (this.buffer) return true;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.windowId) throw new Error("No active tab for a live session.");
    this.tabId = tab.id;
    this.windowId = tab.windowId;
    this.origin = originOf(tab.url);
    const buffer = new LiveBuffer(Date.now());
    this.buffer = buffer;
    this.invocation = this.freezeAndSummary ? new LiveInvocation(this.clock) : null;
    this.lastError = null;
    // Before the first samples, so nothing that happens during them is missed.
    this.unwatch = this.watchTab(tab.id, tab.windowId);

    const textRead = await this.sampleText(); // immediate first samples
    const frameRead = await this.sampleFrame();
    if (this.buffer !== buffer) return false; // ended while starting
    if (!textRead && !frameRead) {
      this.stop();
      throw new Error(NO_TAB_ACCESS_HINT);
    }

    this.frameTimer = setInterval(() => void this.sampleFrame(), FRAME_INTERVAL_MS);
    this.textTimer = setInterval(() => void this.sampleText(), TEXT_INTERVAL_MS);
    // Hard stop at the session cap — never runs longer, even if forgotten.
    this.expiryTimer = setTimeout(() => {
      // Not inside the call below: `?.()` skips its arguments with no handler.
      const summary = this.end("limit");
      this.onExpired?.(summary);
    }, LIVE_LIMITS.sessionMaxMs);
    return true;
  }

  /** An explicit end: stop(), then the summary of the purged session. Null
   * with the flag off or with no session running. */
  end(reason: ExplicitEndReason): LiveSessionSummary | null {
    const invocation = this.invocation;
    if (!invocation) {
      this.stop();
      return null;
    }
    const facts = invocation.facts();
    const page = this.page ? { url: this.page.url, title: this.page.title } : null;
    this.stop(purgeReasonFor(reason));
    const built = buildLiveSessionSummary({
      ...facts,
      endReason: reason,
      page,
      bufferPurged: invocation.purged && this.buffer === null,
    });
    return built.ok ? built.summary : null;
  }

  /** Ends the session and destroys the buffer. Only explicitly saved
   * moments (already POSTed) survive. */
  stop(reason: PurgeReason = "surface_close"): void {
    if (this.frameTimer) clearInterval(this.frameTimer);
    if (this.textTimer) clearInterval(this.textTimer);
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.frameTimer = this.textTimer = this.expiryTimer = null;
    this.unwatch?.();
    this.unwatch = null;
    this.buffer?.clear();
    this.buffer = null;
    this.invocation?.end(reason);
    this.invocation = null;
    this.tabId = null;
    this.page = null;
    this.origin = null;
  }

  private watchTab(tabId: number, windowId: number): () => void {
    const onActivated = (info: { windowId: number }) => {
      if (info.windowId === windowId) this.activations++;
    };
    const onRemoved = (id: number) => {
      if (id === tabId) this.loseSurface("tab_closed");
    };
    const onDetached = (id: number) => {
      if (id === tabId) this.loseSurface("tab_moved");
    };
    const onUpdated = (id: number, change: { status?: string }) => {
      if (id === tabId && change.status === "complete") void this.checkNavigation();
    };
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.onDetached.addListener(onDetached);
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      chrome.tabs.onDetached.removeListener(onDetached);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }

  private loseSurface(reason: SurfaceLostReason): void {
    if (!this.buffer) return;
    this.stop();
    this.onSurfaceLost?.(reason);
  }

  /** A page finished loading in the session tab. A cross-origin navigation
   * revokes activeTab, which shows up here as a failed read (sampleText
   * itself handles a readable page on another origin). Failing to read ends
   * the session: the surface can no longer be vouched for. */
  private async checkNavigation(): Promise<void> {
    const buffer = this.buffer;
    const read = await this.sampleText();
    if (this.buffer === buffer && !read) this.loseSurface("navigated");
  }

  /** The session tab if the window is showing it, else null. Ends the session
   * when the tab is already on another origin: `complete` can come much later
   * (or never), and by then the user may have granted access to the new site.
   * Chrome only exposes `url` while Nova has access to the tab. */
  private async tabOnScreen(): Promise<{ origin: string | null } | null> {
    if (this.tabId == null) return null;
    try {
      const tab = await chrome.tabs.get(this.tabId);
      const origin = originOf(tab.url);
      if (origin !== null && this.origin !== null && origin !== this.origin) {
        this.loseSurface("navigated");
        return null;
      }
      return tab.active && tab.windowId === this.windowId ? { origin } : null;
    } catch {
      return null;
    }
  }

  /** Resolves to true when a frame entered the buffer. */
  private async sampleFrame(): Promise<boolean> {
    const buffer = this.buffer;
    if (!buffer || this.windowId == null) return false;
    if (buffer.expired(Date.now())) return false;
    if (!framesAllowed(this.captureMode)) return false; // text-only mode: no frames
    const mode = this.captureMode;
    let added = false;
    try {
      // captureVisibleTab photographs whatever tab the window shows, so the
      // session tab must be on screen before AND after, with no switch between.
      const activations = this.activations;
      const before = await this.tabOnScreen();
      if (this.buffer !== buffer) return false;
      if (!before) {
        this.lastError = OFF_TAB_NOTICE;
        this.onUpdate?.();
        return false;
      }
      const raw = await chrome.tabs.captureVisibleTab(this.windowId, {
        format: "jpeg",
        quality: 60,
      });
      const after = await this.tabOnScreen();
      // No origin after = access revoked meanwhile: the image may already show
      // the page the tab navigated to.
      if (!after?.origin || this.activations !== activations) return false;
      // M19A (D-10): frames must also clear the server's analysis floor. A
      // frame the server cannot certify is DROPPED before reaching the model
      // (redactFrames), so a 640px frame would silently remove all visual
      // context from live Q&A. LIVE_FRAME_MAX_WIDTH keeps frames scannable;
      // the buffer's own byte budget still bounds memory.
      const small = await downscaleDataUrl(
        raw,
        LIVE_FRAME_MAX_WIDTH,
        LIVE_FRAME_QUALITY,
        mode === "blurred",
      );
      if (this.buffer !== buffer) return false;
      if (isStricter(this.captureMode, mode)) return false; // changed meanwhile
      buffer.addFrame(small, Date.now());
      this.invocation?.addFrame(small, { url: this.page?.url, title: this.page?.title });
      this.lastError = null;
      added = true;
    } catch {
      // Permission lapse (navigation) or protected page: session continues
      // with text-only context; surfaced in the UI.
      this.lastError = "Frame capture unavailable — continuing with text only.";
    }
    this.onUpdate?.();
    return added;
  }

  /** Resolves to true when the session tab could be read. */
  private async sampleText(): Promise<boolean> {
    const buffer = this.buffer;
    if (!buffer || this.tabId == null) return false;
    let read = false;
    try {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId: this.tabId },
        func: extractPageContext,
      });
      if (this.buffer !== buffer) return false;
      const page = injection?.result as PageContext | undefined;
      if (page) {
        const origin = new URL(page.url).origin;
        if (this.origin !== null && origin !== this.origin) {
          this.loseSurface("navigated");
          return false;
        }
        this.origin = origin;
        this.page = page;
        buffer.addText(page.main_text, Date.now());
        read = true;
      }
    } catch {
      this.lastError = "Text extraction unavailable on this page.";
    }
    this.onUpdate?.();
    return read;
  }

  /**
   * The user invoked Nova (flag on): freeze what is on screen now. A held
   * snapshot stays as it is until dismiss(), a save or the end of the session.
   * Resolves to the generation this call froze, or null if it froze nothing.
   */
  async invoke(): Promise<number | null> {
    if (this.freezing) {
      await this.freezing;
      return null;
    }
    if (!this.invocation || this.invocation.held) return null;
    this.freezing = this.freezeWithFreshFrame();
    try {
      return await this.freezing;
    } finally {
      this.freezing = null;
    }
  }

  /** Release the snapshot (bytes zeroed). The session keeps buffering. */
  dismiss(generation?: number): void {
    if (!this.invocation) return;
    this.invocation.release(generation);
    this.onUpdate?.();
  }

  private async freezeWithFreshFrame(): Promise<number | null> {
    const buffer = this.buffer;
    await this.sampleFrame();
    return this.buffer === buffer ? this.freezeNow() : null;
  }

  private freezeNow(): number | null {
    if (!this.buffer || !this.invocation) return null;
    const generation = this.invocation.freeze({
      url: this.page?.url,
      title: this.page?.title,
      viewport: this.page?.viewport,
      snippets: this.buffer.recentTextSnippets(),
      latestText: this.buffer.saveSegment(Date.now()).textSnippets.at(-1) ?? "",
    });
    if (generation !== null) this.onUpdate?.();
    return generation;
  }

  /** Ask a question grounded in the current buffer. */
  async ask(settings: ExtensionSettings, question: string): Promise<LiveAnswerResult> {
    const buffer = this.buffer;
    if (!buffer) throw new Error("No active live session.");
    const invocation = this.invocation;
    // Fresh frame at question time so the answer sees "now". With the flag on,
    // "now" is the invocation: a held snapshot is not refreshed.
    if (invocation) await this.invoke();
    else await this.sampleFrame();
    if (this.buffer !== buffer) {
      throw new Error("The live session ended before the question was sent.");
    }
    let body: LiveAnswerRequest;
    if (invocation) {
      const frozen = invocation.question(question, buffer.recentQa());
      if (!frozen.ok) {
        if (frozen.empty) this.dismiss();
        throw new Error(frozen.message);
      }
      body = frozen.request;
    } else {
      body = {
        question,
        context: {
          url: this.page?.url ?? null,
          title: this.page?.title ?? null,
          frames: buffer.recentFrames(),
          text_snippets: buffer.recentTextSnippets(),
          recent_qa: buffer.recentQa(),
          session_started_at: new Date(buffer.startedAt).toISOString(),
        },
      };
    }
    const res = await authFetch(settings, "/v1/live/answers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status === 503) {
      throw new Error("Live Q&A is not enabled on the API (needs ANTHROPIC_API_KEY).");
    }
    if (!res.ok) throw new Error(`Live Q&A failed (${res.status}).`);
    const answer = (await res.json()) as LiveAnswerResult;
    const exchange: LiveQaExchange = {
      question,
      answer: answer.answer,
      at: new Date().toISOString(),
    };
    // The session may have ended while the answer was on its way.
    if (this.buffer !== buffer) return answer;
    buffer.addQa(exchange);
    invocation?.recordAnswer();
    // Older APIs send no answer_id: those answers simply cannot be rated.
    if (answer.answer_id) {
      this.ratings.set(exchange, {
        answerId: answer.answer_id,
        rating: null,
        inFlight: false,
      });
    }
    this.onUpdate?.();
    return answer;
  }

  /** Thumbs-up/down on one answer. The rating shows only once the API has
   * recorded it; rating again replaces it. One vote per answer at a time: two
   * overlapping ones could be stored in one order and shown in the other. */
  async rate(
    settings: ExtensionSettings,
    answerId: string,
    rating: LiveAnswerRating,
  ): Promise<void> {
    const entry = this.buffer
      ?.recentQa()
      .map((x) => this.ratings.get(x))
      .find((r) => r?.answerId === answerId);
    if (!entry || entry.inFlight) return;
    entry.inFlight = true;
    this.onUpdate?.();
    try {
      const res = await authFetch(settings, `/v1/live/answers/${answerId}/rating`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rating }),
      });
      if (!res.ok) throw new Error(`Rating not recorded (${res.status}).`);
      entry.rating = rating;
    } finally {
      entry.inFlight = false;
      this.onUpdate?.();
    }
  }

  /** Build a Context Moment from the current segment ("save this"). With the
   * flag on, from the frozen snapshot, which the save then releases. */
  buildSaveRequest(note: string, projectId: string | null): CreateContextMomentRequest {
    if (!this.buffer) throw new Error("No active live session.");
    if (this.invocation) return this.buildFrozenSaveRequest(this.invocation, note, projectId);
    const segment = this.buffer.saveSegment(Date.now());
    const latestText = segment.textSnippets[segment.textSnippets.length - 1] ?? "";
    const lastQa = segment.qa[segment.qa.length - 1];
    return {
      source_mode: "live_context",
      source_meta: {
        url: this.page?.url ?? undefined,
        title: this.page?.title || "Live session moment",
        viewport: this.page?.viewport,
      },
      payload: {
        dom_extract: { main_text: latestText || undefined },
        ...(segment.frame ? { screenshot_data_url: segment.frame } : {}),
        live_session: {
          started_at: new Date(segment.startedAt).toISOString(),
          saved_at: new Date(segment.savedAt).toISOString(),
          duration_ms: segment.durationMs,
          frame_count: segment.frameCount,
          qa: segment.qa,
        },
      },
      extracted_text: [this.page?.title, latestText].filter(Boolean).join(". "),
      intent_text: saveIntent(note, lastQa),
      project_id: projectId,
    };
  }

  private buildFrozenSaveRequest(
    invocation: LiveInvocation,
    note: string,
    projectId: string | null,
  ): CreateContextMomentRequest {
    if (!invocation.held) this.freezeNow();
    const qa = this.buffer!.recentQa();
    const request = invocation.saveRequest(saveIntent(note, qa.at(-1)), projectId, qa);
    this.dismiss();
    return request;
  }
}

function saveIntent(note: string, lastQa: LiveQaExchange | undefined): string {
  return (
    note.trim() ||
    (lastQa ? `Save this moment. Context: asked "${lastQa.question}"` : "Save this live moment")
  );
}
