import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { deleteOldEmails, parseRetentionDays } from '../src/db';
import worker from '../src/index';

describe('parseRetentionDays', () => {
	it('returns null when unset', () => {
		expect(parseRetentionDays(undefined)).toBeNull();
		expect(parseRetentionDays('')).toBeNull();
	});

	it('returns null for values that must not delete anything', () => {
		expect(parseRetentionDays('0')).toBeNull();
		expect(parseRetentionDays('-5')).toBeNull();
		expect(parseRetentionDays('abc')).toBeNull();
		expect(parseRetentionDays('1.5')).toBeNull();
	});

	it('accepts positive integers', () => {
		expect(parseRetentionDays('90')).toBe(90);
		expect(parseRetentionDays(' 30 ')).toBe(30);
	});
});

function createDb(result: { success?: boolean; changes?: number; rows?: { raw_email: string | null; body_html: string | null }[] } = {}) {
	const prepared: string[] = [];
	const bound: unknown[][] = [];
	const db = {
		prepare: (sql: string) => {
			prepared.push(sql);
			return {
				bind: (...args: unknown[]) => {
					bound.push(args);
					return {
						run: async () => ({ success: result.success ?? true, meta: { changes: result.changes ?? 0 } }),
						all: async () => ({ results: result.rows ?? [] }),
					};
				},
			};
		},
	} as unknown as D1Database;

	return { db, prepared, bound };
}

describe('deleteOldEmails', () => {
	it('deletes rows older than the retention window and returns the count', async () => {
		const { db, prepared, bound } = createDb({ changes: 12 });

		await expect(deleteOldEmails(db, 90)).resolves.toBe(12);

		expect(prepared[0]).toContain("datetime('now', ?)");
		expect(bound[0]).toEqual(['-90 days']);
	});

	it('throws when D1 reports a failure', async () => {
		const { db } = createDb({ success: false });

		await expect(deleteOldEmails(db, 30)).rejects.toThrow('Failed to delete expired emails');
	});
});

function createCtx() {
	const pending: Promise<unknown>[] = [];
	const ctx = {
		waitUntil: (promise: Promise<unknown>) => pending.push(promise),
		passThroughOnException: () => undefined,
	} as unknown as ExecutionContext;

	return { ctx, pending };
}

function createEnv(db: D1Database, overrides: Record<string, unknown> = {}) {
	return { DB: db, FALLBACK_EMAIL: 'fallback@example.com', ...overrides } as unknown as Env;
}

let infoSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
	errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('scheduled handler', () => {
	const controller = { scheduledTime: Date.now(), cron: '0 3 * * *', noRetry: () => undefined } as unknown as ScheduledController;

	it('does nothing when retention is not configured', () => {
		const { db, prepared } = createDb();
		const { ctx, pending } = createCtx();

		worker.scheduled(controller, createEnv(db), ctx);

		expect(pending).toHaveLength(0);
		expect(prepared).toHaveLength(0);
	});

	it('does nothing when retention is configured to a non-positive value', () => {
		const { db, prepared } = createDb();
		const { ctx, pending } = createCtx();

		worker.scheduled(controller, createEnv(db, { RETENTION_DAYS: '0' }), ctx);

		expect(pending).toHaveLength(0);
		expect(prepared).toHaveLength(0);
	});

	it('deletes expired emails when retention is configured', async () => {
		const { db, prepared, bound } = createDb({ changes: 3 });
		const { ctx, pending } = createCtx();

		worker.scheduled(controller, createEnv(db, { RETENTION_DAYS: '90' }), ctx);

		expect(pending).toHaveLength(1);
		await Promise.all(pending);

		expect(prepared.some((sql) => sql.includes('DELETE FROM emails'))).toBe(true);
		expect(bound[0]).toEqual(['-90 days']);
		expect(infoSpy).toHaveBeenCalledWith('Retention: deleted 3 email(s) older than 90 day(s).');
	});

	it('deletes the R2 blobs the expired rows point at', async () => {
		const { db } = createDb({
			changes: 2,
			rows: [
				{ raw_email: '[raw MIME archived in R2: raw/aaa.eml]', body_html: '' },
				{ raw_email: '', body_html: '[body HTML archived in R2: html/bbb.html]' },
			],
		});
		const { ctx, pending } = createCtx();
		const del = vi.fn(async () => undefined);

		worker.scheduled(controller, createEnv(db, { RETENTION_DAYS: '90', RAW_BUCKET: { delete: del } }), ctx);
		await Promise.all(pending);

		expect(del).toHaveBeenCalledWith(['raw/aaa.eml', 'html/bbb.html']);
	});

	it('logs a cleanup failure without throwing', async () => {
		const { db } = createDb({ success: false });
		const { ctx, pending } = createCtx();

		worker.scheduled(controller, createEnv(db, { RETENTION_DAYS: '7' }), ctx);
		await Promise.all(pending);

		expect(errorSpy).toHaveBeenCalledWith('Retention cleanup failed:', expect.any(Error));
	});
});
