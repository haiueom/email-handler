/** Lowercase hex SHA-256 of the given bytes. */
export async function sha256Hex(data: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', data);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Stable identity for an email, used to ignore Email Routing retries.
 *
 * Prefers the RFC 5322 `Message-ID` so the same message keeps the same key even
 * when the raw bytes differ. Messages without one fall back to a content hash,
 * which still deduplicates a byte-identical retry.
 *
 * Scoped to the recipient: the same mailing delivered to two inboxes carries one
 * `Message-ID`, and dropping the second copy would be a lost email, not a retry.
 */
export async function computeDedupeKey(messageId: string | undefined, rawBuffer: ArrayBuffer, recipient?: string): Promise<string> {
	const scope = recipient?.trim().toLowerCase() || 'unknown';
	const normalized = messageId?.trim().replace(/^<|>$/g, '').toLowerCase();
	if (normalized) return `mid:${scope}:${normalized}`;
	return `sha256:${scope}:${await sha256Hex(rawBuffer)}`;
}
