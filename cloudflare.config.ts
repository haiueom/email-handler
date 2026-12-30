import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
	worker: {
		name: 'email-handler',
		compatibilityDate: '2025-05-05',
		entrypoint: 'src/index.ts',

		// Workers Logs
		// Docs: https://developers.cloudflare.com/workers/observability/logs/workers-logs/
		observability: {
			enabled: true,
			headSamplingRate: 1,
			logs: {
				enabled: true,
				headSamplingRate: 1,
				persist: true,
				invocationLogs: true,
			},
			traces: {
				enabled: false,
				persist: true,
				headSamplingRate: 1,
			},
		},

		// Smart Placement
		// Docs: https://developers.cloudflare.com/workers/configuration/smart-placement/
		placement: {
			mode: 'smart',
		},

		// Static web inbox (React + Vite). The Vite plugin fills in the built
		// client directory; do not set `directory` here.
		// Docs: https://developers.cloudflare.com/workers/vite-plugin/reference/static-assets/
		assets: {
			notFoundHandling: 'single-page-application',
			runWorkerFirst: ['/api/*'],
		},

		// No cron triggers by default: nothing is deleted automatically. Emails are
		// kept until you remove them yourself (see reset.sql for a manual wipe).
		//
		// Retention cleanup is opt-in. To enable the daily cleanup implemented in
		// `scheduled()` (src/index.ts):
		//
		//   1. uncomment the block below and deploy
		//   2. set the secret:  cf workers secrets update RETENTION_DAYS --text 90
		//
		// Without a cron trigger the `scheduled()` handler is never invoked.
		//
		// triggers: {
		// 	crons: ["0 3 * * *"],
		// },

		// Bindings are declared here (not in src/env.d.ts) so
		// `pnpm cf-typegen` emits `DB: D1Database` and `RAW_BUCKET: R2Bucket`
		// from the config itself.
		env: {
			// D1 database.
			// Docs: https://developers.cloudflare.com/d1/
			DB: bindings.d1({
				name: 'email-db',
				id: '074a2cf1-4e48-478e-b3f5-5665690d6601',
			}),

			// R2 bucket for full-fidelity archival of raw MIME over 256 KB.
			// Without this binding, oversized raw MIME is stored as an explicit marker.
			//
			//   cf r2 buckets create --name email-raw
			//
			RAW_BUCKET: bindings.r2({
				name: 'email-raw',
			}),

			// Required secret: its value lives in `.dev.vars` locally and in Worker
			// secrets remotely. The optional vars (Discord, Telegram, blocklist,
			// retention) stay undeclared so local dev does not warn about them on
			// every start; see src/env.d.ts.
			AUTH_TOKEN: bindings.secret(),
		},
	},
});
