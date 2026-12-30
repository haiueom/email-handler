# AGENTS.md

## Stack

- **Runtime**: Cloudflare Workers
- **Database**: Cloudflare D1 (SQLite)
- **Email parsing**: `postal-mime` v4
- **Web inbox**: React 19 + Vite (Cloudflare Vite plugin), served as Workers static assets
- **TypeScript**: v7

## Project Structure

```
email-handler/
├── src/
│   ├── index.ts              # Main worker entry (email handler + API fetch)
│   ├── api.ts                # Authenticated JSON API for the web inbox
│   ├── client/               # React inbox (App.tsx, main.tsx, styles.css)
│   ├── email.ts              # Email handler (parse, filter, store, notify)
│   ├── db.ts                 # D1 operations (saveEmail)
│   ├── parser.ts             # HTML text extraction, OTP detection, summary formatting
│   ├── discord.ts            # Discord webhook notification
│   ├── telegram.ts           # Telegram notification
│   ├── http.ts               # fetch with timeout + bounded retries (429/5xx)
│   ├── dedupe.ts             # Stable dedupe key (Message-ID or SHA-256)
│   ├── filter.ts             # Sender blocklist logic
│   ├── env.d.ts              # Env var types that survive cf-typegen
│   └── types.ts              # TypeScript types
├── public/                   # Static assets copied by Vite (_headers, favicon)
├── index.html                # Vite client entry
├── vite.config.ts            # React + Cloudflare Vite plugin
├── schema.sql                # D1 schema (idempotent, never drops data)
├── reset.sql                 # DESTRUCTIVE: DROP TABLE emails (manual only)
├── migrations/               # One-time upgrades for existing databases
├── cloudflare.config.ts     # Worker config (bindings, assets, assets routing, triggers)
├── .pre-commit-config.yaml   # Pre-commit hooks
├── .github/workflows/ci.yml  # CI workflow
├── tests/                    # Unit tests (Vitest)
└── worker-configuration.d.ts # Generated types (cf workers types)
```

## Architecture

### Email Flow

1. **Incoming email** triggers `handleEmail(message, env, ctx)` in `src/email.ts`
2. **Check envelope sender**: rejected before the body is read if `message.from` is blocked
3. **Parse MIME** with `postal-mime`
4. **Check the `From:` header** too — both senders are checked against the blocklist; a match is rejected with `message.setReject()`
5. **Extract text**: Prefers `parsedEmail.text`, falls back to `extractTextFromHtml(html)` for HTML-only emails (HTML is capped at 512 K chars before the tag regex sees it)
6. **Dedupe**: `computeDedupeKey()` produces `mid:<recipient>:<message-id>` (or `sha256:<recipient>:<hex>`); a duplicate delivery is skipped before archiving or notifying
7. **Save to D1** via `saveEmail()` — returns the row ID, or `{ status: 'duplicate' }`
8. **Build summary** with `buildEmailSummary()` — formats as plain text
9. **Send notifications** via `ctx.waitUntil()` — Discord (embed + `.txt` attachment), Telegram (`sendDocument` + HTML caption), both with OTP
10. **Fallback**: On error, forwards raw email to `FALLBACK_EMAIL` if configured

### Web inbox

Static assets serve the React SPA at `/`; `run_worker_first` sends only `/api/*` to the Worker. `handleApi()` in `src/api.ts` fails closed (503) when `AUTH_TOKEN` is unset, accepts the `mailbox_session` cookie or a bearer header (SHA-256 digest comparison), then queries D1 with bound parameters.

- `POST /api/login` checks the `AUTH_TOKEN` password and sets an HttpOnly `mailbox_session` cookie holding a SHA-256 digest of `mailbox-session:<token>`; `POST /api/logout` clears it, and other routes accept the cookie or a bearer header
- `GET /api/emails` fetches `limit + 1` rows to compute `nextOffset` without a `COUNT(*)`
- detail reads archived `body_html` from R2 when D1 holds a pointer, with a 1 MB display cap
- email HTML only renders in a sandboxed iframe with its own CSP; remote images, styles and fonts are always blocked (only `data:` images render)

### OTP Detection

`extractOtpCodes(text)` in `src/parser.ts`:

- Two keyword tiers: strong (`verification`, `otp`, `passcode`, `one-time`, `2fa`, ...) accept a 4-8 character code; weak (`code`, `pin`) require at least 6 digits, so years, order numbers and postcodes are not reported
- Accepts alphanumeric codes (`A1B2C3`) and short alpha-prefixed tokens (`G-482913`); any letter-bearing token needs at least 2 digits
- Excludes phone numbers (country code prefix, phone/mobile/cell context)
- Excludes codes embedded in larger numbers
- Works on both plain text and HTML-extracted text

`extractTextFromHtml(html)` in `src/parser.ts`:

- Removes tags (including quoted attributes containing `>`), script/style blocks, and comments
- Decodes named (`&amp;`), decimal (`&#39;`) and hex (`&#x27;`) entities in a single pass, so `&amp;lt;` becomes `&lt;` rather than `<`

### Blocklist

Configured via env vars:

- `BLOCKED_EMAILS`: Comma-separated exact addresses (case-insensitive)
- `BLOCK_PATTERNS`: Comma-separated domain patterns (`*` = wildcard)

Example:

```
BLOCKED_EMAILS=spam@example.com,scam@test.com
BLOCK_PATTERNS=spam.com,*.spam.com
```

Parsed at runtime by `getBlockedEmails(env)` and `getBlockPatterns(env)` in `src/filter.ts`.

`isSenderBlocked()` compiles both env vars into one cache entry (a `Set` of exact addresses plus the domain regexes) keyed by the raw env values. Because the key covers `BLOCKED_EMAILS` too, a rotated secret applies on the next invocation instead of waiting for the isolate to be recycled. Patterns are escaped before `*` becomes `.*` and anchored with `^...$`, so `*.spam.com` cannot match `evilspam.com` or `spam.com.evil.com`.

## Commands

```bash
pnpm dev          # Vite + Worker dev server (Cloudflare plugin)
pnpm build        # Build the React client and Worker bundle
pnpm preview      # Build, then preview in the Workers runtime
pnpm deploy       # Verify, build, then deploy to Cloudflare
pnpm cf-typegen   # Regenerate worker-configuration.d.ts from cloudflare.config.ts
pnpm typecheck    # Run TypeScript type checks
pnpm test         # Run unit tests (Vitest)
pnpm format:check # Prettier check for src/, tests/ and cloudflare.config.ts
pnpm bundle:check # Build, then cf deploy --dry-run (bundle validity)
pnpm verify       # typecheck + format:check + test + bundle:check
pnpm precommit    # Run TypeScript + Prettier checks
```

## Environment Variables

All configured in Worker secrets or `.dev.vars`: (`DB` and `RAW_BUCKET` come from bindings in `cloudflare.config.ts`)

| Variable              | Type     | Usage                                  |
| --------------------- | -------- | -------------------------------------- |
| `DB`                  | Binding  | D1 database (configured in `cloudflare.config.ts`) |
| `DISCORD_WEBHOOK_URL` | Optional | Discord webhook for notifications      |
| `TELEGRAM_BOT_TOKEN`  | Optional | Telegram bot token from @BotFather     |
| `TELEGRAM_CHAT_ID`    | Optional | Telegram chat ID for notifications     |
| `FALLBACK_EMAIL`      | Secret   | Fallback recipient on processing error |
| `BLOCKED_EMAILS`      | Optional | Comma-separated sender addresses       |
| `BLOCK_PATTERNS`      | Optional | Comma-separated domain patterns        |
| `RETENTION_DAYS`      | Optional | Delete emails older than N days        |
| `AUTH_TOKEN`          | Secret   | Web inbox password and bearer token    |
| `RAW_BUCKET`          | Binding  | R2 bucket (`email-raw`) for oversized fields |

## Database

Schema in `schema.sql` is **idempotent** (`CREATE TABLE IF NOT EXISTS` + indexes) and never drops data, so it is safe to re-run.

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

`reset.sql` is the destructive counterpart (`DROP TABLE emails`) and must only be run manually — never against production by accident.

### Dedupe

`computeDedupeKey(messageId, rawBuffer, recipient)` in `src/dedupe.ts` produces the value stored in `message_id`:

- `mid:<recipient>:<lowercase message-id>` when the message has a `Message-ID` header (preferred, survives byte differences)
- `sha256:<recipient>:<hex>` of the raw MIME when it does not

The recipient scope matters: one mailing delivered to two routed inboxes carries the same `Message-ID`, and that second copy is a separate email, not a retry.

`handleEmail()` first calls `emailExists()` so a retry is skipped before the raw MIME is uploaded to R2. `saveEmail()` still uses `INSERT ... ON CONFLICT(message_id) DO NOTHING` and returns `{ status: 'duplicate' }` when `meta.changes === 0`, which covers the race between the check and the insert. The `UNIQUE` index tolerates multiple `NULL`s, so rows written before the column existed stay valid.

Databases created before this column need the one-time migration `migrations/001-add-message-id.sql` before running `schema.sql`.

### Message size limits

| Limit                       | Behaviour                                                                 |
| --------------------------- | ------------------------------------------------------------------------- |
| 10 MB `rawSize`             | Not parsed; forwarded straight to `FALLBACK_EMAIL`.                       |
| 256 KB per stored field     | `raw_email` / `body_html` go to R2 with a pointer, `body_text` is clamped. |
| 512 K chars HTML (extract)  | Only the head is converted to text; bounds the tag regex on hostile input. |
| 200 K chars (summary)       | The `.txt` attachment is truncated with an explicit marker.               |
| 1024 chars                  | Telegram caption: text fields are shortened until it fits.                |

The inline cap keeps a row under D1's 1 MB row limit; the marker means a field is never a silently truncated, unparseable copy.

### Large message archival (R2)

`RAW_BUCKET` is a real binding declared in `cloudflare.config.ts` as `bindings.r2({ name: 'email-raw' })`, so `pnpm cf-typegen` generates `RAW_BUCKET: R2Bucket` into `worker-configuration.d.ts`. It is not declared in `src/env.d.ts`.

Fields over 256 KB are archived instead of discarded:

- `storeRaw()` in `src/email.ts` uploads a large or non-UTF-8 raw MIME to `raw/<sha256>.eml` and stores `[raw MIME archived in R2: raw/<sha256>.eml]` in `raw_email`. Binary MIME is never decoded inline: a lossy decode could not be parsed back.
- `storeField()` does the same for an oversized `body_html` (`html/<sha256>.html`); an oversized `body_text` is truncated by `clampText()` with an explicit marker, because it is the searchable column.
- If the upload fails, it logs the error and falls back to the marker, so the D1 row is still written.
- Without the binding (e.g. local dev before `cf r2 buckets create --name email-raw`), behaviour is unchanged: an explicit marker is stored.

Rename the bucket by editing `bindings.r2({ name: ... })` in `cloudflare.config.ts`, then re-run `pnpm cf-typegen`.

### Data retention (opt-in)

Deletion is **off by default**. `cloudflare.config.ts` ships with the `triggers` block commented out, so Cloudflare never invokes `scheduled()` and emails are kept indefinitely.

The capability is in the code for anyone who wants it:

- `parseRetentionDays(raw)` in `src/db.ts` returns `null` for unset, empty, non-integer, zero or negative values, so a typo disables cleanup instead of deleting everything.
- `deleteOldEmails(db, days)` runs `DELETE FROM emails WHERE received_at < datetime('now', ?)`. The cutoff is computed by SQLite, so it uses the database clock and the same `YYYY-MM-DD HH:MM:SS` text format as `received_at`.
- `scheduled()` in `src/index.ts` reads `RETENTION_DAYS`, skips when it is `null`, and runs the cleanup inside `ctx.waitUntil()`; failures are logged and never fail the invocation.
- Expired rows are selected first (`listArchivedRawKeys()`), then deleted, then the R2 blobs they pointed at are removed too, in batches of 1000 keys. Without that the pointers would vanish but the objects would stay forever.

To enable it: uncomment the `triggers` block in `cloudflare.config.ts`, deploy, then `cf workers secrets update RETENTION_DAYS --text 90`. Without a cron trigger the handler is never called, so the secret alone changes nothing.

To wipe the table on purpose, run `reset.sql` — that is the other destructive path, and it is manual.

## Error Handling

- Email processing errors log to console and forward to `FALLBACK_EMAIL` if configured
- Blocked senders are rejected even when parsing fails: the envelope sender (`message.from`) is checked before the body is buffered, then again after parsing alongside the `From:` header
- Fail-closed on blocklist: if the raw stream cannot be read, the envelope sender is still checked before forwarding
- Notification requests retry up to 3 times on `408`/`425`/`429`/`5xx`, honour `Retry-After` clamped to 8s, and abort each attempt after 10s (`src/http.ts`)
- Notification failures are logged and never fail the email handler; failures throw with the response body included in the error message
- Oversized messages are never buffered: they are forwarded to the fallback before parsing
- Duplicate deliveries are logged (`Duplicate email ignored: <key>`) and skipped: no second row, no second notification

## Type Safety

- `worker-configuration.d.ts` generated from `cloudflare.config.ts` via `pnpm cf-typegen` (`cf workers types -o worker-configuration.d.ts`); only bindings declared in `cloudflare.config.ts` (e.g. `DB`, `RAW_BUCKET`, `AUTH_TOKEN`) survive regeneration. `cf workers types` does not read `.dev.vars`, which is gitignored, so on a fresh clone it would drop every secret-derived field
- `src/env.d.ts` declares the optional env vars that are not bindings in `cloudflare.config.ts` (`DISCORD_WEBHOOK_URL`, `FALLBACK_EMAIL`, `TELEGRAM_*`, `BLOCKED_EMAILS`, `BLOCK_PATTERNS`, `RETENTION_DAYS`). It merges into the generated `Env` type through declaration merging, so `pnpm cf-typegen` can be re-run anywhere without breaking `pnpm typecheck`
- `tsconfig.json` includes both `src/**/*.ts` and `tests/**/*.ts`, so tests are type-checked (Vitest only transpiles, it does not type-check)
- `noUncheckedIndexedAccess` is on, so `match[1]` / `inserts[0][5]` are `T | undefined` and must be narrowed before use
- D1 query results typed via `EmailRow` interface

## Testing Locally

1. Create `.dev.vars`:

    ```
    DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/<id>/<token>
    FALLBACK_EMAIL=you@example.com
    ```

2. Create the local D1 schema (runs `schema.sql` against `.cloudflare/state`):

    ```bash
    pnpm exec cf d1 migrations apply 074a2cf1-4e48-478e-b3f5-5665690d6601 --local --dir . --pattern "schema.sql"
    ```

    The database ID is the `DB` binding in `cloudflare.config.ts`. `cf d1 query --local` is not implemented in cf 1.4.0, so `migrations apply` is the way to run SQL against the local database. A fresh dev server starts with an empty D1, and `/api/emails` then answers 500 `no such table: emails` until this runs.

3. Start dev server:
    ```bash
    pnpm dev
    ```

## Deployment

1. Create production D1 database:

    ```bash
    pnpm exec cf d1 create --name email-db
    # Copy the database ID into cloudflare.config.ts:
    # DB: bindings.d1({ name: 'email-db', id: '<database-id>' })
    pnpm exec cf d1 migrations apply <database-id> --dir . --pattern "schema.sql"
    ```

    An existing database from before the dedupe column also needs the one-time migration `migrations/001-add-message-id.sql` (see `README.md`): `pnpm exec cf d1 migrations apply <database-id> --dir ./migrations`.

2. Create the R2 bucket. `cloudflare.config.ts` declares an active `RAW_BUCKET` binding, so the bucket must exist:

    ```bash
    pnpm exec cf r2 buckets create --name email-raw
    ```

3. Set secrets:

    ```bash
    pnpm exec cf workers secrets update AUTH_TOKEN --text <value>
    pnpm exec cf workers secrets update DISCORD_WEBHOOK_URL --text <value>
    pnpm exec cf workers secrets update FALLBACK_EMAIL --text <value>
    # Optional:
    pnpm exec cf workers secrets update TELEGRAM_BOT_TOKEN --text <value>
    pnpm exec cf workers secrets update TELEGRAM_CHAT_ID --text <value>
    pnpm exec cf workers secrets update BLOCKED_EMAILS --text <value>
    pnpm exec cf workers secrets update BLOCK_PATTERNS --text <value>
    # Only when retention is enabled (needs a cron trigger too):
    pnpm exec cf workers secrets update RETENTION_DAYS --text 90
    ```

4. Deploy. Pushing to `main` triggers the Cloudflare Workers Builds integration, which builds and deploys automatically; `pnpm deploy` is only needed for a manual deploy from a local machine. Workers Builds needs the build command `pnpm build` and the deploy command `pnpm exec cf deploy --prebuilt` (deploying the build output that `pnpm build` just wrote to `.cloudflare/output`):

    ```bash
    pnpm deploy
    ```

5. Configure email routing in Cloudflare dashboard to point to this worker.
