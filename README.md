# Email Handler

English | [Indonesian](README_id.md)

![email-handler](https://github.com/user-attachments/assets/538b2ab3-fc5d-4738-994a-c404059ceb2c)

A serverless Cloudflare Email Worker that parses incoming emails, stores them in D1, and sends notifications to Discord and Telegram.

## Features

- **Email parsing**: Parses raw MIME with `postal-mime`, extracts text from HTML, and detects OTP codes (numeric and alphanumeric, with strong/weak keyword tiers to avoid false positives).
- **Sender blocklist**: Rejects emails from specific addresses or domain patterns (supports `*` wildcard, configured via env vars).
- **D1 storage**: Stores full email data (sender, recipient, subject, body text, body HTML, raw MIME) in Cloudflare D1.
- **Web inbox**: A React single-page client served by the same Worker, with search, pagination and HTML/text views. One password (`AUTH_TOKEN`) unlocks it through an HttpOnly session cookie; there are no user accounts.
- **Dedupe**: A stable key (`Message-ID`, or a SHA-256 of the raw MIME when absent) scoped to the recipient and behind a `UNIQUE` index, so an Email Routing retry never creates a second row or a second OTP notification.
- **R2 archival**: Raw MIME or HTML over 256 KB is uploaded to the `email-raw` bucket and D1 keeps a pointer, instead of storing a truncated copy.
- **Discord notification**: Posts a `.txt` summary with embedded OTP codes to a Discord webhook.
- **Telegram notification**: Uploads the same `.txt` summary as a document, with metadata in an HTML caption (single API call).
- **Opt-in retention**: Optional daily cleanup driven by `RETENTION_DAYS`; off by default, so nothing is deleted unless you enable it.
- **Resilient delivery**: Notifications retry on `429`/`5xx` (honouring `Retry-After`) and time out after 10s per attempt.
- **Bounded processing**: Messages over 10 MB are forwarded to the fallback instead of parsed; fields over 256 KB are archived or clamped instead of blowing D1's row limit.

## How It Works

On each incoming email:

1. Messages over 10 MB are forwarded to `FALLBACK_EMAIL` without being parsed.
2. The envelope sender is checked against the blocklist before the body is read; after parsing the `From:` header is checked too. Rejected emails get `setReject`.
3. Text is extracted from the HTML body (robust against attributes, script/style, and comments; named/decimal/hex entity decoding); OTP codes are detected.
4. A dedupe key is computed from the recipient plus `Message-ID` (or a SHA-256 of the raw MIME). A duplicate delivery stops here, before any R2 upload.
5. Raw MIME over 256 KB, and oversized HTML, are uploaded to R2 and replaced with pointers.
5. The email is inserted into D1 with `ON CONFLICT DO NOTHING`; a duplicate delivery stops here, with no second notification.
6. A `.txt` summary is built and sent to Discord/Telegram with OTP codes highlighted.
7. On error, the blocklist is re-checked (fail-closed) and the raw email is forwarded to `FALLBACK_EMAIL` if configured.

## Configuration

### Environment Variables

| Variable              | Description                                             | Required |
| --------------------- | ------------------------------------------------------- | -------- |
| `DISCORD_WEBHOOK_URL` | Discord webhook URL for email notifications             | No       |
| `TELEGRAM_BOT_TOKEN`  | Telegram bot token from @BotFather                      | No       |
| `TELEGRAM_CHAT_ID`    | Telegram chat ID to post notifications to               | No       |
| `FALLBACK_EMAIL`      | Fallback recipient if processing fails; optional       | No       |
| `BLOCKED_EMAILS`      | Comma-separated exact sender addresses to block         | No       |
| `BLOCK_PATTERNS`      | Comma-separated domain patterns to block (`*` wildcard) | No       |
| `RETENTION_DAYS`      | Delete stored emails older than this many days (opt-in) | No       |
| `AUTH_TOKEN`          | Web inbox password (also accepted as bearer token)      | No*      |
| `RAW_BUCKET`          | R2 binding (`email-raw`) to archive oversized fields    | No       |

> Discord and Telegram are both optional. If neither is configured, emails are stored in D1 without a notification.
> `AUTH_TOKEN` is optional for email capture, but the web inbox/API fails closed (503) until it is set.

Example `.env`:

```env
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/<id>/<token>
TELEGRAM_BOT_TOKEN=123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11
TELEGRAM_CHAT_ID=123456789
FALLBACK_EMAIL=you@example.com
BLOCKED_EMAILS=spam@example.com,scam@test.com
BLOCK_PATTERNS=spam.com,*.spam.com
AUTH_TOKEN=replace-with-openssl-rand-hex-32
```

## Setup

### Prerequisites

- [Node.js](https://nodejs.org/) (v22.12+)
- [pnpm](https://pnpm.io/)
- A [Cloudflare account](https://dash.cloudflare.com/sign-up)
- A domain added to Cloudflare (for email routing)

### 1. Clone and install

```bash
git clone https://github.com/haiueom/email-handler.git
cd email-handler
pnpm install
```

### 2. Create D1 database

```bash
pnpm exec cf d1 create --name email-db
```

Copy the database ID from the output and replace it in `cloudflare.config.ts`:

```ts
DB: bindings.d1({ name: "email-db", id: "<your-database-id>" }),
```

### 3. Initialize the database schema

`schema.sql` is idempotent (`CREATE TABLE IF NOT EXISTS` plus indexes) and **never drops data**, so it is safe to re-run after an upgrade.

Upgrading a database created before the `message_id` dedupe column? Run the one-time migration first:

```bash
pnpm exec cf d1 migrations apply <your-database-id> --local --dir ./migrations
pnpm exec cf d1 migrations apply <your-database-id> --dir ./migrations
```

Fresh databases do not need it — `schema.sql` already creates the column.

For local development (`--local` writes to `.cloudflare/state`):

```bash
pnpm exec cf d1 migrations apply <your-database-id> --local --dir . --pattern "schema.sql"
```

For production:

```bash
pnpm exec cf d1 migrations apply <your-database-id> --dir . --pattern "schema.sql"
```

> To wipe the database, use `reset.sql` — it runs `DROP TABLE emails` and deletes every stored message. Never point `reset.sql` at production by accident.

### 4. Configure environment variables

Create a `.dev.vars` file for local development:

```env
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/<id>/<token>
FALLBACK_EMAIL=you@example.com
AUTH_TOKEN=dev-token
```

For production, set secrets via the `cf` CLI:

```bash
pnpm exec cf workers secrets update AUTH_TOKEN --text <value>
pnpm exec cf workers secrets update DISCORD_WEBHOOK_URL --text <value>
pnpm exec cf workers secrets update FALLBACK_EMAIL --text <value>

# Optional:
pnpm exec cf workers secrets update TELEGRAM_BOT_TOKEN --text <value>
pnpm exec cf workers secrets update TELEGRAM_CHAT_ID --text <value>
pnpm exec cf workers secrets update BLOCKED_EMAILS --text <value>
pnpm exec cf workers secrets update BLOCK_PATTERNS --text <value>

# Only when retention is enabled (it also needs a cron trigger):
pnpm exec cf workers secrets update RETENTION_DAYS --text 90
```

### 5. Create the R2 bucket

`cloudflare.config.ts` declares an active `RAW_BUCKET` binding, so the bucket must exist before the Worker can start:

```bash
pnpm exec cf r2 buckets create --name email-raw
```

### 6. Local development

```bash
pnpm dev
```

Vite serves the React inbox and runs the Worker (with local D1/R2) through the Cloudflare Vite plugin. Open the printed URL (default `http://localhost:5173`) and enter the password: the `AUTH_TOKEN` value from `.dev.vars`.

### 7. Deploy

Pushing to `main` triggers the Cloudflare Workers Builds integration, which builds and deploys the Worker automatically. Its build command must be `pnpm build` and its deploy command `pnpm exec cf deploy --prebuilt` (deploying the build output written to `.cloudflare/output`); without the Vite build there is nothing to deploy. To deploy from your machine instead:

```bash
pnpm deploy
```

`pnpm deploy` runs the checks, builds the client with Vite, then deploys the Worker and its static assets.

### 8. Configure email routing

1. Go to [Cloudflare Dashboard](https://dash.cloudflare.com/) → your domain → **Email** → **Email Routing**.
2. Enable Email Routing for your domain.
3. Under **Routing rules**, create a rule that routes your desired address (e.g. `catch-all` or a specific address) to the `email-handler` Worker.

## Database Schema

Defined in `schema.sql` (idempotent). `reset.sql` is the destructive counterpart.

```sql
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_message_id ON emails (message_id);
```

### Dedupe

`computeDedupeKey(messageId, rawBuffer, recipient)` in `src/dedupe.ts` produces the value stored in `message_id`:

- `mid:<recipient>:<lowercase message-id>` when the message has a `Message-ID` header (preferred, survives byte differences)
- `sha256:<recipient>:<hex>` of the raw MIME when it does not

The recipient scope matters: one mailing delivered to two routed inboxes carries the same `Message-ID`, and that second copy is a separate email, not a retry.

`handleEmail()` first calls `emailExists()` so a retry is skipped before the raw MIME is uploaded to R2. `saveEmail()` still uses `INSERT ... ON CONFLICT(message_id) DO NOTHING` and returns `{ status: 'duplicate' }` when `meta.changes === 0`, which covers the race between the check and the insert. The `UNIQUE` index tolerates multiple `NULL`s, so rows written before the column existed stay valid.

Databases created before this column need the one-time migration `migrations/001-add-message-id.sql` before running `schema.sql`.

### Message size limits

| Limit                          | Behaviour                                                             |
| ------------------------------ | --------------------------------------------------------------------- |
| 10 MB (`rawSize`)              | Message is not parsed; forwarded straight to `FALLBACK_EMAIL`.        |
| 256 KB per stored field        | `raw_email` / `body_html` go to R2 with a pointer; `body_text` is clamped. |
| 512 K chars HTML (extract)     | Only the head is converted to text; bounds the tag regex.             |
| 200 K chars (summary)          | The `.txt` attachment is truncated with an explicit marker.           |
| 1024 chars (Telegram caption)  | Text fields are shortened until the caption fits; markup is never cut. |

The inline cap keeps a row under D1's 1 MB row limit; the marker means a field is never a silently truncated, unparseable copy.

### Large message archival (R2)

`RAW_BUCKET` is a real binding declared in `cloudflare.config.ts` as `bindings.r2({ name: 'email-raw' })`, so `pnpm cf-typegen` generates `RAW_BUCKET: R2Bucket` into `worker-configuration.d.ts`:

```ts
RAW_BUCKET: bindings.r2({ name: "email-raw" }),
```

Create the bucket once per account:

```bash
pnpm exec cf r2 buckets create --name email-raw
```

`storeRaw()` uploads a large or non-UTF-8 raw MIME to `raw/<sha256>.eml` and D1 stores a pointer (`[raw MIME archived in R2: …]`). `storeField()` does the same for oversized `body_html` (`html/<sha256>.html`). Binary MIME is never decoded inline. If the upload fails, the handler logs it and falls back to the marker, so the row is still written. Without the binding (for example local dev before the bucket exists), an explicit marker is stored instead.

Oversized `body_text` is clamped with an explicit marker rather than archived: it is the searchable column. The 256 KB per-field cap keeps the whole row under D1's 1 MB limit, so a big newsletter no longer fails the INSERT.

### Notification retries

Discord and Telegram calls retry up to 3 times on `408`/`425`/`429`/`5xx`, honour `Retry-After` clamped to 8 seconds, and abort each attempt after 10 seconds (`src/http.ts`). Failures are logged and never fail the email handler.

### Data retention (opt-in)

Deletion is **off by default**. `cloudflare.config.ts` ships with the `triggers` block commented out, so Cloudflare never invokes `scheduled()` and emails are kept indefinitely.

The capability is in the code for anyone who wants it:

- `parseRetentionDays(raw)` in `src/db.ts` returns `null` for unset, empty, non-integer, zero or negative values, so a typo disables cleanup instead of deleting everything.
- `deleteOldEmails(db, days)` runs `DELETE FROM emails WHERE received_at < datetime('now', ?)`. The cutoff is computed by SQLite, so it uses the database clock and the same `YYYY-MM-DD HH:MM:SS` text format as `received_at`.
- `scheduled()` in `src/index.ts` reads `RETENTION_DAYS`, skips when it is `null`, and runs the cleanup inside `ctx.waitUntil()`; failures are logged and never fail the invocation.
- Expired rows are selected first (`listArchivedRawKeys()`), then deleted, then the R2 blobs they pointed at are removed too, in batches of 1000 keys.

To enable it: uncomment the `triggers` block in `cloudflare.config.ts`, deploy, then `pnpm exec cf workers secrets update RETENTION_DAYS --text 90`. Without a cron trigger the handler is never called, so the secret alone changes nothing.

To wipe the table on purpose, run `reset.sql` — that is the other destructive path, and it is manual.

## Web inbox

The Worker serves a React single-page inbox at `/` and a small JSON API under `/api/`. Both are deployed together; no separate Pages project is needed.

The inbox signs in with the single `AUTH_TOKEN` password. `POST /api/login` checks it and sets an HttpOnly `mailbox_session` cookie (`Secure`, `SameSite=Strict`, 30 days); the browser stores no token in script-readable storage. Scripts may still call the API with a header instead:

```http
Authorization: Bearer <AUTH_TOKEN>
```

The API returns `503` when `AUTH_TOKEN` is unset, so a forgotten secret cannot expose stored email. Secrets are compared as SHA-256 digests. The cookie is a stateless digest, so `POST /api/logout` only clears the browser's copy — rotating `AUTH_TOKEN` invalidates every existing session. For multi-user or SSO access, put the Worker behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/) instead.

| Endpoint                  | Method   | Description                                                    |
| ------------------------- | -------- | -------------------------------------------------------------- |
| `/api/login`              | `POST`   | `{ "password": "..." }` sets the HttpOnly session cookie       |
| `/api/logout`             | `POST`   | Clears the session cookie                                      |
| `/api/emails`             | `GET`    | List newest first. Query: `limit` (1-100), `offset`, `q`        |
| `/api/emails/:id`         | `GET`    | Full message; archived HTML is resolved from R2                |

The client renders HTML inside a sandboxed iframe with its own CSP. Remote images, stylesheets and fonts are always blocked — only `data:` images render, so tracking pixels never fire. There is no image toggle. `prefers-color-scheme` drives the light/dark theme, and the layout collapses to a list/reader view on phones.

## CI

GitHub Actions runs typecheck, Prettier, tests and the bundle dry-run on push/PR to `main`/`master` (see `.github/workflows/ci.yml`). The job runs on Node 22 because `@cloudflare/vite-plugin` 2.x requires Node >= 22 and `vitest` 5 requires >= 22.12.

A push to `main` also triggers the Cloudflare Workers Builds integration, which builds and deploys the Worker automatically — no manual `pnpm deploy` needed.

## Scripts

```bash
pnpm dev          # Vite + Worker dev server (Cloudflare plugin)
pnpm build        # Build the React client and Worker bundle
pnpm preview      # Build, then preview in the Workers runtime
pnpm deploy       # Verify, build, then deploy to Cloudflare
pnpm cf-typegen   # Generate Cloudflare binding types
pnpm typecheck    # Run TypeScript type checks
pnpm test         # Run unit tests (Vitest)
pnpm format:check # Prettier check for src/, tests/ and cloudflare.config.ts
pnpm bundle:check # Build, then cf deploy --dry-run (bundle validity)
pnpm verify       # typecheck + format:check + test + bundle:check
pnpm precommit    # Run TypeScript + Prettier checks
```
