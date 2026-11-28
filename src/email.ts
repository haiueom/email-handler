import PostalMime from 'postal-mime';
import { isSenderBlocked } from './filter';
import { extractTextFromHtml, buildEmailSummary } from './parser';
import { saveEmail } from './db';
import { computeDedupeKey, sha256Hex } from './dedupe';
import { sendDiscordNotification } from './discord';
import { sendTelegramNotification } from './telegram';
import type { EmailRecord } from './types';

/** Refuse to buffer and parse anything larger than this. */
const MAX_PARSE_BYTES = 10 * 1024 * 1024;
/** Raw MIME above this size is not persisted; an explicit marker is stored instead. */
const MAX_STORED_RAW_BYTES = 1024 * 1024;

export async function handleEmail(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
	let rawBuffer: ArrayBuffer | undefined;

	try {
		if (message.rawSize > MAX_PARSE_BYTES) {
			console.warn(`Email skipped: ${message.rawSize} bytes exceeds the ${MAX_PARSE_BYTES} byte processing cap.`);
			await forwardToFallback(message, env);
			return;
		}

		rawBuffer = await new Response(message.raw).arrayBuffer();
		const parsedEmail = await new PostalMime().parse(rawBuffer);

		// Check the envelope sender first: the MTA sets it, so a forged `From:` header
		// cannot bypass the blocklist.
		const headerSender = parsedEmail.from?.address?.toLowerCase();
		const blockedSender = [message.from?.toLowerCase(), headerSender].find((sender) => sender && isSenderBlocked(sender, env));

		if (blockedSender) {
			rejectBlocked(message, blockedSender);
			return;
		}

		const bodyText = parsedEmail.text || extractTextFromHtml(parsedEmail.html ?? '');

		// Email Routing can retry delivery; a stable key turns the retry into a no-op
		// instead of a duplicate row plus a duplicate OTP notification.
		const dedupeKey = await computeDedupeKey(parsedEmail.messageId, rawBuffer);
		const emailData: Omit<EmailRecord, 'id'> = {
			...parsedEmail,
			raw: await storeRaw(env, rawBuffer, message.rawSize),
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
 * Produces the value stored in the `raw_email` column.
 *
 * Small messages are decoded inline. Larger ones are archived to R2 when the
 * optional `RAW_BUCKET` binding exists, and D1 keeps only a pointer. Without the
 * binding (or if the upload fails) an explicit marker is stored, so a row is
 * never a silently truncated, unparseable copy of the message.
 */
async function storeRaw(env: Env, rawBuffer: ArrayBuffer, rawSize: number): Promise<string> {
	if (rawBuffer.byteLength <= MAX_STORED_RAW_BYTES) {
		return new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(rawBuffer);
	}

	if (env.RAW_BUCKET) {
		try {
			const key = `raw/${await sha256Hex(rawBuffer)}.eml`;
			await env.RAW_BUCKET.put(key, rawBuffer, {
				httpMetadata: { contentType: 'message/rfc822' },
				customMetadata: { size: String(rawSize) },
			});
			console.info(`Raw MIME archived to R2: ${key} (${rawSize} bytes).`);
			return `[raw MIME archived in R2: ${key}]`;
		} catch (error) {
			console.error('Failed to archive raw MIME to R2:', error);
		}
	}

	console.warn(`Raw MIME omitted from storage: ${rawSize} bytes exceeds the ${MAX_STORED_RAW_BYTES} byte cap.`);
	return `[raw MIME omitted: ${rawSize} bytes exceeds the ${MAX_STORED_RAW_BYTES} byte storage cap]`;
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
