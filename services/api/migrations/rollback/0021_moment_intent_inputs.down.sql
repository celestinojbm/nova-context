-- Rollback of 0021_moment_intent_inputs.sql. NOT run by db:migrate
-- (the runner only reads migrations/*.sql); apply by hand, in ONE transaction:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction \
--     -f services/api/migrations/rollback/0021_moment_intent_inputs.down.sql
--
-- Order: 1) deploy an API WITHOUT the intent-input recording (its insert is
-- fire-and-forget, so with the table gone it fails silently, but the log
-- noise is avoidable), 2) run this file. 0021 is additive, so this restores
-- the exact pre-0021 schema. Only the ASR-quality counters are lost.

DROP TABLE IF EXISTS moment_intent_inputs;
DELETE FROM schema_migrations WHERE name = '0021_moment_intent_inputs.sql';
