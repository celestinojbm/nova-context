import { isStricter, type CaptureMode } from "@nova/context-engine";
import type { CaptureDraft } from "./capture.js";

/**
 * The capture the user is about to save, kept until Nova confirms it.
 *
 * It used to live only in the panel's React state, so closing the panel or
 * an expired session dropped it without a word, and saving again after a lost
 * answer stored it twice. Kept in chrome.storage.session: memory only, never
 * on disk, gone when the browser closes, and not readable by web pages.
 */
export interface PendingCapture {
  /** Sent as Idempotency-Key: every retry of this capture is the same one. */
  key: string;
  draft: CaptureDraft;
  intent: string;
  projectId: string;
  /** What dictation returned for this note, in order (may include ""). Kept so
   * a reopened panel does not report a dictated note as typed. */
  transcripts: string[];
  /** What the last attempt carried, if there was one. */
  sent?: { intent: string; projectId: string };
}

export const newPending = (draft: CaptureDraft): PendingCapture => ({
  key: crypto.randomUUID(),
  draft,
  intent: "",
  projectId: "",
  transcripts: [],
});

/**
 * Same content, same key: a plain retry is one capture. If the user changed
 * the note or the project after a failed attempt, it gets a new key, because
 * the first attempt may have been stored and answering with that one would
 * drop the new text. A possible duplicate is better than a lost note.
 */
export function readyToSend(p: PendingCapture): PendingCapture {
  const changed = p.sent && (p.sent.intent !== p.intent || p.sent.projectId !== p.projectId);
  return {
    ...p,
    key: changed ? crypto.randomUUID() : p.key,
    sent: { intent: p.intent, projectId: p.projectId },
  };
}

/**
 * The Screenshots setting became stricter with this capture still unsaved: its
 * image is blurred or dropped before it is shown again or sent. If an attempt
 * was already made it gets a new key, or Nova would answer with the capture
 * that has the image. Returns the same object when there is nothing to do.
 */
export async function complyWithMode(
  p: PendingCapture,
  mode: CaptureMode,
  blur: (dataUrl: string) => Promise<string>,
): Promise<PendingCapture> {
  const image = p.draft.screenshotDataUrl;
  if (!image || !isStricter(mode, p.draft.captureMode ?? "full")) return p;
  return {
    ...p,
    key: p.sent ? crypto.randomUUID() : p.key,
    draft: {
      ...p.draft,
      captureMode: mode,
      screenshotDataUrl: mode === "blurred" ? await blur(image).catch(() => null) : null,
    },
  };
}

/**
 * Nova's suggested project is preselected only until the first attempt, and
 * never over the user's choice. The suggestion is asked for when the note
 * loses focus, which pressing Save also does, so its answer lands after the
 * capture was sent: applied then, it would count as a change and give the
 * retry a new key, storing the capture twice.
 */
export function suggestProject(p: PendingCapture, projectId: string): Partial<PendingCapture> {
  return p.sent || p.projectId ? {} : { projectId };
}

/** Each window has its own panel, so each keeps its own capture. */
export const pendingKey = (windowId: number | undefined) => `pendingCapture:${windowId ?? 0}`;

async function storageKey(): Promise<string> {
  return pendingKey((await chrome.windows.getCurrent()).id);
}

// Writes run one after another: a slow save must never land after the clear
// that followed it and bring a finished capture back.
let last: Promise<unknown> = Promise.resolve();
function inOrder<T>(work: () => Promise<T>): Promise<T> {
  const next = last.then(work, work);
  last = next.catch(() => undefined);
  return next;
}

/** False when the browser refused it (over quota): the capture is then only
 * in the panel, as before, and must not be reported as kept. */
export function keepPending(pending: PendingCapture): Promise<boolean> {
  return inOrder(async () => {
    try {
      await chrome.storage.session.set({ [await storageKey()]: pending });
      return true;
    } catch {
      return false;
    }
  });
}

export function clearPending(): Promise<void> {
  return inOrder(async () => {
    await chrome.storage.session.remove(await storageKey());
  }).catch(() => undefined);
}

export function loadPending(): Promise<PendingCapture | null> {
  return inOrder(async () => {
    const key = await storageKey();
    return parsePending((await chrome.storage.session.get(key))[key]);
  }).catch(() => null);
}

export function parsePending(value: unknown): PendingCapture | null {
  const v = value as Partial<PendingCapture> | null | undefined;
  if (!v || typeof v.key !== "string" || !v.draft?.page) return null;
  return {
    key: v.key,
    draft: v.draft,
    intent: typeof v.intent === "string" ? v.intent : "",
    projectId: typeof v.projectId === "string" ? v.projectId : "",
    transcripts: Array.isArray(v.transcripts)
      ? v.transcripts.filter((x): x is string => typeof x === "string")
      : [],
    ...(v.sent ? { sent: v.sent } : {}),
  };
}
