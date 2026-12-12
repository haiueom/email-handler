import type { EmailRecord } from './types';

export type SaveEmailResult = { status: 'stored'; id: number } | { status: 'duplicate' };

/**
 * True when the dedupe key is already stored.
 *
 * Checked before the raw MIME is archived to R2, so a retry does not re-upload.
 * The `ON CONFLICT` in `saveEmail` still guards the race between the two.
 */
export async function emailExists(db: D1Database, dedupeKey: string): Promise<boolean> {
	const row = await db.prepare('SELECT 1 FROM emails WHERE message_id = ?').bind(dedupeKey).first();
	return row !== null;
}

/**
 * Inserts a parsed email into D1.
 *
 * `message_id` holds a dedupe key with a UNIQUE index behind it, so an Email
 * Routing retry becomes a no-op instead of a duplicate row plus a duplicate
 * OTP notification.
 */
export async function saveEmail(
	db: D1Database,
	email: Omit<EmailRecord, 'id'>,
	extractedText: string,
	dedupeKey: string,
): Promise<SaveEmailResult> {
	const result = await db
		.prepare(
			`INSERT INTO emails (recipient, sender, subject, body_text, body_html, raw_email, message_id)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(message_id) DO NOTHING`,
		)
		.bind(
			email.to?.[0]?.address ?? 'unknown',
			email.from?.address?.toLowerCase() ?? 'unknown',
			email.subject || '(No Subject)',
			email.text || extractedText || '',
			email.html || '',
			email.raw,
			dedupeKey,
		)
		.run();

	if (!result.success) {
		throw new Error('D1: Failed to save email to database');
	}

	// `changes === 0` means the UNIQUE index on message_id swallowed the insert.
	if (result.meta.changes === 0) return { status: 'duplicate' };

	if (result.meta.last_row_id == null) {
		throw new Error('D1: Failed to save email to database');
	}
	return { status: 'stored', id: result.meta.last_row_id };
}

/**
 * Parses `RETENTION_DAYS`.
 *
 * Returns `null` when retention is not configured, so the default behaviour is
 * to keep every email. A malformed or non-positive value is also treated as
 * "disabled" rather than deleting everything.
 */
export function parseRetentionDays(raw: string | undefined): number | null {
	if (!raw) return null;
	const days = Number(raw);
	if (!Number.isInteger(days) || days <= 0) return null;
	return days;
}

/**
 * Deletes emails received more than `retentionDays` days ago.
 *
 * The cutoff is computed by SQLite (`datetime('now', ...)`) so it uses the
 * database clock and the same `YYYY-MM-DD HH:MM:SS` format as
 * `received_at`, which keeps the comparison a plain string compare.
 */
export async function deleteOldEmails(db: D1Database, retentionDays: number): Promise<number> {
	const result = await db.prepare(`DELETE FROM emails WHERE received_at < datetime('now', ?)`).bind(`-${retentionDays} days`).run();

	if (!result.success) {
		throw new Error('D1: Failed to delete expired emails');
	}

	return result.meta.changes ?? 0;
}

/**
 * R2 keys referenced by rows the retention cleanup is about to delete.
 *
 * Collected *before* the rows are deleted, so the scheduled handler can remove
 * the archived blobs too instead of leaving them behind forever.
 */
export async function listArchivedRawKeys(db: D1Database, retentionDays: number): Promise<string[]> {
	const result = await db
		.prepare(
			`SELECT raw_email, body_html FROM emails
			WHERE received_at < datetime('now', ?)`,
		)
		.bind(`-${retentionDays} days`)
		.all<{ raw_email: string | null; body_html: string | null }>();

	const keys: string[] = [];
	for (const row of result.results ?? []) {
		for (const value of [row.raw_email, row.body_html]) {
			const match = value?.match(/archived in R2: ([^\]]+)\]/);
			if (match?.[1]) keys.push(match[1]);
		}
	}
	return keys;
}
