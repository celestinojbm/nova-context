import { applyCaptureMode, isStricter, type CaptureMode } from "@nova/context-engine";
import type { CreateContextMomentRequest, CreateContextMomentResponse } from "@nova/schema";
import { postMoment, type ExtensionSettings } from "./api.js";

/**
 * A live moment the user asked to save, until Nova confirms it. It is built
 * from a buffer that keeps moving and dies with the session, so a failed save
 * used to lose it, and pressing again saved another moment, not that one.
 * Kept in the panel's memory only.
 */
export interface UnsavedMoment {
  /** Sent as Idempotency-Key: every retry is the same moment. */
  key: string;
  /** The same, for the capture without its image (see sendUnsaved). */
  imagelessKey: string;
  body: CreateContextMomentRequest;
  /** The Screenshots setting its image was taken under. */
  mode: CaptureMode;
}

export const newUnsaved = (body: CreateContextMomentRequest, mode: CaptureMode): UnsavedMoment => ({
  key: crypto.randomUUID(),
  imagelessKey: crypto.randomUUID(),
  body,
  mode,
});

/** Stricter screenshots since then: it goes without its image, and as another
 * capture, because Nova may already hold the one that has it. */
export async function sendUnsaved(
  settings: ExtensionSettings,
  moment: UnsavedMoment,
): Promise<CreateContextMomentResponse> {
  if (!isStricter(settings.captureMode, moment.mode)) {
    return postMoment(settings, moment.body, moment.key);
  }
  const payload = applyCaptureMode({ ...moment.body.payload }, "text_only");
  return postMoment(settings, { ...moment.body, payload }, moment.imagelessKey);
}
