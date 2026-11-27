type ParsedEmail = Awaited<ReturnType<import('postal-mime').default['parse']>>;
import { extractOtpCodes } from './parser';
import { fetchWithRetry } from './http';

/** Telegram `sendMessage` rejects anything longer than 4096 characters. */
const MAX_MESSAGE_LENGTH = 4096;

/**
 * Sends an email summary to a Telegram chat via bot API.
 * Requires TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID env vars.
 */
export async function sendTelegramNotification(
	botToken: string,
	chatId: string,
	parsedEmail: ParsedEmail,
	bodyText: string,
	storedId: number,
): Promise<void> {
	const fromAddress = parsedEmail.from?.address ?? 'Unknown';
	const toAddress = parsedEmail.to?.[0]?.address ?? 'Unknown';
	const subject = (parsedEmail.subject || '(No Subject)').substring(0, 500);

	const otpCodes = extractOtpCodes(bodyText);

	// Telegram parse_mode=HTML requires entity-encoded values.
	const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

	const lines = [`<b>${esc(subject)}</b>`, '', `📤 From: <code>${esc(fromAddress)}</code>`, `📥 To: <code>${esc(toAddress)}</code>`];
	if (otpCodes.length > 0) {
		lines.push(`🔐 OTP: <code>${esc(otpCodes.join('  '))}</code>`);
	}
	lines.push(`🆔 ID: #${storedId}`);

	const text = lines.join('\n');
	const finalText = text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : text;

	const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
	const res = await fetchWithRetry(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			chat_id: chatId,
			text: finalText,
			parse_mode: 'HTML',
			link_preview_options: { is_disabled: true },
		}),
	});

	if (!res.ok) {
		const body = await res.text().catch(() => '(no body)');
		throw new Error(`Telegram notification failed: ${res.status} ${res.statusText} — ${body}`);
	}
}
