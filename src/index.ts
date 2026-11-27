import { handleEmail } from './email';
import { deleteOldEmails, parseRetentionDays } from './db';

export default {
	email: handleEmail,

	/**
	 * Retention cleanup, opt-in.
	 *
	 * Cloudflare only calls this when `wrangler.jsonc` declares a cron trigger.
	 * This project ships without one, so `scheduled()` never runs here. Enable it
	 * by uncommenting the `triggers` block and setting `RETENTION_DAYS`.
	 */
	scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
		const retentionDays = parseRetentionDays(env.RETENTION_DAYS);
		if (retentionDays === null) return;

		ctx.waitUntil(
			deleteOldEmails(env.DB, retentionDays)
				.then((deleted) => console.info(`Retention: deleted ${deleted} email(s) older than ${retentionDays} day(s).`))
				.catch((error) => console.error('Retention cleanup failed:', error)),
		);
	},
} satisfies ExportedHandler<Env>;
