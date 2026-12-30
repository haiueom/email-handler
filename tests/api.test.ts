import { describe, expect, it } from 'vitest';
import { handleApi, tokensMatch } from '../src/api';

type DbResult = { rows?: unknown[]; row?: unknown; changes?: number };

function createDb(handler: (sql: string, args: unknown[]) => DbResult = () => ({})) {
	const calls: { sql: string; args: unknown[] }[] = [];

	const db = {
		prepare(sql: string) {
			const call = { sql, args: [] as unknown[] };
			calls.push(call);
			const statement = {
				bind(...args: unknown[]) {
					call.args = args;
					return statement;
				},
				all: async () => ({ results: handler(sql, call.args).rows ?? [], success: true, meta: {} }),
				first: async () => handler(sql, call.args).row ?? null,
				run: async () => ({ success: true, meta: { changes: handler(sql, call.args).changes ?? 1 } }),
			};
			return statement;
		},
	} as unknown as D1Database;

	return { db, calls };
}

function createBucket(files: Record<string, { text: string; size?: number }> = {}) {
	const deleted: string[][] = [];
	const bucket = {
		get: async (key: string) => {
			const file = files[key];
			if (!file) return null;
			return {
				size: file.size ?? new TextEncoder().encode(file.text).byteLength,
				text: async () => file.text,
				body: new Blob([file.text]).stream(),
				httpMetadata: { contentType: 'text/html; charset=utf-8' },
			};
		},
		delete: async (keys: string[]) => {
			deleted.push(keys);
		},
	} as unknown as R2Bucket;

	return { bucket, deleted };
}

function createRequest(path: string, token = 's3cret', init: RequestInit = {}) {
	const headers = new Headers(init.headers);
	if (token) headers.set('authorization', `Bearer ${token}`);
	return new Request(`https://mail.example${path}`, { ...init, headers });
}

function createEnv(db: D1Database, overrides: Record<string, unknown> = {}) {
	return { DB: db, AUTH_TOKEN: 's3cret', ...overrides } as unknown as Env;
}

describe('tokensMatch', () => {
	it('accepts only the exact token', async () => {
		await expect(tokensMatch('s3cret', 's3cret')).resolves.toBe(true);
		await expect(tokensMatch('s3cret', 's3cres')).resolves.toBe(false);
		await expect(tokensMatch('', 's3cret')).resolves.toBe(false);
	});
});

describe('handleApi auth', () => {
	it('rejects a missing or wrong bearer token', async () => {
		const { db } = createDb();
		const env = createEnv(db);

		expect((await handleApi(createRequest('/api/emails', ''), env)).status).toBe(401);
		expect((await handleApi(createRequest('/api/emails', 'wrong'), env)).status).toBe(401);
	});

	it('fails closed when AUTH_TOKEN is not configured', async () => {
		const { db } = createDb();
		const response = await handleApi(createRequest('/api/emails'), createEnv(db, { AUTH_TOKEN: undefined }));
		expect(response.status).toBe(503);
	});
});

describe('handleApi emails', () => {
	it('lists one extra row to detect the next page', async () => {
		const rows = [
			{ id: 3, subject: 'Three' },
			{ id: 2, subject: 'Two' },
			{ id: 1, subject: 'One' },
		];
		const { db, calls } = createDb(() => ({ rows }));
		const response = await handleApi(createRequest('/api/emails?limit=2&offset=0'), createEnv(db));
		const body = (await response.json()) as { emails: unknown[]; nextOffset: number | null };

		expect(response.status).toBe(200);
		expect(body.emails).toHaveLength(2);
		expect(body.nextOffset).toBe(2);
		expect(calls[0]?.args).toEqual([3, 0]);
	});

	it('binds a search term to every searched column', async () => {
		const { db, calls } = createDb(() => ({ rows: [] }));
		await handleApi(createRequest('/api/emails?q=50%25_off'), createEnv(db));

		expect(calls[0]?.sql).toContain('body_text LIKE');
		expect(calls[0]?.args.slice(0, 4)).toEqual(Array.from({ length: 4 }, () => '%50\\%\\_off%'));
	});

	it('resolves archived HTML from R2', async () => {
		const row = {
			id: 7,
			recipient: 'inbox@example.com',
			sender: 'alice@example.com',
			subject: 'Hello',
			body_text: 'Hi',
			body_html: '[body HTML archived in R2: html/abc.html]',
			raw_email: '[raw MIME archived in R2: raw/abc.eml]',
			message_id: 'mid:inbox@example.com:abc',
			received_at: '2026-01-01 00:00:00',
		};
		const { db } = createDb(() => ({ row }));
		const { bucket } = createBucket({ 'html/abc.html': { text: '<p>Hello</p>' } });

		const response = await handleApi(createRequest('/api/emails/7'), createEnv(db, { RAW_BUCKET: bucket }));
		const body = (await response.json()) as { email: { html: string } };

		expect(body.email.html).toBe('<p>Hello</p>');
	});
});

describe('password login', () => {
	it('rejects a wrong password without setting a cookie', async () => {
		const { db } = createDb();
		const response = await handleApi(
			createRequest('/api/login', '', { method: 'POST', body: JSON.stringify({ password: 'nope' }) }),
			createEnv(db),
		);

		expect(response.status).toBe(401);
		expect(response.headers.get('set-cookie')).toBeNull();
	});

	it('sets an HttpOnly cookie that authenticates later requests', async () => {
		const { db } = createDb(() => ({ rows: [] }));
		const response = await handleApi(
			createRequest('/api/login', '', { method: 'POST', body: JSON.stringify({ password: 's3cret' }) }),
			createEnv(db),
		);

		expect(response.status).toBe(200);
		const cookie = response.headers.get('set-cookie') ?? '';
		expect(cookie).toContain('mailbox_session=');
		expect(cookie).toContain('HttpOnly');
		expect(cookie).not.toContain('s3cret');

		const session = cookie.split(';')[0] ?? '';
		const list = await handleApi(createRequest('/api/emails', '', { headers: { cookie: session } }), createEnv(db));
		expect(list.status).toBe(200);
	});

	it('clears the cookie on logout', async () => {
		const { db } = createDb();
		const response = await handleApi(createRequest('/api/logout', '', { method: 'POST' }), createEnv(db));

		expect(response.status).toBe(200);
		expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
	});
});
