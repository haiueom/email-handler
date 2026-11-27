-- DESTRUCTIVE: deletes every stored email.
-- Only run this on purpose. schema.sql never drops data.
--
-- wrangler d1 execute email-db --local --file=reset.sql
-- wrangler d1 execute email-db --remote --file=reset.sql

DROP TABLE IF EXISTS emails;
