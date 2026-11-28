type ParsedEmail = Awaited<ReturnType<import('postal-mime').default['parse']>>;
import { extractOtpCodes } from './parser';
import { fetchWithRetry } from './http';

/**
 * `sendDocument` accepts a caption of at most 1024 characters, unlike
 * `sendMessage`, which allows 4096 for `text`.
 */
const MAX_CAPTION_LENGTH = 1024;

/** Keeps the caption bounded when the body contains many codes. */
const MAX_OTP_CODES = 10;

/** Escapes the characters that `parse_mode=HTML` treats as markup. */
function esc(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Shortens `value` to at most `target` characters, keeping an ellipsis. */
function shrinkTo(value: string, target: number): string {
	if (target >= value.length) return value;
	return target <= 1 ? '' : `${value.slice(0, target - 1)}…`;
}

/**
 * Builds the caption, shrinking the text fields until it fits.
 *
 * Truncating the assembled HTML is unsafe: a cut can land inside an entity or
 * an unclosed tag and Telegram then rejects the whole request with
 * `400 can't parse entities`. Every field here is escaped exactly once, so the
 * markup stays balanced no matter how much the values are shortened.
 */
function buildCaption(subject: string, from: string, to: string, otpCodes: string[], storedId: number): string {
	const codes = otpCodes.slice(0, MAX_OTP_CODES);

	const render = (subjectText: string, fromText: string, toText: string) => {
		const lines = [`<b>${esc(subjectText)}</b>`, '', `📤 From: <code>${esc(fromText)}</code>`, `📥 To: <code>${esc(toText)}</code>`];
		if (codes.length > 0) lines.push(`🔐 OTP: <code>${esc(codes.join('  '))}</code>`);
		lines.push(`🆔 ID: #${storedId}`);
		return lines.join('\n');
	};

	let subjectText = subject;
	let fromText = from;
	let toText = to;
	let caption = render(subjectText, fromText, toText);

	// The subject is the least important field, so it gives way first.
	if (caption.length > MAX_CAPTION_LENGTH) {
		subjectText = shrinkTo(subjectText, subjectText.length - (caption.length - MAX_CAPTION_LENGTH));
		caption = render(subjectText, fromText, toText);
	}

	// Then drop the subject entirely and share the remaining budget between the
	// addresses, always shrinking whichever is longer.
	while (caption.length > MAX_CAPTION_LENGTH && (fromText.length > 0 || toText.length > 0)) {
		const overflow = caption.length - MAX_CAPTION_LENGTH;
		if (toText.length >= fromText.length) {
			toText = shrinkTo(toText, toText.length - overflow);
		} else {
			fromText = shrinkTo(fromText, fromText.length - overflow);
		}
		caption = render(subjectText, fromText, toText);
	}

	return caption;
}

/**
 * Sends an email summary to a Telegram chat as a `.txt` document.
 *
 * The metadata goes in the caption so the message and the file are a single API
 * call. Requires TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID env vars.
 */
export async function sendTelegramNotification(
	botToken: string,
	chatId: string,
	parsedEmail: ParsedEmail,
	summaryText: string,
	bodyText: string,
	storedId: number,
): Promise<void> {
	const fromAddress = parsedEmail.from?.address ?? 'Unknown';
	const toAddress = parsedEmail.to?.[0]?.address ?? 'Unknown';
	const subject = (parsedEmail.subject || '(No Subject)').substring(0, 500);

	const caption = buildCaption(subject, fromAddress, toAddress, extractOtpCodes(bodyText), storedId);

	const form = new FormData();
	form.append('chat_id', chatId);
	form.append('caption', caption);
	form.append('parse_mode', 'HTML');
	form.append('document', new Blob([summaryText], { type: 'text/plain; charset=utf-8' }), `email-${storedId}.txt`);

	const url = `https://api.telegram.org/bot${botToken}/sendDocument`;
	const res = await fetchWithRetry(url, { method: 'POST', body: form });

	if (!res.ok) {
		const body = await res.text().catch(() => '(no body)');
		throw new Error(`Telegram notification failed: ${res.status} ${res.statusText} — ${body}`);
	}
}
