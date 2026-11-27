-- One-time migration for databases created before the dedupe key existed.
-- Run once per database, then use schema.sql for everything else.
--
-- wrangler d1 execute email-db --local --file=migrations/001-add-message-id.sql
-- wrangler d1 execute email-db --remote --file=migrations/001-add-message-id.sql
--
-- ALTER TABLE fails if the column is already there; that is expected and means
-- the migration has already been applied.

ALTER TABLE emails ADD COLUMN message_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_message_id ON emails (message_id);
