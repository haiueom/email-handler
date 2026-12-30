-- One-time migration for databases created before the dedupe key existed.
-- Run once per database, then use schema.sql for everything else.
--
-- pnpm exec cf d1 migrations apply <database-id> --local --dir ./migrations
-- pnpm exec cf d1 migrations apply <database-id> --dir ./migrations
--
-- ALTER TABLE fails if the column is already there; that is expected and means
-- the migration has already been applied.

ALTER TABLE emails ADD COLUMN message_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_message_id ON emails (message_id);
