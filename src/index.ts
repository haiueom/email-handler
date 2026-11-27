import { handleEmail } from './email';
import { deleteOldEmails, parseRetentionDays } from './db';

export default {
	email: handleEmail,

	/**
	 * Daily cron (configured in `wrangler.jsonc`).
	 *
	 * Does nothing unless `RETENTION_DAYS` is set to a positive integer, so the
	 * default deployment keeps every email forever.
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
