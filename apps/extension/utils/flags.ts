/**
 * Build-time switches. Each one is off unless the build sets its variable to
 * exactly "true"; they cannot be changed in an installed extension.
 */

/**
 * Live Mode: freeze the buffer on invocation (docs/CONTEXT_BUFFER.md §5),
 * "Nova forget", and the session summary (docs/MVP_SCOPE.md §3 point 13).
 *
 *   WXT_LIVE_FREEZE_SUMMARY=true pnpm --filter @nova/extension build
 */
export const LIVE_FREEZE_AND_SUMMARY = import.meta.env.WXT_LIVE_FREEZE_SUMMARY === "true";
