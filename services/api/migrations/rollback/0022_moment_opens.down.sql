-- Rollback of 0022_moment_opens.sql. NOT run by db:migrate
-- (the runner only reads migrations/*.sql); apply by hand, in ONE transaction:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction \
--     -f services/api/migrations/rollback/0022_moment_opens.down.sql
--
-- Order: 1) deploy an API WITHOUT the open endpoint (it upserts into this
-- table; with the table gone the insert fails and the endpoint still answers
-- 204, but the log noise is avoidable), 2) run this file. 0022 is additive, so
-- this restores the exact pre-0022 schema. Only the open timestamps are lost.

-- Waits at most 3 s for its locks: dropping the foreign keys takes ACCESS
-- EXCLUSIVE on context_moments and users (reads and writes wait) for a few
-- ms. On timeout nothing changes (one transaction): run it again.
SET LOCAL lock_timeout = '3s';

DROP TABLE IF EXISTS moment_opens;
DELETE FROM schema_migrations WHERE name = '0022_moment_opens.sql';
