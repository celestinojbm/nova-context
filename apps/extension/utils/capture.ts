import {
  type CreateContextMomentRequest,
  type IntentInput,
  intentInputSchema,
} from "@nova/schema";

/**
 * Injected into the active tab via chrome.scripting.executeScript.
 * MUST be self-contained: it is serialized and run in the page, so it cannot
 * reference anything outside its own body.
 */
export function extractPageContext() {
  const clamp = (s: string | null | undefined, max: number) =>
    (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

  const headings = Array.from(
    document.querySelectorAll("h1, h2, h3"),
  )
    .map((h) => clamp(h.textContent, 512))
    .filter(Boolean)
    .slice(0, 50);

  const metaDescription = clamp(
    document
      .querySelector('meta[name="description"]')
      ?.getAttribute("content"),
    2000,
  );

  const selection = clamp(window.getSelection()?.toString(), 20_000);

  return {
    title: clamp(document.title, 1024),
    url: location.href.slice(0, 4096),
    main_text: clamp(document.body?.innerText, 50_000),
    selected_text: selection || null,
    meta_description: metaDescription,
    headings,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  };
}

export type PageContext = ReturnType<typeof extractPageContext>;

/**
 * M19A (Hermes D-10) analysis-resolution floor, mirrored from
 * `@nova/context-engine/visual-redaction` (MIN_ANALYSIS_WIDTH/HEIGHT). The
 * extension bundle must not import the Node-only jimp module, so the value is
 * duplicated here and pinned by a test that asserts the two agree.
 *
 * The server REFUSES to certify redaction below this size, so a capture
 * downscaled under it can never be stored as 'applied'. Keep captures above
 * the floor or they will be dropped by strict mode.
 */
export const MIN_CAPTURE_WIDTH = 1280;
export const MIN_CAPTURE_HEIGHT = 600;

/**
 * Upload cap for a capture. 1920px wide at JPEG q0.8 stays well inside the
 * schema's 1.5MB base64 limit for `screenshot_data_url` while preserving
 * enough glyph height for server-side OCR to actually read body text.
 *
 * Was 800px/q0.75 before M19A: that destroyed ~14px text (it became ~5.8px)
 * and made the server's OCR return zero boxes on legible screens.
 */
export const CAPTURE_MAX_WIDTH = 1920;
export const CAPTURE_QUALITY = 0.8;

/**
 * Live-session frames. Was 640px/q0.6 before M19A — far below the analysis
 * floor, so every frame would now be dropped by `redactFrames` and live Q&A
 * would silently lose all visual grounding. 1280px is the floor exactly; the
 * lower quality keeps the in-memory buffer budget (LIVE_LIMITS) realistic.
 */
export const LIVE_FRAME_MAX_WIDTH = 1280;
export const LIVE_FRAME_QUALITY = 0.6;

/** Downscale (and optionally blur — M4 visual safeguard) the screenshot. */
export async function downscaleDataUrl(
  dataUrl: string,
  maxWidth = CAPTURE_MAX_WIDTH,
  quality = CAPTURE_QUALITY,
  blur = false,
): Promise<string> {
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("screenshot decode failed"));
    img.src = dataUrl;
  });
  const scale = Math.min(1, maxWidth / img.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return dataUrl;
  if (blur) ctx.filter = "blur(8px)";
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality);
}

export interface CaptureDraft {
  page: PageContext;
  screenshotDataUrl: string | null;
  /** The Screenshots setting its image complies with (none = full). */
  captureMode?: "full" | "blurred" | "text_only";
}

/** activeTab is per tab and per click on the toolbar icon (utils/toolbar.ts),
 * so an open panel cannot read a tab the user has not invoked it on. */
export const NO_TAB_ACCESS_HINT =
  "Nova can't read this tab. Click the Nova icon in the toolbar while on it, then try again. " +
  "Browser-internal pages can't be captured.";

/** Grab everything visible about the active tab: DOM extract + screenshot.
 * captureMode (M4): 'text_only' skips the screenshot entirely; 'blurred'
 * blurs it client-side before it ever leaves the device.
 * expectedTabId: the tab the user invoked Nova on, when the capture starts a
 * moment after the gesture (keyboard shortcut) — never capture another one. */
export async function captureActiveTab(
  captureMode: "full" | "blurred" | "text_only" = "full",
  expectedTabId?: number,
): Promise<CaptureDraft> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.windowId) {
    throw new Error("No active tab to capture.");
  }
  if (expectedTabId !== undefined && tab.id !== expectedTabId) {
    throw new Error("You switched tabs before the capture — nothing was captured. Try again.");
  }

  const [injection] = await chrome.scripting
    .executeScript({ target: { tabId: tab.id }, func: extractPageContext })
    .catch(() => {
      throw new Error(NO_TAB_ACCESS_HINT);
    });
  const page = injection?.result as PageContext | undefined;
  if (!page) {
    throw new Error(
      "Could not read this page (browser-internal pages can't be captured).",
    );
  }

  let screenshotDataUrl: string | null = null;
  try {
    if (captureMode !== "text_only") {
      const raw = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: "jpeg",
        quality: 85,
      });
      // captureVisibleTab photographs whatever tab is on screen: if the user
      // switched since the text was read, drop the image, not pair the two.
      const [shown] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      if (shown?.id !== tab.id) return { page, screenshotDataUrl: null };
      // M19A: keep the upload above the server's analysis floor so OCR-box
      // masking can actually run. Anything smaller is refused certification.
      screenshotDataUrl = await downscaleDataUrl(
        raw,
        CAPTURE_MAX_WIDTH,
        CAPTURE_QUALITY,
        captureMode === "blurred",
      );
    }
  } catch {
    // Screenshot can fail on protected pages; DOM extract alone still makes
    // a useful moment. Never block capture on the thumbnail.
    screenshotDataUrl = null;
  }

  return { page, screenshotDataUrl };
}

/** Shape a capture draft + typed instruction into the API contract.
 * `intentInput` carries only counters about how the instruction was made. It
 * is optional on the server, but the request schema is strict: a report out
 * of range (e.g. more than 100 clips) would 400 the whole capture. Telemetry
 * must never cost a capture, so such a report is dropped here instead. */
export function toCreateMomentRequest(
  draft: CaptureDraft,
  intentText: string,
  projectId: string | null,
  intentInput?: IntentInput,
): CreateContextMomentRequest {
  const { page } = draft;
  return {
    source_mode: "instant_capture",
    source_meta: {
      url: page.url,
      title: page.title || undefined,
      viewport: page.viewport,
    },
    payload: {
      dom_extract: {
        main_text: page.main_text || undefined,
        selected_text: page.selected_text,
        meta_description: page.meta_description || undefined,
        headings: page.headings,
      },
      ...(draft.screenshotDataUrl
        ? { screenshot_data_url: draft.screenshotDataUrl }
        : {}),
    },
    extracted_text: [page.title, page.main_text].filter(Boolean).join(". "),
    intent_text: intentText.trim() || null,
    project_id: projectId,
    ...(intentInput && intentInputSchema.safeParse(intentInput).success
      ? { intent_input: intentInput }
      : {}),
  };
}
