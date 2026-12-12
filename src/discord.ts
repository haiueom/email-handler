type ParsedEmail = Awaited<ReturnType<import('postal-mime').default['parse']>>;
import { extractOtpCodes } from './parser';
import { fetchWithRetry } from './http';

/** Discord code fences break if the value contains backticks. */
function codeSafe(value: string): string {
	return value.replace(/`/g, "'");
}

/**
 * Sends an email summary to a Discord webhook as an embed + .txt file attachment.
 */
export async function sendDiscordNotification(
	webhookUrl: string,
	parsedEmail: ParsedEmail,
	summaryText: string,
	bodyText: string,
	storedId: number,
): Promise<void> {
	const fromAddress = parsedEmail.from?.address ?? 'Unknown';
	const fromName = (parsedEmail.from?.name || fromAddress).substring(0, 200);
	const toAddress = parsedEmail.to?.[0]?.address ?? 'Unknown';
	const toName = (parsedEmail.to?.[0]?.name || toAddress).substring(0, 200);

	const fields: Record<string, unknown>[] = [
		{ name: `📤 From: ${fromName}`, value: `\`\`\`${codeSafe(fromAddress)}\`\`\``, inline: false },
		{ name: `📥 To: ${toName}`, value: `\`\`\`${codeSafe(toAddress)}\`\`\``, inline: false },
	];

	// Discord caps a field value at 1024 characters; a body full of numbers must
	// not push the embed over the limit and lose the whole notification.
	const otpCodes = extractOtpCodes(bodyText).slice(0, 10);
	if (otpCodes.length > 0) {
		const otpValue = otpCodes.map((code) => `\`${code}\``).join('  ');
		fields.push({ name: '🔐 OTP Code', value: otpValue.slice(0, 1000), inline: false });
	}

	const embed: Record<string, unknown> = {
		title: (parsedEmail.subject || '(No Subject)').substring(0, 256),
		color: 0x3b82f6,
		fields,
		footer: { text: `ID: #${storedId} • ${new Date().toUTCString()}` },
	};

	const form = new FormData();
	form.append('payload_json', JSON.stringify({ embeds: [embed] }));
	form.append('files[0]', new Blob([summaryText], { type: 'text/plain; charset=utf-8' }), `email-${storedId}.txt`);

	const res = await fetchWithRetry(webhookUrl, { method: 'POST', body: form });
	if (!res.ok) {
		const body = await res.text().catch(() => '(no body)');
		throw new Error(`Discord webhook failed: ${res.status} ${res.statusText} — ${body}`);
	}
}
