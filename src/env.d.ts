/**
 * Env vars that do not come from a wrangler.jsonc binding.
 *
 * `wrangler types` only emits these when `.dev.vars` exists, and `.dev.vars` is
 * gitignored. A fresh clone that runs `pnpm cf-typegen` would therefore
 * regenerate `worker-configuration.d.ts` without them and `pnpm typecheck`
 * would fail. Declaring them here merges into the generated `interface Env`
 * through TypeScript declaration merging, so they survive regeneration.
 *
 * Bindings such as `DB` stay in `worker-configuration.d.ts` because they are
 * derived from `wrangler.jsonc` and are always emitted.
 */
interface Env {
	/** Discord webhook URL for notifications. Optional. */
	DISCORD_WEBHOOK_URL?: string;
	/** Telegram bot token from @BotFather. Requires TELEGRAM_CHAT_ID. */
	TELEGRAM_BOT_TOKEN?: string;
	/** Telegram chat ID for notifications. Requires TELEGRAM_BOT_TOKEN. */
	TELEGRAM_CHAT_ID?: string;
	/** Recipient for raw emails that fail processing. */
	FALLBACK_EMAIL: string;
	/** Comma-separated exact sender addresses to block. */
	BLOCKED_EMAILS?: string;
	/** Comma-separated domain patterns to block (`*` wildcard). */
	BLOCK_PATTERNS?: string;
	/**
	 * Delete stored emails older than this many days.
	 *
	 * Retention is opt-in and needs a cron trigger in `wrangler.jsonc`: without
	 * one, `scheduled()` is never invoked and this value is inert. Unset, empty,
	 * or non-positive values also disable the cleanup.
	 */
	RETENTION_DAYS?: string;
	/**
	 * Optional R2 binding for full-fidelity raw MIME.
	 *
	 * When present, messages larger than the inline cap are archived to R2 and
	 * only a pointer is stored in D1. Without it, an explicit marker is stored.
	 */
	RAW_BUCKET?: R2Bucket;
}
