# Nova Context — private alpha guide

For the first alpha user. Ten minutes to set up; the privacy section is the
part worth reading twice.

## 1. Create your account

1. Open the web app URL the operator gave you → **Sign up**.
2. You need the **invite code** from the operator (signups are invite-only).
3. Pick a real password (10+ characters) — there is no email recovery; the
   operator can issue a reset link if you lose it.

## 2. Consent first

The first screen explains what Nova captures and asks for explicit consent
before anything is stored. Nothing is captured until you finish onboarding
AND explicitly trigger a capture.

## 3. Install and pair the extension

Until your first capture, the web app's home page is a **Get started**
checklist that walks you through this section and the next one. It shows the
pairing code right there and ticks each step by itself, a few seconds after
you do it — you do not need to reload.

1. Get the extension zip from the operator (or build:
   `pnpm --filter @nova/extension zip`), unzip it.
2. Chrome → `chrome://extensions` → Developer mode → **Load unpacked** →
   select the unzipped folder.
3. Web app → home page checklist (or **Settings → Browser extension**) →
   generate a pairing code.
4. Extension side panel → set the API URL → paste the code. The checklist
   shows the API URL if the operator configured it; otherwise the operator
   gives it to you. The extension gets its own revocable session — it never
   sees your password. You can revoke it any time in Settings → Sessions.

## 4. First capture test

1. Open any normal webpage and **click the Nova icon in the toolbar while you
   are on it** (pin it first). That click opens the panel and gives Nova
   access to that tab only. Click it again on each new tab or site you want
   to capture; browser-internal pages can't be captured.
2. Extension panel → **Capture this page** → type an instruction like
   "remember this for the alpha test" → **Save moment**.
   Or press **Alt+Shift+S** on the page: the panel opens with the capture
   ready to confirm, no icon click needed. Nothing is saved until you press
   **Save moment**. Change the key at `chrome://extensions/shortcuts`.
3. The result shows what happened, including what redaction did.
4. Web app timeline → the moment appears, with a thumbnail if a screenshot
   was stored. Search for a word from the page — it should come back.

## 5. Live context test (optional, config-dependent)

Click the Nova icon on the tab you want to watch, then **Start live
session**. A visible indicator shows while it runs; frames stay in a rolling
in-memory buffer on your machine. The session observes that tab only: it
pauses while you are on another tab, and ends (discarding the buffer) if you
close the tab, move it to another window, or navigate it to another site.
Ask a question about what's on screen (works only if the operator enabled
live Q&A). **Save this moment** persists the current context; ending the
session destroys the buffer — only explicitly saved moments survive.

To ask by voice, hold **Hold to ask**, speak and release: the question is sent
right away. Saying “save this” saves the moment.

## 6. Connect Notion (optional)

Settings → Integrations → **Connect Notion** → authorize a workspace and
share at least one page with the integration. Nova NEVER writes to Notion
on its own: every page creation is a proposed action you approve first,
with a preview of exactly what will be written. Screenshots go to Notion
only if you tick them, one by one, at approval time.

## 7. What Nova captures — and never captures

Captured **only when you act** (capture click, live session you started,
voice you recorded):

- page title, URL, visible text, your selection, your typed/spoken
  instruction, and (unless you choose text-only) a screenshot that is
  **redaction-masked before storage** (emails, phones, cards, API keys,
  SSNs, IBANs in text; OCR-boxed sensitive regions in images);
- screenshots are encrypted at rest and only ever served back to you,
  authenticated.

Never, structurally:

- **no silent background capture** — no timers, no auto-capture, nothing
  while you're not pressing a button or running a visible live session;
- no captured content in logs, audit entries, or analytics (analytics are
  allowlisted event names + counts only);
- no plaintext integration tokens, no unencrypted media at rest;
- no external writes (Notion or anything else) without your explicit
  approval of a previewed action.

## 8. Known privacy limitations (honest list)

- Redaction is detector-based: stylized/tiny/rotated text, faces, QR codes,
  and unusual formats can slip past OCR masking. Use blurred or text-only
  capture modes on high-risk screens (extension settings), or strict mode
  to drop images that can't be redacted.
- Live Q&A (if enabled) sends the already-redacted live buffer slice to a
  cloud model (Anthropic); transcription (if enabled) sends your voice clip
  to OpenAI. Both are off unless the operator configured them; the audit
  log records every cloud call.
- The operator can see counts, sizes, categories, and event names — never
  your captured content.

## 9. Your data is yours

- **Export**: Settings → "Full account export" (JSON, optionally with media
  inlined) any time.
- **Delete**: any moment from the timeline; the whole account from
  Settings → Delete account (password + typed DELETE). Deletion removes
  everything, immediately — what survives is a counts-only tombstone.
  Pages Nova created in your Notion stay in your Notion.
- The audit page shows every capture, cloud call, action, sign-in, export,
  and deletion.

## 10. Reporting bugs and friction

Settings → **Report a problem** — pick a category (bug, privacy concern,
capture/search/live/Notion failure, UX friction, feature request) and
describe what happened. **Text only — please don't paste screenshots or
captured content**; say what you did and what you expected instead. Privacy
concerns get triaged first. The operator reviews feedback weekly
(`ops:report`).

## Emergency stop

If anything ever feels wrong (you captured something you shouldn't have,
or you suspect the system is misbehaving), in order of severity:

1. **Stop capturing** — close the extension panel; end any live session
   (the buffer is destroyed immediately).
2. **Delete the moment** — timeline → the moment's Delete button removes
   the content, its media, and derived data at once.
3. **Cut the extension off** — web app → Settings → Sessions → revoke the
   extension's session (or "Sign out everywhere"). The extension can no
   longer submit anything until you re-pair.
4. **Report it** — Settings → Report a problem → category **Privacy
   concern**. Privacy reports are triaged before everything else.
5. **Nuclear option** — Settings → Delete account (password + typed
   DELETE): everything goes, immediately and irreversibly, leaving only a
   counts-only tombstone. Export first if you want your data.

The operator can additionally revoke all sessions server-side and disable
any cloud feature with a single config change (see docs/RUNBOOKS.md).

## A note on the browser shell (M12)

`apps/browser-shell` remains an experimental spike. The extension is the
primary alpha surface; the shell may be tested manually only if the
extension shows clear limitations for you (e.g. screenshots failing on
occluded windows). No packaging or browser feature expansion is planned in
M13.
