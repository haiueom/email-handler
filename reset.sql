-- DESTRUCTIVE: deletes every stored email.
-- Only run this on purpose. schema.sql never drops data.
--
-- pnpm exec cf d1 migrations apply <database-id> --local --dir . --pattern "reset.sql"
-- pnpm exec cf d1 migrations apply <database-id> --dir . --pattern "reset.sql"

DROP TABLE IF EXISTS emails;
