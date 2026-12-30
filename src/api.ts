import type { EmailRow } from './types';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_QUERY_LENGTH = 200;
const MAX_ARCHIVED_HTML_BYTES = 1024 * 1024;

interface EmailSummary {
	id: number;
	recipient: string | null;
	sender: string | null;
	subject: string | null;
	snippet: string | null;
	received_at: string | null;
}

const SESSION_COOKIE = 'mailbox_session';
const SESSION_MAX_AGE = 60 * 60 * 24 * 30;

/**
 * JSON API for the bundled web inbox.
 *
 * `POST /api/login` swaps the single password (`AUTH_TOKEN`) for an HttpOnly
 * session cookie; `POST /api/logout` clears it. Every other route accepts that
 * cookie or an `Authorization: Bearer` header. Secrets are compared as SHA-256
 * digests so the comparison does not leak value or length through timing.
 */
export async function handleApi(request: Request, env: Env): Promise<Response> {
	if (!env.AUTH_TOKEN) return jsonError(503, 'AUTH_TOKEN is not configured');

	const url = new URL(request.url);
	if (url.pathname === '/api/login') return login(request, env.AUTH_TOKEN);
	if (url.pathname === '/api/logout') return logout(request);
	if (!(await isAuthorized(request, env.AUTH_TOKEN))) return jsonError(401, 'Unauthorized');

	try {
		return await route(request, env);
	} catch (error) {
		console.error('API error:', error);
		return jsonError(500, 'Internal error');
	}
}

async function login(request: Request, expected: string): Promise<Response> {
	if (request.method !== 'POST') return methodNotAllowed('POST');

	let password = '';
	try {
		const body = (await request.json()) as { password?: unknown };
		if (typeof body?.password === 'string') password = body.password;
	} catch {
		return jsonError(400, 'Invalid JSON');
	}

	if (!password || !(await tokensMatch(password, expected))) return jsonError(401, 'Wrong password');

	return Response.json(
		{ ok: true },
		{
			headers: {
				'cache-control': 'no-store',
				'set-cookie': `${SESSION_COOKIE}=${await sessionValue(expected)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE}`,
			},
		},
	);
}

function logout(request: Request): Response {
	if (request.method !== 'POST') return methodNotAllowed('POST');

	return Response.json(
		{ ok: true },
		{
			headers: {
				'cache-control': 'no-store',
				'set-cookie': `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`,
			},
		},
	);
}

async function isAuthorized(request: Request, expected: string): Promise<boolean> {
	const provided = bearerToken(request);
	if (provided) return tokensMatch(provided, expected);

	const session = readCookie(request, SESSION_COOKIE);
	return session !== null && (await tokensMatch(session, await sessionValue(expected)));
}

/** Opaque cookie value derived from the password; rotating AUTH_TOKEN logs every session out. */
async function sessionValue(token: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`mailbox-session:${token}`));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function readCookie(request: Request, name: string): string | null {
	for (const part of (request.headers.get('cookie') ?? '').split(';')) {
		const index = part.indexOf('=');
		if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
	}
	return null;
}

async function route(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url);

	if (url.pathname === '/api/emails') {
		if (request.method !== 'GET') return methodNotAllowed();
		return listEmails(url, env);
	}

	const match = url.pathname.match(/^\/api\/emails\/(\d+)$/);
	if (!match?.[1]) return jsonError(404, 'Not found');

	const id = Number(match[1]);
	if (!Number.isSafeInteger(id) || id <= 0) return jsonError(400, 'Invalid email id');

	if (request.method === 'GET') return getEmail(id, env);
	return methodNotAllowed();
}

async function listEmails(url: URL, env: Env): Promise<Response> {
	const limit = intParam(url.searchParams.get('limit'), DEFAULT_LIMIT, 1, MAX_LIMIT);
	const offset = intParam(url.searchParams.get('offset'), 0, 0, 10_000_000);
	const query = (url.searchParams.get('q') ?? '').trim().slice(0, MAX_QUERY_LENGTH);

	const columns = 'id, recipient, sender, subject, substr(body_text, 1, 280) AS snippet, received_at';
	// Fetch one extra row to tell the client whether another page exists without
	// paying for a COUNT(*) over the whole table.
	const pageSize = limit + 1;

	const statement = query
		? env.DB.prepare(
				`SELECT ${columns} FROM emails
				WHERE subject LIKE ? ESCAPE '\\' OR sender LIKE ? ESCAPE '\\' OR recipient LIKE ? ESCAPE '\\' OR body_text LIKE ? ESCAPE '\\'
				ORDER BY received_at DESC, id DESC LIMIT ? OFFSET ?`,
			).bind(...Array.from({ length: 4 }, () => `%${escapeLike(query)}%`), pageSize, offset)
		: env.DB.prepare(`SELECT ${columns} FROM emails ORDER BY received_at DESC, id DESC LIMIT ? OFFSET ?`).bind(pageSize, offset);

	const result = await statement.all<EmailSummary>();
	const rows = result.results ?? [];
	const emails = rows.slice(0, limit);

	return json({
		emails,
		nextOffset: rows.length > limit ? offset + limit : null,
	});
}

async function getEmail(id: number, env: Env): Promise<Response> {
	const row = await env.DB.prepare(
		`SELECT id, recipient, sender, subject, body_text, body_html, message_id, received_at
		FROM emails WHERE id = ?`,
	)
		.bind(id)
		.first<EmailRow>();

	if (!row) return jsonError(404, 'Not found');

	const archivedHtml = archivedKey(row.body_html);
	const html = archivedHtml ? await readArchivedHtml(archivedHtml, env) : row.body_html || null;

	return json({
		email: {
			id: row.id,
			recipient: row.recipient,
			sender: row.sender,
			subject: row.subject,
			body_text: row.body_text,
			message_id: row.message_id,
			received_at: row.received_at,
			html,
			htmlArchived: archivedHtml !== null,
		},
	});
}

async function readArchivedHtml(key: string, env: Env): Promise<string | null> {
	if (!env.RAW_BUCKET) return null;

	const object = await env.RAW_BUCKET.get(key);
	if (!object) return null;

	// HTML is rendered in a sandboxed iframe, but a multi-megabyte document
	// would still make the JSON response miserable on a phone.
	if (object.size > MAX_ARCHIVED_HTML_BYTES) {
		console.warn(`Archived HTML too large to display: ${key} (${object.size} bytes)`);
		return null;
	}

	return await object.text();
}

/** Extracts the R2 key from the pointer stored in D1 by `storeRaw` / `storeField`. */
function archivedKey(value: string | null): string | null {
	const match = value?.match(/archived in R2: ([^\]]+)\]/);
	return match?.[1] ?? null;
}

function bearerToken(request: Request): string {
	const header = request.headers.get('authorization') ?? '';
	if (!header.toLowerCase().startsWith('bearer ')) return '';
	return header.slice(7).trim();
}

/**
 * Compares two secrets through fixed-size SHA-256 digests.
 *
 * Both hashes are always computed and the whole digest is compared, so neither
 * length nor a matching prefix changes the response time.
 */
export async function tokensMatch(provided: string, expected: string): Promise<boolean> {
	const encoder = new TextEncoder();
	const [providedHash, expectedHash] = await Promise.all([
		crypto.subtle.digest('SHA-256', encoder.encode(provided)),
		crypto.subtle.digest('SHA-256', encoder.encode(expected)),
	]);

	const a = new Uint8Array(providedHash);
	const b = new Uint8Array(expectedHash);
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
	return diff === 0;
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, '\\$&');
}

function intParam(value: string | null, fallback: number, min: number, max: number): number {
	if (value === null || value.trim() === '') return fallback;
	const parsed = Number(value);
	if (!Number.isInteger(parsed)) return fallback;
	return Math.min(Math.max(parsed, min), max);
}

function json(data: unknown): Response {
	return Response.json(data, { headers: { 'cache-control': 'no-store' } });
}

function jsonError(status: number, error: string): Response {
	return Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } });
}

function methodNotAllowed(allow = 'GET'): Response {
	return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { allow } });
}
