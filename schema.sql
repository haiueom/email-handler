-- Idempotent schema for the email-handler D1 database.
-- Safe to run repeatedly: it never drops data.
-- To wipe the database, use reset.sql (destructive, manual only).
--
-- Upgrading an existing database? Run migrations/001-add-message-id.sql once,
-- then this file (the CREATE TABLE below is a no-op for existing tables).

CREATE TABLE IF NOT EXISTS emails (
    id INTEGER PRIMARY KEY,
    recipient TEXT,
    sender TEXT,
    subject TEXT,
    body_text TEXT,
    body_html TEXT,
    raw_email TEXT,
    message_id TEXT,
    received_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_emails_received_at ON emails (received_at);
CREATE INDEX IF NOT EXISTS idx_emails_sender ON emails (sender);

-- Dedupe key for Email Routing retries. UNIQUE tolerates multiple NULLs, so
-- rows written before this column existed stay valid.
CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_message_id ON emails (message_id);

-- run with:
-- pnpm exec cf d1 migrations apply <database-id> --local --dir . --pattern "schema.sql"
-- pnpm exec cf d1 migrations apply <database-id> --dir . --pattern "schema.sql"
