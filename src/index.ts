import { handleEmail } from './email';
import { handleApi } from './api';
import { deleteOldEmails, listArchivedRawKeys, parseRetentionDays } from './db';

export default {
	email: handleEmail,

	/** Serves the web inbox JSON API. Static files are handled by Workers assets. */
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (pathname.startsWith('/api/')) return handleApi(request, env);
		return new Response('Not found', { status: 404 });
	},

	/**
	 * Retention cleanup, opt-in.
	 *
	 * Cloudflare only calls this when `cloudflare.config.ts` declares a cron trigger.
	 * This project ships without one, so `scheduled()` never runs here. Enable it
	 * by uncommenting the `triggers` block and setting `RETENTION_DAYS`.
	 *
	 * Archived R2 blobs are removed as well; without that the pointers vanish but
	 * the objects would stay forever.
	 */
	scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
		const retentionDays = parseRetentionDays(env.RETENTION_DAYS);
		if (retentionDays === null) return;

		ctx.waitUntil(
			(async () => {
				// Collect before deleting: the rows hold the only pointer to the blobs.
				const keys = await listArchivedRawKeys(env.DB, retentionDays);
				const deleted = await deleteOldEmails(env.DB, retentionDays);

				if (env.RAW_BUCKET && keys.length > 0) {
					// R2 accepts at most 1000 keys per delete call.
					for (let i = 0; i < keys.length; i += 1000) {
						await env.RAW_BUCKET.delete(keys.slice(i, i + 1000));
					}
				}

				console.info(`Retention: deleted ${deleted} email(s) older than ${retentionDays} day(s).`);
			})().catch((error) => console.error('Retention cleanup failed:', error)),
		);
	},
} satisfies ExportedHandler<Env>;
