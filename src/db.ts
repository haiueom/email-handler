import type { EmailRecord } from './types';

export type SaveEmailResult = { status: 'stored'; id: number } | { status: 'duplicate' };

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
