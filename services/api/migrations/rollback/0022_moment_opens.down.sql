-- Rollback of 0022_moment_opens.sql. NOT run by db:migrate
-- (the runner only reads migrations/*.sql); apply by hand, in ONE transaction:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction \
--     -f services/api/migrations/rollback/0022_moment_opens.down.sql
--
-- Order: 1) deploy the API from BEFORE 0022, one that never touches this
-- table. Three files of the 0022 API do, and with the table gone:
--   services/api/src/analytics.ts       the open endpoint's upsert fails
--                                       (it still answers 204)
--   services/api/src/routes-account.ts  the account export answers 500
--   services/api/src/ops/alpha-bar.ts   the alpha-bar report fails
-- 2) run this file. 0022 is additive, so this restores the exact pre-0022
-- schema. Only the open timestamps are lost.

-- Waits at most 3 s for its locks: dropping the foreign keys takes ACCESS
-- EXCLUSIVE on context_moments and users (reads and writes wait) for a few
-- ms. On timeout nothing changes (one transaction): run it again.
SET LOCAL lock_timeout = '3s';

DROP TABLE IF EXISTS moment_opens;
DELETE FROM schema_migrations WHERE name = '0022_moment_opens.sql';
