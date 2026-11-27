import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleEmail } from '../src/email';

const RAW_EMAIL = [
	'From: Alice <alice@example.com>',
	'To: Bob <bob@example.com>',
	'Subject: Hello',
	'Message-ID: <abc@example.com>',
	'MIME-Version: 1.0',
	'Content-Type: text/plain; charset=utf-8',
	'',
	'Your verification code is 123456.',
].join('\r\n');

function createMessage(raw: string | ReadableStream<Uint8Array>, options: { from?: string; rawSize?: number } = {}) {
	const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : undefined;
	const reject = vi.fn();
	const forward = vi.fn(async () => undefined);
	const message = {
		from: options.from ?? 'alice@example.com',
		to: 'inbox@example.com',
		headers: new Headers(),
		raw: bytes ? new Response(bytes).body! : raw,
		rawSize: options.rawSize ?? bytes?.byteLength ?? 0,
		setReject: reject,
		forward,
	} as unknown as ForwardableEmailMessage;

	return { message, reject, forward };
}

function createDb(result: { success?: boolean; lastRowId?: number; changes?: number } = {}) {
	const inserts: unknown[][] = [];
	const db = {
		prepare: () => ({
			bind: (...args: unknown[]) => ({
				run: async () => {
					inserts.push(args);
					return {
						success: result.success ?? true,
						meta: { changes: result.changes ?? 1, last_row_id: result.lastRowId ?? 7 },
					};
				},
			}),
		}),
	} as unknown as D1Database;

	return { db, inserts };
}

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

function failingStream(): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.error(new Error('stream broken'));
		},
	});
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
	vi.stubGlobal('fetch', fetchMock);
	vi.spyOn(console, 'warn').mockImplementation(() => undefined);
	vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('handleEmail', () => {
	it('stores the email and notifies Discord and Telegram', async () => {
		const { db, inserts } = createDb();
		const { ctx, pending } = createCtx();
		const { message, reject, forward } = createMessage(RAW_EMAIL);
		const env = createEnv(db, {
			DISCORD_WEBHOOK_URL: 'https://discord.example/webhook',
			TELEGRAM_BOT_TOKEN: 'bot-token',
			TELEGRAM_CHAT_ID: '12345',
		});

		await handleEmail(message, env, ctx);

		expect(reject).not.toHaveBeenCalled();
		expect(forward).not.toHaveBeenCalled();
		expect(inserts).toHaveLength(1);
		expect(inserts[0]).toEqual([
			'bob@example.com',
			'alice@example.com',
			'Hello',
			expect.stringContaining('verification code is 123456'),
			'',
			expect.stringContaining('Message-ID: <abc@example.com>'),
			'mid:abc@example.com',
		]);

		expect(pending).toHaveLength(2);
		await Promise.all(pending);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		const discordInit = fetchMock.mock.calls[0]![1] as RequestInit;
		const payload = (discordInit.body as FormData).get('payload_json') as string;
		expect(payload).toContain('123456');
	});

	it('rejects a blocked envelope sender without saving or forwarding', async () => {
		const { db, inserts } = createDb();
		const { ctx } = createCtx();
		const { message, reject, forward } = createMessage(RAW_EMAIL, { from: 'spam@example.com' });
		const env = createEnv(db, { BLOCKED_EMAILS: 'spam@example.com' });

		await handleEmail(message, env, ctx);

		expect(reject).toHaveBeenCalledTimes(1);
		expect(reject.mock.calls[0]![0]).toContain('blocked');
		expect(inserts).toHaveLength(0);
		expect(forward).not.toHaveBeenCalled();
	});

	it('rejects when only the forged From header matches the blocklist', async () => {
		const { db, inserts } = createDb();
		const { ctx } = createCtx();
		const { message, reject, forward } = createMessage(RAW_EMAIL, { from: 'innocent@example.com' });
		const env = createEnv(db, { BLOCK_PATTERNS: 'example.com' });

		await handleEmail(message, env, ctx);

		expect(reject).toHaveBeenCalledTimes(1);
		expect(inserts).toHaveLength(0);
		expect(forward).not.toHaveBeenCalled();
	});

	it('fails closed for blocked senders when the raw stream cannot be read', async () => {
		const { db, inserts } = createDb();
		const { ctx } = createCtx();
		const { message, reject, forward } = createMessage(failingStream(), { from: 'spam@example.com', rawSize: 1024 });
		const env = createEnv(db, { BLOCKED_EMAILS: 'spam@example.com' });

		await handleEmail(message, env, ctx);

		expect(reject).toHaveBeenCalledTimes(1);
		expect(inserts).toHaveLength(0);
		expect(forward).not.toHaveBeenCalled();
	});

	it('forwards unreadable messages from allowed senders to the fallback', async () => {
		const { db, inserts } = createDb();
		const { ctx } = createCtx();
		const { message, reject, forward } = createMessage(failingStream(), { rawSize: 1024 });
		const env = createEnv(db);

		await handleEmail(message, env, ctx);

		expect(reject).not.toHaveBeenCalled();
		expect(inserts).toHaveLength(0);
		expect(forward).toHaveBeenCalledWith('fallback@example.com');
	});

	it('forwards oversized messages without parsing them', async () => {
		const { db, inserts } = createDb();
		const { ctx } = createCtx();
		const { message, reject, forward } = createMessage(RAW_EMAIL, { rawSize: 20 * 1024 * 1024 });
		const env = createEnv(db);

		await handleEmail(message, env, ctx);

		expect(reject).not.toHaveBeenCalled();
		expect(inserts).toHaveLength(0);
		expect(forward).toHaveBeenCalledWith('fallback@example.com');
	});

	it('replaces oversized raw MIME with a marker instead of a truncated copy', async () => {
		const { db, inserts } = createDb();
		const { ctx } = createCtx();
		const raw = `${RAW_EMAIL}\r\n${'A'.repeat(2 * 1024 * 1024)}`;
		const { message } = createMessage(raw);
		const env = createEnv(db);

		await handleEmail(message, env, ctx);

		expect(inserts).toHaveLength(1);
		const storedRaw = inserts[0]![5] as string;
		expect(storedRaw).toMatch(/^\[raw MIME omitted: \d+ bytes/);
		expect(storedRaw).not.toContain('A'.repeat(1000));
	});

	it('archives oversized raw MIME to R2 and stores a pointer', async () => {
		const { db, inserts } = createDb();
		const { ctx } = createCtx();
		const raw = `${RAW_EMAIL}\r\n${'A'.repeat(2 * 1024 * 1024)}`;
		const { message } = createMessage(raw);
		const put = vi.fn(async () => undefined);
		const env = createEnv(db, { RAW_BUCKET: { put } });

		await handleEmail(message, env, ctx);

		expect(put).toHaveBeenCalledTimes(1);
		const [key, body, options] = put.mock.calls[0]! as unknown as [string, ArrayBuffer, { httpMetadata: { contentType: string } }];
		expect(key).toMatch(/^raw\/[0-9a-f]{64}\.eml$/);
		expect(body).toBeInstanceOf(ArrayBuffer);
		expect(options.httpMetadata.contentType).toBe('message/rfc822');

		expect(inserts).toHaveLength(1);
		expect(inserts[0]![5]).toBe(`[raw MIME archived in R2: ${key}]`);
	});

	it('falls back to a marker when the R2 upload fails', async () => {
		const { db, inserts } = createDb();
		const { ctx } = createCtx();
		const raw = `${RAW_EMAIL}\r\n${'A'.repeat(2 * 1024 * 1024)}`;
		const { message } = createMessage(raw);
		const put = vi.fn(async () => {
			throw new Error('R2 down');
		});
		const env = createEnv(db, { RAW_BUCKET: { put } });

		await handleEmail(message, env, ctx);

		expect(put).toHaveBeenCalledTimes(1);
		expect(inserts).toHaveLength(1);
		expect(inserts[0]![5]).toMatch(/^\[raw MIME omitted: \d+ bytes/);
		expect(console.error).toHaveBeenCalledWith('Failed to archive raw MIME to R2:', expect.any(Error));
	});

	it('forwards to the fallback when D1 rejects the insert', async () => {
		const { db } = createDb({ success: false });
		const { ctx } = createCtx();
		const { message, forward } = createMessage(RAW_EMAIL);
		const env = createEnv(db);

		await handleEmail(message, env, ctx);

		expect(forward).toHaveBeenCalledWith('fallback@example.com');
	});

	it('ignores a duplicate delivery without notifying', async () => {
		const { db, inserts } = createDb({ changes: 0 });
		const { ctx, pending } = createCtx();
		const { message, reject, forward } = createMessage(RAW_EMAIL);
		const env = createEnv(db, { DISCORD_WEBHOOK_URL: 'https://discord.example/webhook' });

		await handleEmail(message, env, ctx);

		expect(reject).not.toHaveBeenCalled();
		expect(forward).not.toHaveBeenCalled();
		expect(inserts).toHaveLength(1);
		expect(pending).toHaveLength(0);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('falls back to a content hash when the message has no Message-ID', async () => {
		const { db, inserts } = createDb();
		const { ctx } = createCtx();
		const raw = RAW_EMAIL.replace('Message-ID: <abc@example.com>\r\n', '');
		const { message } = createMessage(raw);
		const env = createEnv(db);

		await handleEmail(message, env, ctx);

		expect(inserts).toHaveLength(1);
		expect(inserts[0]![6]).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	it('saves without notifying when no channel is configured', async () => {
		const { db, inserts } = createDb();
		const { ctx, pending } = createCtx();
		const { message } = createMessage(RAW_EMAIL);
		const env = createEnv(db);

		await handleEmail(message, env, ctx);

		expect(inserts).toHaveLength(1);
		expect(pending).toHaveLength(0);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('logs a notification failure without failing the handler', async () => {
		const { db } = createDb();
		const { ctx, pending } = createCtx();
		const { message, forward } = createMessage(RAW_EMAIL);
		const env = createEnv(db, { DISCORD_WEBHOOK_URL: 'https://discord.example/webhook' });
		fetchMock.mockResolvedValue(new Response('nope', { status: 400 }));

		await handleEmail(message, env, ctx);
		await Promise.all(pending);

		expect(forward).not.toHaveBeenCalled();
		expect(console.error).toHaveBeenCalledWith('Notification failed:', expect.any(Error));
	});
});
