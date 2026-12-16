-- Use instrumentation for the theory's falsification test
-- (docs/THEORY_OF_HUMAN_DIGITAL_CONTEXT.md §6, docs/ROADMAP.md Horizon 2).
-- 0020 records that a search RETURNED a moment; "returned" is not "used".
-- This records that the user OPENED it in the web detail view
-- (/moments/[id]), and whether that open came from a search result
-- (recall-then-use) or from browsing (timeline, project page).
--
-- One row per opened moment (upsert, not an event log), so it needs no
-- pruning. Timestamps only, no counter: the detail page re-renders after
-- every edit made on it, so a counter would count renders, not opens.
--
--   first_opened_at   first open from any source
--   last_opened_at    latest open from any source
--   search_opened_at  first open from a search result; NULL if never
--
-- Ids and timestamps only: never the query, never content. Cascades with
-- the moment and with the account. Additive; rollback:
-- services/api/migrations/rollback/0022_moment_opens.down.sql
--
-- Numbered 0022, not 0021: an open PR (#56) already claims 0021.

-- Waits at most 3 s for its locks. The two foreign keys take SHARE ROW
-- EXCLUSIVE on context_moments and users (their writes wait) for a few ms;
-- without a timeout, a long open transaction on either table would make this
-- wait indefinitely and queue every capture write behind it. On timeout the
-- runner rolls back and nothing is left behind: run db:migrate again. LOCAL:
-- ends with the runner's transaction for this file.
SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS moment_opens (
  moment_id        uuid PRIMARY KEY REFERENCES context_moments(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  first_opened_at  timestamptz NOT NULL DEFAULT now(),
  last_opened_at   timestamptz NOT NULL DEFAULT now(),
  search_opened_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_moment_opens_user
  ON moment_opens (user_id, last_opened_at);
