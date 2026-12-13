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

interface ArchivedRow {
	raw_email: string | null;
	body_html: string | null;
}

/**
 * JSON API for the bundled web inbox.
 *
 * Every route is authenticated with a bearer token (`AUTH_TOKEN`). The token is
 * compared as a SHA-256 digest so the comparison does not leak its value or
 * length through timing.
 */
export async function handleApi(request: Request, env: Env): Promise<Response> {
	if (!env.AUTH_TOKEN) return jsonError(503, 'AUTH_TOKEN is not configured');

	const provided = bearerToken(request);
	if (!provided || !(await tokensMatch(provided, env.AUTH_TOKEN))) return jsonError(401, 'Unauthorized');

	try {
		return await route(request, env);
	} catch (error) {
		console.error('API error:', error);
		return jsonError(500, 'Internal error');
	}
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
	if (request.method === 'DELETE') return deleteEmail(id, env);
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

async function deleteEmail(id: number, env: Env): Promise<Response> {
	const row = await env.DB.prepare('SELECT raw_email, body_html FROM emails WHERE id = ?').bind(id).first<ArchivedRow>();
	if (!row) return jsonError(404, 'Not found');

	const result = await env.DB.prepare('DELETE FROM emails WHERE id = ?').bind(id).run();
	if (!result.success) throw new Error('D1: Failed to delete email');

	// Delete the row first. A failed blob delete leaves an orphan, while the
	// opposite order could leave a row pointing at a missing blob.
	const keys = [archivedKey(row.raw_email), archivedKey(row.body_html)].filter((key): key is string => key !== null);
	if (keys.length > 0 && env.RAW_BUCKET) {
		try {
			await env.RAW_BUCKET.delete(keys);
		} catch (error) {
			console.error('R2: Failed to delete archived email fields:', error);
		}
	}

	return json({ ok: true });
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

function methodNotAllowed(): Response {
	return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { allow: 'GET, DELETE' } });
}
