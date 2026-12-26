/**
 * Keyboard-shortcut invocation (MVP_SCOPE §3.1, ROADMAP Horizon 1).
 *
 * The background worker receives the command, opens the side panel and leaves
 * a one-shot "capture request" for it; the panel captures with the same code
 * path as its "Capture this page" button. The hand-off goes through
 * chrome.storage.session (memory only, never on disk) because the panel may
 * not exist yet when the key is pressed: a runtime message would be lost.
 *
 * The request holds ids and a timestamp only — no URL, title or content. The
 * shortcut never uploads anything: it stops at the confirm card, like the
 * button does.
 */

export const CAPTURE_COMMAND = "capture-page";
export const CAPTURE_REQUEST_KEY = "captureRequest";

/** A request older than this is dropped: the user pressed the key, nothing
 * visible happened, and a capture later on would be a surprise. */
export const CAPTURE_REQUEST_TTL_MS = 10_000;

export interface CaptureRequest {
  id: string;
  windowId: number;
  tabId: number;
  requestedAt: number;
}

function parseRequest(value: unknown): CaptureRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Record<string, unknown>;
  return typeof r.id === "string" &&
    typeof r.windowId === "number" &&
    typeof r.tabId === "number" &&
    typeof r.requestedAt === "number"
    ? { id: r.id, windowId: r.windowId, tabId: r.tabId, requestedAt: r.requestedAt }
    : null;
}

export type ShortcutPanelState = "idle" | "capturing" | "confirm" | "submitting" | "live";

export interface ShortcutContext {
  /** null while the panel is still loading them. */
  consented: boolean | null;
  connected: boolean | null;
  state: ShortcutPanelState;
  now: number;
}

export type ShortcutDecision =
  | { kind: "capture" }
  /** Keep the request; consent or settings are still loading. */
  | { kind: "wait" }
  /** Discard it. `notice` says why when the screen does not make it obvious. */
  | { kind: "drop"; notice: string | null };

/** What the panel does with a request. It never replaces a draft: the
 * instruction the user already typed or dictated would be lost. */
export function decideShortcut(request: CaptureRequest, ctx: ShortcutContext): ShortcutDecision {
  const age = ctx.now - request.requestedAt;
  if (age < 0 || age > CAPTURE_REQUEST_TTL_MS) return { kind: "drop", notice: null };
  // The onboarding / connect screen is itself the answer. The request must not
  // survive it, or accepting the consent would trigger a capture.
  if (ctx.consented === false || ctx.connected === false) return { kind: "drop", notice: null };
  if (ctx.consented === null || ctx.connected === null) return { kind: "wait" };
  switch (ctx.state) {
    case "idle":
      return { kind: "capture" };
    case "confirm":
      return { kind: "drop", notice: "Save or cancel this capture before starting another one." };
    case "live":
      return {
        kind: "drop",
        notice: "A live session is running — use “Save this moment”, or end it to capture a page.",
      };
    case "capturing":
    case "submitting":
      return { kind: "drop", notice: null };
  }
}

/** Background side. Must run synchronously at worker start-up so the event
 * that wakes the worker is not missed. */
export function registerCaptureShortcut(): void {
  chrome.commands.onCommand.addListener((command, tab) => {
    if (command !== CAPTURE_COMMAND || tab?.id === undefined) return;
    // sidePanel.open() needs the user gesture: nothing may be awaited before it.
    chrome.sidePanel
      .open({ windowId: tab.windowId })
      .catch((err) => console.error("opening the side panel failed", err));
    const request: CaptureRequest = {
      id: crypto.randomUUID(),
      windowId: tab.windowId,
      tabId: tab.id,
      requestedAt: Date.now(),
    };
    chrome.storage.session
      .set({ [CAPTURE_REQUEST_KEY]: request })
      .catch((err) => console.error("capture request failed", err));
  });
}

/** Panel side. Calls back once per request addressed to this panel's window —
 * the one waiting when the panel opened and every later one. */
export function watchCaptureRequests(onRequest: (request: CaptureRequest) => void): () => void {
  let stopped = false;
  let lastId: string | null = null;
  const ownWindow = chrome.windows.getCurrent().then((w) => w.id);

  const deliver = async (value: unknown) => {
    const request = parseRequest(value);
    if (!request) return;
    const windowId = await ownWindow;
    // Each window can have its own panel; leave requests for the others alone.
    if (stopped || request.windowId !== windowId || request.id === lastId) return;
    lastId = request.id;
    void chrome.storage.session.remove(CAPTURE_REQUEST_KEY);
    onRequest(request);
  };

  const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "session" && CAPTURE_REQUEST_KEY in changes) {
      void deliver(changes[CAPTURE_REQUEST_KEY]?.newValue);
    }
  };
  chrome.storage.onChanged.addListener(onChanged);
  void chrome.storage.session
    .get(CAPTURE_REQUEST_KEY)
    .then((stored) => deliver(stored[CAPTURE_REQUEST_KEY]));

  return () => {
    stopped = true;
    chrome.storage.onChanged.removeListener(onChanged);
  };
}

/** The key combination actually assigned: "" when Chrome left it unassigned
 * (another extension owns it) or the user removed it. */
export async function assignedCaptureShortcut(): Promise<string> {
  const commands = await chrome.commands.getAll();
  return commands.find((c) => c.name === CAPTURE_COMMAND)?.shortcut ?? "";
}
