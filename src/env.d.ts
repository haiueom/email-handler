/**
 * Optional env vars that are not bindings in `cloudflare.config.ts`.
 *
 * Only the required secret (`AUTH_TOKEN`) is declared in the config, because a
 * `bindings.secret()` entry that is unset warns on every local dev start. These
 * are read as optional strings, so they are declared here instead.
 */
interface Env {
	/** Discord webhook URL for notifications. Optional. */
	DISCORD_WEBHOOK_URL?: string;
	/** Telegram bot token from @BotFather. Requires TELEGRAM_CHAT_ID. */
	TELEGRAM_BOT_TOKEN?: string;
	/** Telegram chat ID for notifications. Requires TELEGRAM_BOT_TOKEN. */
	TELEGRAM_CHAT_ID?: string;
	/** Recipient for raw emails that fail processing. Optional: forwarding is skipped when unset. */
	FALLBACK_EMAIL?: string;
	/** Comma-separated exact sender addresses to block. */
	BLOCKED_EMAILS?: string;
	/** Comma-separated domain patterns to block (`*` wildcard). */
	BLOCK_PATTERNS?: string;
	/**
	 * Delete stored emails older than this many days.
	 *
	 * Retention is opt-in and needs a cron trigger in `cloudflare.config.ts`:
	 * without one, `scheduled()` is never invoked and this value is inert.
	 * Unset, empty, or non-positive values also disable the cleanup.
	 */
	RETENTION_DAYS?: string;
}
