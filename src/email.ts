import PostalMime from 'postal-mime';
import { isSenderBlocked } from './filter';
import { extractTextFromHtml, buildEmailSummary } from './parser';
import { emailExists, saveEmail } from './db';
import { computeDedupeKey, sha256Hex } from './dedupe';
import { sendDiscordNotification } from './discord';
import { sendTelegramNotification } from './telegram';
import type { EmailRecord } from './types';

/** Refuse to buffer and parse anything larger than this. */
const MAX_PARSE_BYTES = 10 * 1024 * 1024;
/** Fields larger than this are archived to R2 (or replaced by a marker). */
const MAX_INLINE_FIELD_BYTES = 256 * 1024;

export async function handleEmail(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
	let rawBuffer: ArrayBuffer | undefined;

	try {
		// The envelope sender is known before the body is read, so a blocked sender
		// costs no buffering and no parsing.
		const envelopeSender = message.from?.toLowerCase();
		if (envelopeSender && isSenderBlocked(envelopeSender, env)) {
			rejectBlocked(message, envelopeSender);
			return;
		}

		if (message.rawSize > MAX_PARSE_BYTES) {
			console.warn(`Email skipped: ${message.rawSize} bytes exceeds the ${MAX_PARSE_BYTES} byte processing cap.`);
			await forwardToFallback(message, env);
			return;
		}

		rawBuffer = await new Response(message.raw).arrayBuffer();
		const parsedEmail = await new PostalMime().parse(rawBuffer);

		// Also check the `From:` header: it can differ from the envelope sender, and
		// the MTA sets the envelope, so the header cannot bypass the blocklist.
		const headerSender = parsedEmail.from?.address?.toLowerCase();
		if (headerSender && isSenderBlocked(headerSender, env)) {
			rejectBlocked(message, headerSender);
			return;
		}

		const bodyText = parsedEmail.text || extractTextFromHtml(parsedEmail.html ?? '');

		// Email Routing can retry delivery; a stable key turns the retry into a no-op
		// instead of a duplicate row plus a duplicate OTP notification. The key is
		// scoped to the recipient: one mailing delivered to two inboxes is not a
		// duplicate.
		const dedupeKey = await computeDedupeKey(parsedEmail.messageId, rawBuffer, message.to);

		// Checked before archiving so a retry does not re-upload the raw MIME to R2.
		if (await emailExists(env.DB, dedupeKey)) {
			console.info(`Duplicate email ignored: ${dedupeKey}`);
			return;
		}

		const emailData: Omit<EmailRecord, 'id'> = {
			...parsedEmail,
			text: clampText(bodyText),
			html: await storeField(env, parsedEmail.html ?? '', 'html', '.html', 'text/html; charset=utf-8', 'body HTML'),
			raw: await storeRaw(env, rawBuffer),
		};

		const stored = await saveEmail(env.DB, emailData, bodyText, dedupeKey);

		if (stored.status === 'duplicate') {
			console.info(`Duplicate email ignored: ${dedupeKey}`);
			return;
		}

		const storedId = stored.id;
		const summary = buildEmailSummary(emailData, bodyText, storedId);

		const notifications: Promise<void>[] = [];

		if (env.DISCORD_WEBHOOK_URL) {
			notifications.push(sendDiscordNotification(env.DISCORD_WEBHOOK_URL, parsedEmail, summary, bodyText, storedId));
		}

		if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
			notifications.push(
				sendTelegramNotification(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, parsedEmail, summary, bodyText, storedId),
			);
		}

		for (const notification of notifications) {
			ctx.waitUntil(notification.catch((error) => console.error('Notification failed:', error)));
		}
	} catch (error) {
		console.error('Email handler error:', error);

		// Best-effort sender extraction so blocked senders cannot bypass the blocklist
		// by sending malformed messages that fail during parsing.
		const headerSender = rawBuffer ? extractFromHeader(rawBuffer) : undefined;
		const blockedSender = [message.from?.toLowerCase(), headerSender].find((sender) => sender && isSenderBlocked(sender, env));

		if (blockedSender) {
			rejectBlocked(message, blockedSender);
			return;
		}

		await forwardToFallback(message, env);
	}
}

function rejectBlocked(message: ForwardableEmailMessage, sender: string): void {
	console.warn(`Blocked sender: ${sender}`);
	message.setReject('Policy: Sender blocked by user policy.');
}

async function forwardToFallback(message: ForwardableEmailMessage, env: Env): Promise<void> {
	if (!env.FALLBACK_EMAIL) {
		console.error('FALLBACK_EMAIL is not configured.');
		return;
	}

	try {
		await message.forward(env.FALLBACK_EMAIL);
	} catch (forwardError) {
		console.error('Failed to forward to FALLBACK_EMAIL:', forwardError);
	}
}

/**
 * Uploads a blob to R2 when the binding exists.
 *
 * Returns the key on success, `undefined` when there is no binding or the upload
 * failed, so callers can fall back to an explicit marker.
 */
async function archiveToR2(env: Env, bytes: ArrayBuffer | ArrayBufferView, key: string, contentType: string): Promise<string | undefined> {
	if (!env.RAW_BUCKET) return undefined;

	try {
		await env.RAW_BUCKET.put(key, bytes, { httpMetadata: { contentType } });
		console.info(`Archived to R2: ${key}`);
		return key;
	} catch (error) {
		console.error('Failed to archive to R2:', error);
		return undefined;
	}
}

/**
 * Produces the value stored in the `raw_email` column.
 *
 * Inline only when the message is small *and* valid UTF-8; a binary MIME body
 * would otherwise decode to replacement characters and could never be parsed
 * back. Larger or binary messages go to R2, or get an explicit marker.
 */
async function storeRaw(env: Env, rawBuffer: ArrayBuffer): Promise<string> {
	const size = rawBuffer.byteLength;

	if (size <= MAX_INLINE_FIELD_BYTES) {
		try {
			return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBuffer);
		} catch {
			// Binary payload: archive or mark it below instead of storing mojibake.
		}
	}

	const key = await archiveToR2(env, rawBuffer, `raw/${await sha256Hex(rawBuffer)}.eml`, 'message/rfc822');
	if (key) return `[raw MIME archived in R2: ${key}]`;

	const marker = `[raw MIME omitted: ${size} bytes exceeds the ${MAX_INLINE_FIELD_BYTES} byte inline cap]`;
	console.warn(marker);
	return marker;
}

/** Same idea as `storeRaw`, for an oversized field such as `body_html`. */
async function storeField(env: Env, value: string, kind: string, ext: string, contentType: string, label: string): Promise<string> {
	const bytes = new TextEncoder().encode(value);
	if (bytes.byteLength <= MAX_INLINE_FIELD_BYTES) return value;

	const key = await archiveToR2(env, bytes, `${kind}/${await sha256Hex(bytes.buffer as ArrayBuffer)}${ext}`, contentType);
	if (key) return `[${label} archived in R2: ${key}]`;

	return `[${label} omitted: ${bytes.byteLength} bytes exceeds the ${MAX_INLINE_FIELD_BYTES} byte inline cap]`;
}

/**
 * Keeps `body_text` under the inline cap.
 *
 * D1 rejects a row over 1 MB, and these columns are the searchable content, so a
 * huge plain-text body is truncated with an explicit marker instead of losing
 * the whole INSERT.
 */
function clampText(value: string): string {
	const bytes = new TextEncoder().encode(value);
	if (bytes.byteLength <= MAX_INLINE_FIELD_BYTES) return value;

	const note = `\n…[truncated ${bytes.byteLength} bytes]`;
	const head = new TextDecoder('utf-8').decode(bytes.slice(0, MAX_INLINE_FIELD_BYTES - note.length));
	return head + note;
}

/** Reads the `From:` header straight from the raw message. */
function extractFromHeader(rawBuffer: ArrayBuffer): string | undefined {
	try {
		const rawText = new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(rawBuffer);
		const match = rawText.match(/^From:[^\r\n]*<([^>\r\n]+)>/im) ?? rawText.match(/^From:\s*([^\r\n<]+)/im);
		return match?.[1]?.trim().toLowerCase();
	} catch {
		return undefined;
	}
}
