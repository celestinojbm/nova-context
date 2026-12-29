# Private alpha deployment

Boring by design: three Fly.io apps (API, worker, web), one managed Postgres
with pgvector, one managed Redis. Sized for a handful of trusted alpha users,
not for scale.

## Prerequisites

- Postgres 16 **with the pgvector extension** (Fly Postgres, Neon, or
  Supabase all work — `CREATE EXTENSION vector` must be permitted; the
  migration runs it).
- Redis (Fly Redis/Upstash). BullMQ needs a plain Redis connection string.
- `fly` CLI authenticated.

## Environment variables

The `.env.example` in each service is the documentation of record:

| Service | Required | Optional |
|---|---|---|
| API (`services/api/.env.example`) | `DATABASE_URL`, `NOVA_ENCRYPTION_KEY` (**required in production since M8** — media + integration encryption at rest) | `REDIS_URL` (enables enrichment), `NOVA_ALPHA_INVITE_CODE` (**production signups are invite-only by default**), `NOVA_SIGNUP` / session TTLs (see `docs/AUTH.md`), `NOTION_CLIENT_ID`/`NOTION_CLIENT_SECRET`/`NOTION_REDIRECT_URI` (M6 Notion), `OPENAI_API_KEY` (transcription + search embeddings), `ANTHROPIC_API_KEY` + `NOVA_LIVE_QA` (live answers), `NOVA_REDACTION` (default on), `NOVA_IMAGE_REDACTION`/`NOVA_SCREENSHOT_STORAGE`/`NOVA_OCR_*` (M7 visual redaction), `NOVA_RATE_LIMIT_MAX` (M7), `NOVA_MEDIA_STORE` fs\|s3 + `NOVA_MEDIA_FS_ROOT` or `NOVA_MEDIA_S3_*` (M8 media pipeline — prefer s3 in prod; fs needs a persistent volume), `NOVA_ANALYTICS` (default local), `NOVA_LIVE_MODEL` |
| Worker (`services/worker/.env.example`) | `DATABASE_URL`, `REDIS_URL` | `NOVA_ENCRYPTION_KEY` (same as API — required for Notion execution), `NOVA_MEDIA_STORE` + `NOVA_MEDIA_FS_ROOT`/`NOVA_MEDIA_S3_*` (M10 — same values as the API; needed only for actions approved WITH media), `ANTHROPIC_API_KEY` + `NOVA_CLOUD_ENRICHMENT` (cloud enrichment), `OPENAI_API_KEY` (embeddings), `NOVA_ENRICH_MODEL`, `NOVA_ANALYTICS` |
| Web | `NOVA_API_URL` | `NOVA_PUBLIC_API_URL` (the public API origin shown in the "Get started" checklist for the extension's Connect screen; unset = no URL shown). Auth rides an HttpOnly session cookie set by the web app |

## First deploy

```bash
# 1. Create the apps (once):
fly launch --no-deploy -c infra/deploy/fly.api.toml
fly launch --no-deploy -c infra/deploy/fly.worker.toml
fly launch --no-deploy -c infra/deploy/fly.web.toml

# 2. Set secrets per app, e.g.:
fly secrets set -c infra/deploy/fly.api.toml \
  DATABASE_URL=... REDIS_URL=... NOVA_ALPHA_INVITE_CODE=$(openssl rand -hex 12)

# 3. Deploy (API first — its release step runs migrations):
fly deploy -c infra/deploy/fly.api.toml
fly deploy -c infra/deploy/fly.worker.toml
fly deploy -c infra/deploy/fly.web.toml
```

Production builds locally: `pnpm exec turbo build` (or per-service
`--filter=@nova/api...` etc. — the Dockerfiles do exactly this).

## Migrations

Forward-only, tracked in `schema_migrations`, applied automatically by the
API's `release_command` (`node services/api/dist/db/migrate.js`) before each
release takes traffic. Manual run: `fly ssh console -c infra/deploy/fly.api.toml
-C "node services/api/dist/db/migrate.js"`.

## Rollback

- App rollback: `fly releases -c <config>` then `fly deploy -c <config>
  --image <previous image ref>`.
- Migrations are forward-only by policy: write a new migration to undo a
  bad one, never edit an applied file (the runner tracks by filename).
  Exception for emergencies: `services/api/migrations/rollback/` is the
  ONLY place for manual down scripts (never run by `db:migrate`, which reads
  `migrations/*.sql` only). Convention: `rollback/<migration>.down.sql`
  (same name as the forward file, `.sql` → `.down.sql`), header with the
  exact command and what is lost, tested by an integration test, and it
  deletes its own `schema_migrations` row. `src/db/migrations-layout.test.ts`
  fails on any other subdirectory or an orphan script. Roll back newest
  first, always with `psql "$DATABASE_URL" -v ON_ERROR_STOP=1
  --single-transaction -f services/api/migrations/rollback/<file>`:
  - M20e/0017 `0017_m20e_memory_embeddings.down.sql`: deploy a worker
    without M20e (or with `NOVA_MEMORY_EMBEDDINGS=off`) first (drops
    `memory_item_embeddings`; vectors are recomputable, pgvector stays).
    0017 itself needs pgvector >= 0.5.0 (HNSW) and stops `db:migrate` with
    an explicit message, applying nothing, if the server lacks it.
  - M20/0016 `0016_m20_memory_fts.down.sql`: deploy the API without M20
    full-text search first (drops `memory_items.tsv` and its GIN index;
    nothing is lost, the column is derived from `content`).
  - M20c/0015 `0015_m20c_memory_consolidation.down.sql`: deploy a worker
    without M20c first (undoes applied consolidation runs, drops what 0015
    added).
  - M20b/0014 `0014_m20b_namespaces_tokens.down.sql`: deploy the API
    without M20b first (drops namespaces and every namespace token; facts
    are kept).
- M8 legacy media: rows captured before M8 may still hold inline
  screenshots. Move them with the manual operator command
  `pnpm --filter @nova/api media:backfill` (idempotent; skips anything it
  cannot prove was redacted — see `docs/AUTH.md`, "Legacy backfill").

## Media operations (M9)

- **Orphan cleanup / failed-delete retry**: `pnpm --filter @nova/api
  media:cleanup` (dry run) then `-- --delete`. Run occasionally, or after
  storage incidents; it retries tombstoned deletes (media_delete_queue)
  and removes blobs no `moment_media` row references. `--min-age-minutes`
  (default 60) protects in-flight captures.
- **Key rotation**: `NOVA_ENCRYPTION_KEY=<new> NOVA_ENCRYPTION_KEY_OLD=<current>
  pnpm --filter @nova/api media:rotate-key -- --apply`, verify
  `undecryptable: 0`, then redeploy API + worker with the new key. Offline
  rotation — do it in a maintenance window (see `docs/AUTH.md` §Media
  operations for the exact order and limitations).
- **Storage visibility**: per-user usage on the web Settings page (or
  `GET /v1/media/usage`); `pending_deletions` > 0 means the delete queue
  needs a `media:cleanup -- --delete` run.
- The worker and web can roll back independently of the API; the API's
  contracts are additive within a milestone.

## Health checks & logging

- API: `GET /healthz` (checks Postgres connectivity) — wired into
  `fly.api.toml`.
- Web: `GET /settings` (static-ish page proves the app serves).
- Worker: no HTTP by design; Fly restarts it if the process exits, and it
  logs a line per enrichment. Check queue depth in Redis if in doubt.
- Logs: everything is structured (pino) on stdout — `fly logs -c <config>`.
  API logs never contain captured payloads (contract; see the audit design).

## Extension for alpha users

Build with the deployed API URL in mind: `pnpm --filter @nova/extension zip`
produces a loadable zip; users load it unpacked (chrome://extensions →
Developer mode) and set the API URL + token in the side panel settings.
Web Store distribution is deliberately out of scope for the private alpha.

## Production deployment checklist (M11)

One trusted user, boring infrastructure. In order:

1. **Preflight (M13)** — run `pnpm --filter @nova/api ops:preflight` with
   the production env set. It validates the same rules boot enforces
   (production REQUIRES `NOVA_ENCRYPTION_KEY`; redaction off needs
   `NOVA_ALLOW_UNSAFE_REDACTION=yes`; Notion needs all three `NOTION_*`
   vars + https redirect; s3 needs bucket + credentials) AND probes what
   boot can't: DB connectivity + pending migrations, Redis, an
   object-store write/read/delete, key material validity, signup policy
   (production + `NOVA_SIGNUP=open` FAILS), lingering previous keys.
   Must print `PREFLIGHT OK` before deploying.
2. **Migrations** — applied automatically by the API release_command.
   `/readyz` reports `migrations: ok` only when nothing is pending.
3. **Health gates** — API: `GET /healthz` (liveness), `GET /readyz`
   (Postgres, migrations, Redis, media-store write/read/delete probe;
   503 until all pass). Point the deploy gate at `/readyz`.
4. **Worker readiness** — the worker writes a Redis heartbeat every 30s
   (90s TTL). Check `/v1/ops/status` (or the web `/status` page): worker
   `ok: true` with a fresh `last_beat`.
5. **Post-deploy smoke (M13, scripted)** —
   `pnpm --filter @nova/api ops:smoke -- --base-url=https://<api-host>
   --invite=<code>`. Creates a synthetic account and walks readyz,
   signup/login, extension pairing, capture with a synthetic screenshot,
   visual redaction, media storage + authenticated fetch, timeline,
   search, live Q&A, save-from-live, task creation, approval queue,
   Notion status, full export, worker processing, delete, audit log,
   status page, and worker heartbeat — then deletes the synthetic account
   through the real deletion flow. Exit 0 = pass; `degraded` steps
   reflect what the deploy intentionally disabled (e.g. live Q&A without
   a key). Finish manually:
   - approve a `nova_task` action from a real capture; if Notion is
     connected, approve a notion_page action and confirm the page lands;
   - `pnpm --filter @nova/api media:verify` → everything verifies;
   - `pnpm --filter @nova/api ops:maintenance` (dry run) → sane counts.
6. **Rollback** — `fly releases` + redeploy previous image (see Rollback
   above). Migrations are forward-only: never roll the schema back; ship a
   correcting migration instead. Media blobs and tokens are unaffected by
   app rollbacks (same key, same format).

### One-user alpha assumptions

- One trusted user + the operator (often the same person). No tenant
  scaling concerns; every hot query is user-scoped and indexed.
- The operator delivers password-reset links out-of-band (no email).
- Maintenance runs manually (`ops:maintenance`); weekly is plenty.
  Wire a cron to the same command later if desired.
- Single API instance: the in-memory rate limiter fallback is acceptable
  when Redis is briefly down (Redis-backed when it's up).

### Failure modes → operator actions

| Symptom | Likely cause | Action |
|---|---|---|
| `/readyz` 503, postgres not ok | DB down/unreachable | restore DB service; API recovers on its own |
| `/readyz` 503, migrations pending | release step failed mid-way | run `db:migrate` manually; re-deploy |
| `/readyz` 503, media_store not ok | volume unmounted / bucket creds wrong | fix storage; captures meanwhile store WITHOUT media (state `media_unavailable`) — nothing is lost silently |
| worker `last_beat` stale on /status | worker crashed / Redis down | restart worker; queued jobs resume (BullMQ retries) |
| actions stuck `queued` | Redis or worker down | restore, jobs execute; approvals were never lost |
| `failed_actions` climbing on /status | see recent reasons in `ops:maintenance` output | terminal reasons (revoked token, unshared page) need the user to reconnect/re-share, then re-approve |
| `pending_media_deletes` > 0 | storage outage during deletes | `media:cleanup -- --delete` once storage is healthy |
| media 5xx on serve, `media:verify` reports undecryptable | wrong/missing key after rotation | restore the correct key or add the old one to `NOVA_ENCRYPTION_KEYS_PREVIOUS` |

## Backups & restore (M11)

`scripts/backup.sh <dest>` dumps Postgres (pg_dump custom format) and tars
the fs media root. What each piece means:

- **Postgres** — all metadata, moments, audit, encrypted tokens. Restore:
  `pg_restore --clean --dbname "$DATABASE_URL" nova-db-<stamp>.dump`.
- **Media objects** — encrypted blobs. fs: untar back to
  `NOVA_MEDIA_FS_ROOT`. s3/R2 (M18A / M18A.1): `scripts/backup.sh` runs
  `media:backup-s3` automatically when `NOVA_MEDIA_STORE=s3`, and FAILS the
  whole backup (non-zero, no "Backup complete") if `NOVA_BACKUP_S3_BUCKET`
  is unset — an s3 deployment never produces a silent db-only backup. The
  backup is two-phase and atomic: DB-referenced ciphertext blobs are copied
  AS STORED into the separate backup bucket, every destination object is
  re-verified, and an HMAC-authenticated inventory
  (`media-inventory-<stamp>.json`) is published LAST as the commit marker;
  `backup.sh` then runs `media:verify-backup-s3` before declaring
  completion. Restore into an ISOLATED scratch store with `media:restore-s3`
  (refuses the original primary), then prove decryptability with
  `media:verify`. Never rely on unverified bucket versioning/replication.
- **Sealed backup off-box (M18A.2 §3)** — a Render one-off job's local
  sealed dir is ephemeral. Set `NOVA_BACKUP_PUBLISH_S3=yes` on the backup job
  and `scripts/backup.sh` also runs `backup:publish-s3` (verify local →
  upload + re-verify each object → HMAC-authenticated commit marker LAST) then
  `backup:verify-s3`, publishing the COMPLETE sealed set to
  `sealed-backups/<stamp>/` in `NOVA_BACKUP_S3_BUCKET` (no plaintext). The
  recovery job runs `backup:fetch-s3 -- --stamp=<s> --out=<dir>` to fetch a
  committed set into a private dir, which authenticates the marker + verifies
  every hash + runs `backup:verify` BEFORE restore — so no persistent disk is
  required.
- **Completion semantics (M18A.3 §4)** — `scripts/backup.sh` never prints an
  unqualified "Backup complete" before off-box durability is established. A
  successful local seal prints "Local sealed backup prepared"; only after
  `backup:publish-s3` + `backup:verify-s3` succeed does it print "Backup
  complete and durable off-box". A local-only seal (no publish) prints
  "Local-only backup complete; off-box durability not established". On a backup
  job whose disk is ephemeral, set `NOVA_BACKUP_REQUIRE_OFFBOX=yes` so the
  script FAILS closed unless the set was published + verified off-box.
- **Single off-box recovery drill (M18A.3 §3)** — the whole drill is ONE
  command: `pnpm validate:recovery-remote -- --stamp=<s> --restored-base-url=<url>
  [--invite=<code>]`. It creates a new private 0700 workspace, fetches the
  committed set into it, runs the gate `recovery` mode, and ALWAYS removes the
  workspace (non-zero on gate FAIL/BLOCKED or a cleanup failure). Do NOT
  hand-compose `backup:fetch-s3 && mkdir && validate:recovery && rm`.
- **Restore-script authorization + order (M18A.3 §1/§2)** — run the destructive
  `scripts/restore.sh <dir> <stamp>` with `NOVA_RESTORE_MODE=authorized-scratch`
  for the automated drill: it uses the SAME `backup:scratch-guard` decision the
  gate validated (re-checked immediately before `pg_restore`) and the manual
  `NOVA_RESTORE_ALLOW_PRODUCTION=yes` override is inaccessible. The script does
  guard → verify → unseal (`backup:unseal-file`) → restore only; post-restore
  migration, **S3 media restore, then `media:verify`** (in that order), and smoke
  are owned by the gate — the script no longer runs `media:verify` before the
  media exists. Leave `NOVA_RESTORE_MODE` empty for the hands-on `manual` path.
- **Recovery scratch target (M18A.2 §1; hardened M18A.4 §P1-3)** — the recovery
  gate's `backup:scratch-guard` accepts local loopback Postgres, OR a temporary
  managed remote scratch when the full `NOVA_RESTORE_*` envelope matches
  (allow-flag + `scratch` class + typed `NOVA_RESTORE_SCRATCH_CONFIRM` +
  expected host/database/fingerprint + `NOVA_RECOVERY_RUN_ID` marker +
  fingerprint proven ≠ the primary). **`NOVA_RECOVERY_RUN_ID` must be exactly 32
  lowercase hex chars (`openssl rand -hex 16`) and the scratch database name must
  END WITH `_<run-id>`** — a substring/weak/uppercase/undelimited id is BLOCKED
  before `pg_restore` (NCA-17-003). Host identity is canonicalized (trailing dot,
  case, default port collapse to one fingerprint). Compute a target's
  credential-free fingerprint with `backup:scratch-guard -- --fingerprint`. Any
  mismatch BLOCKS before mutation; the raw DSN is never printed. This is defence
  in depth, NOT a replacement for provider IAM — the recovery credential must be
  unable to write the primary database.
- **Recovery-remote exit codes (M18A.4 §P1-1)** — `validate:recovery-remote`
  exits 0 ONLY when the recovery gate returned PASS AND the temporary workspace
  was removed. A missing marker, unreachable/mis-credentialed bucket, network or
  verification failure, a thrown exception, gate FAIL/BLOCKED, or a workspace
  cleanup failure all exit non-zero — a failed drill can never look successful.
- **Deploy pre-flight** — the Render pre-deploy hook runs `pnpm
  validate:deploy` (M18A.1): config-safety → prerequisites → `db:migrate`
  (once) → `ops:preflight` → `db:migrate:status`. Migrations are applied by
  this single orchestration, never a separate `db:migrate &&` command, and
  never under an unsafe configuration.
- **Encryption key** — NOT in any backup, deliberately. Keep
  `NOVA_ENCRYPTION_KEY` (+ previous keys during rotation) in a secret
  store. **Without the key, a restore recovers metadata only**: media
  blobs and integration tokens are unreadable ciphertext (media can be
  re-captured; Notion can be reconnected — nothing unredacted ever
  becomes exposed, even to the restorer).
- **Redis** — not backed up. Queues carry retryable work only; after a
  restore, re-approve any in-flight external action; enrichment re-runs
  append versions (M10) so nothing is overwritten.
- **Verify a restore**: `pnpm --filter @nova/api db:migrate` (should
  no-op), then `pnpm --filter @nova/api media:verify` (every blob present
  AND decryptable → exit 0), then the post-deploy smoke above.

## Key rotation (updated for M11 multi-key read)

Zero-downtime procedure:

1. Generate the new key. Deploy API + worker with
   `NOVA_ENCRYPTION_KEY=<new>` and `NOVA_ENCRYPTION_KEYS_PREVIOUS=<old>`.
   Reads (media AND tokens) accept both; writes use the new key. No window.
2. Re-encrypt gradually: `NOVA_ENCRYPTION_KEY=<new>
   NOVA_ENCRYPTION_KEY_OLD=<old> pnpm --filter @nova/api media:rotate-key
   -- --apply` (resumable; re-run until `undecryptable: 0`).
3. `pnpm --filter @nova/api media:verify` with ONLY the new key configured
   → everything verifies → remove `NOVA_ENCRYPTION_KEYS_PREVIOUS` and
   redeploy. Old key can now be destroyed.

## Notion media smoke (real provider checklist)

The fake-provider path is covered in CI. Before first real use:

1. Create a test integration + workspace; share one page with it.
2. `NOVA_NOTION_SMOKE_TOKEN=<token> NOVA_NOTION_SMOKE_PARENT=<page-id>
   pnpm --filter @nova/worker exec vitest run
   test/integration/notion-live-smoke.test.ts` — uploads a 1×1 PNG via the
   File Upload API and creates a page with it attached; prints the page
   URL. Delete the page afterwards.
3. In the product: capture WITH a screenshot, approve a Notion action and
   tick the image, confirm the page carries it; approve another WITHOUT
   ticking and confirm no image lands. Check `media.adapter_access` in the
   audit log.

## Secrets & domain checklist (M13)

**Secrets (secret store, never in git or backups):**

| Secret | Where | Notes |
|---|---|---|
| `NOVA_ENCRYPTION_KEY` | API + worker (same value) | 32 bytes hex/base64; loss = media+tokens unrecoverable |
| `NOVA_ENCRYPTION_KEYS_PREVIOUS` | API + worker, DURING rotation only | remove after `media:verify` passes on the new key |
| `NOVA_BACKUP_KEY` (M15) | backup/restore host only | 32 bytes; SEPARATE from the data key; seals backups; never in a backup; loss = backups unrecoverable |
| `NOVA_ALPHA_INVITE_CODE` | API | 8+ chars; share only with the alpha user |
| `NOTION_CLIENT_SECRET` (+ID, redirect) | API | only if Notion is enabled |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | API (worker for enrichment) | optional; each enables a cloud feature |
| `DATABASE_URL`, `REDIS_URL` | all services | managed-service credentials |

**Config (not secret, but load-bearing):** `NODE_ENV=production`,
`NOVA_SIGNUP` (leave unset → invite-only), `NOVA_MEDIA_STORE` + fs root or
S3 vars, `NOVA_GIT_SHA` (release id on /status), `NOVA_MEDIA_WARN_MB`,
`NOVA_REQUEST_TIMEOUT_MS`. The `.env.example` files are the full reference.

**Domain/HTTPS assumptions:** three hostnames (api, web, optionally the
extension talks straight to api). TLS terminates at the platform (Fly
certs); the API itself speaks HTTP behind it. HttpOnly session cookie on
the web app requires same-site or properly configured cross-site fetch —
the web app proxies API calls server-side, so only the WEB hostname needs
to be user-facing. `NOTION_REDIRECT_URI` must be the https WEB callback.

## Alpha usage loop (M13)

- `pnpm --filter @nova/api ops:report [-- --days=30]` — allowlisted event
  counts (captures, live sessions/questions, searches, tasks, approvals,
  Notion executions, exports, deletes, feedback), friction (failed
  captures/enrichments/transcriptions, failed actions + recent reasons),
  usage (users/moments/tasks, enrichment by provider = observed cloud
  spend, media bytes), latest feedback with excerpts, and warnings
  (storage threshold, pending deletes, failed actions, untriaged
  feedback). Weekly cadence is plenty for one user.
- `/v1/ops/status` (web `/status`) now carries a `features` block (which
  cloud switches are live — the kill switches are the envs themselves:
  unset the key or set `NOVA_LIVE_QA=off`, `NOVA_ANALYTICS=off`,
  `NOVA_CLOUD_ENRICHMENT=off`, redeploy) and a `warnings` array.
- Bug intake: web Settings → "Report a problem" → `alpha_feedback` table
  (category + user-authored text only; data-URL pastes rejected). Shows up
  in `ops:report`; triage via the runbook.
- Account lifecycle events are NOT product events (they'd cascade-delete
  with the account): the durable record is `account_tombstones` (M10).

## Private-alpha security checklist (M13)

Each item names its enforcement — run the commands before onboarding:

- [ ] No shared dev token: `NOVA_API_TOKEN` removed in M5; `git grep
      NOVA_API_TOKEN` returns docs/history only. Dev seed user has no
      password unless `db:seed-dev` ran (refuses in production).
- [ ] Signup invite-only in production: `ops:preflight` FAILS on
      `NOVA_SIGNUP=open`; default is invite; no code ⇒ no signups.
- [ ] No silent capture: no server capture endpoint exists besides
      user-triggered `/v1/context/moments`; extension captures only on
      click/live-session; pinned by the M4 security suite.
- [ ] Auth on protected routes: fail-closed /v1 middleware; allowlist is
      signup/login/pairing-claim/password-reset only (`auth/plugin.ts`).
- [ ] Media access user-scoped: `/v1/media/:id` 404s across users
      (`media.test.ts`, `browser-shell.test.ts`).
- [ ] Visual media fail-safe (M15/Hermes P1): OCR failure stores NO
      readable media (storage guard, `applied`-only); production forces
      strict regardless of client flag; direct read + legacy `/v1/export` +
      account export + adapter gate all refuse unsafe states
      (`alpha-blockers.test.ts`).
- [ ] Export never leaks unredacted media: full-mode inlines only
      `applied`/`none` states; others excluded with reason
      (`account-lifecycle.test.ts`, `alpha-blockers.test.ts`).
- [ ] Backups sealed (M15/Hermes P1): AES-256-GCM with a SEPARATE
      `NOVA_BACKUP_KEY`, manifest hashes, `umask 077`, prod fails without
      the key; restore is guarded + verifies before touching the DB
      (`backup/crypto.test.ts`, `backup/manifest.test.ts`).
- [ ] Rate limiter fails CLOSED (M15/Hermes P2): a Redis outage falls back
      to an in-memory window, not unlimited attempts; degraded state on
      `/status` + preflight (`rate-limit.test.ts`).
- [ ] `/readyz` leaks nothing (M15/Hermes P3): booleans only, no internal
      error strings/hosts/paths (`routes-ops.test.ts`, `ops.test.ts`).
- [ ] Account delete locks first: `deleted_at` + all sessions revoked
      before destructive steps; pipeline-down path tombstones blobs.
- [ ] No secrets/content in logs: pinned by log-hygiene tests (ops,
      password-reset, browser-shell, alpha-feedback suites).
- [ ] Audit is values-free: counts/states/ids only; feedback audit rows
      carry category only (`alpha-feedback.test.ts`).
- [ ] Tokens encrypted: AES-256-GCM at rest; export excludes ciphertext
      structurally; connect/execute fails closed without the key.
- [ ] Media encrypted: blob-at-rest tests assert ciphertext; `media:verify`
      proves decryptability after restore/rotation.
- [ ] Old keys handled: multi-key READ only via
      `NOVA_ENCRYPTION_KEYS_PREVIOUS`; preflight warns until removed;
      writes always use the current key.
- [ ] Notion writes require explicit approval: approve→queue→worker is the
      only path; worker re-verifies consent + media eligibility at send.

## Browser shell status (M12 note)

`apps/browser-shell` remains an experimental spike. The extension is the
primary alpha surface. Test the shell manually only if the extension shows
clear limitations (occluded-window screenshots, live-context lifetime); no
packaging or browser feature expansion in M13.
