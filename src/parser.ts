import type { Address } from 'postal-mime';
import type { EmailRecord } from './types';

/** Named HTML entities worth decoding in email bodies. */
const NAMED_ENTITIES: Record<string, string> = {
	nbsp: ' ',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	amp: '&',
};

function fromCodePoint(value: number, fallback: string): string {
	if (!Number.isFinite(value) || value < 0 || value > 0x10ffff) return fallback;
	try {
		return String.fromCodePoint(value);
	} catch {
		return fallback;
	}
}

/**
 * Decodes named (`&amp;`), decimal (`&#39;`) and hex (`&#x27;`) HTML entities.
 * Single pass, so `&amp;lt;` becomes `&lt;` rather than `<`.
 */
function decodeEntities(text: string): string {
	return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z][a-z0-9]*));/gi, (match, hex, dec, name) => {
		if (hex) return fromCodePoint(Number.parseInt(hex, 16), match);
		if (dec) return fromCodePoint(Number.parseInt(dec, 10), match);
		return NAMED_ENTITIES[String(name).toLowerCase()] ?? match;
	});
}

/** Attacker-controlled HTML is bounded: the tag regex below can degrade on big inputs. */
const MAX_HTML_CHARS = 512 * 1024;

/**
 * Strips HTML tags and decodes common entities, returns plain text.
 */
export function extractTextFromHtml(html: string): string {
	const bounded = html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html;

	const withoutMarkup = bounded
		// Drop script/style blocks entirely so their contents don't leak into output
		.replace(/<script\b[^>]*>[\s\S]*?<\/script[^>]*>/gi, ' ')
		.replace(/<style\b[^>]*>[\s\S]*?<\/style[^>]*>/gi, ' ')
		// Drop HTML comments
		.replace(/<!--[\s\S]*?-->/g, ' ')
		// Remove tags, including quoted attributes that may contain '>' characters
		.replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ');

	return decodeEntities(withoutMarkup).replace(/\s\s+/g, ' ').trim();
}

/**
 * Keywords that make a nearby short code very likely to be an OTP.
 * A 4-digit code is accepted next to these.
 */
const STRONG_KEYWORDS = [
	'verification',
	'verify',
	'otp',
	'passcode',
	'one[- ]?time',
	'2fa',
	'two[- ]?factor',
	'authentication code',
	'security code',
	'access code',
	'login code',
].join('|');

/**
 * Keywords that are common in ordinary prose ("order code", "zip code").
 * A code next to these must have at least 6 digits, so years, order numbers and
 * postal codes are not reported as OTPs.
 */
const WEAK_KEYWORDS = 'code|pin';

const KEYWORD_SUFFIX = '[\\s:\\-]*(?:is|are|was)?[\\s:\\-]*';

/**
 * A candidate token: 4-8 alphanumerics, optionally with a short alpha prefix
 * (`G-482913`), and it must contain at least one digit.
 */
const TOKEN = '(?=[A-Za-z0-9-]{4,8}\\b)(?=[A-Za-z0-9-]*\\d)(?:[A-Za-z]{1,3}-)?[A-Za-z0-9]{4,8}';

interface OtpPattern {
	regex: RegExp;
	/** Minimum number of digits required for this keyword tier. */
	minDigits: number;
}

function buildOtpPatterns(): OtpPattern[] {
	return [
		{ regex: new RegExp(`(?:${STRONG_KEYWORDS})\\s*(?:code|pin)?${KEYWORD_SUFFIX}(${TOKEN})`, 'gi'), minDigits: 4 },
		{ regex: new RegExp(`(?:${WEAK_KEYWORDS})${KEYWORD_SUFFIX}(${TOKEN})`, 'gi'), minDigits: 6 },
		{ regex: new RegExp(`(${TOKEN})[\\s:\\-]*(?:is your|is the|${STRONG_KEYWORDS})`, 'gi'), minDigits: 4 },
		{ regex: new RegExp(`(${TOKEN})[\\s:\\-]*(?:is your|is the|${WEAK_KEYWORDS})`, 'gi'), minDigits: 6 },
		{ regex: new RegExp(`(?:enter|use|input|type)\\s+(?:code|pin|otp)[\\s:]*(${TOKEN})`, 'gi'), minDigits: 4 },
	];
}

function countDigits(token: string): number {
	return token.replace(/\D/g, '').length;
}

/** True when the text right before the code looks like a phone number context. */
function isPhoneContext(before: string): boolean {
	if (/(?:phone|mobile|cell|call|fax|whatsapp)/i.test(before)) return true;
	return /\+\s*\d[\d\s-]*$/.test(before);
}

/**
 * Extracts OTP codes from email text.
 *
 * Accepts 4-8 character codes (digits, or letters mixed with digits) that sit
 * next to OTP keywords. Short codes are only accepted beside strong keywords
 * (`verification`, `otp`, `passcode`, ...) so years and order numbers are not
 * mistaken for codes.
 */
export function extractOtpCodes(text: string): string[] {
	if (!text) return [];

	const codes = new Set<string>();

	for (const { regex, minDigits } of buildOtpPatterns()) {
		let match: RegExpExecArray | null;
		while ((match = regex.exec(text)) !== null) {
			const code = match[1];
			if (!code) continue;

			// Alphanumeric codes ("A1B2C3") are unlikely to be years or order
			// numbers, so they only need a couple of digits. Pure digit codes must
			// meet the minimum for their keyword tier.
			const digits = countDigits(code);
			if (/[A-Za-z]/.test(code) ? digits < 2 : digits < minDigits) continue;

			// Position of the code inside the match: the keyword may come before
			// or after it, so the offset is not fixed.
			const offset = match[0].lastIndexOf(code);
			const codeStart = match.index + (offset >= 0 ? offset : 0);
			const codeEnd = codeStart + code.length;

			if (isPhoneContext(text.slice(Math.max(0, codeStart - 12), codeStart))) continue;
			// Skip codes that are part of a longer number.
			if (/^\d/.test(text.slice(codeEnd, codeEnd + 4))) continue;

			codes.add(code);
		}
	}

	return [...codes];
}

export function formatAddress(address?: Address): string {
	if (!address) return 'Unknown';
	if (address.group) {
		return `${address.name}: ${address.group.map(formatAddress).join(', ')}`;
	}
	return address.name ? `${address.name} <${address.address}>` : (address.address ?? 'Unknown');
}

export function formatAddressList(addresses?: Address[]): string {
	if (!addresses?.length) return '-';
	return addresses.map(formatAddress).join(', ');
}

/** Discord rejects attachments over 8 MB; plain text stays well below that. */
const MAX_SUMMARY_BODY_CHARS = 200 * 1024;

/** Bounds the `.txt` attachment so a huge body cannot make the upload fail. */
function truncateSummary(body: string): string {
	if (body.length <= MAX_SUMMARY_BODY_CHARS) return body;
	return `${body.slice(0, MAX_SUMMARY_BODY_CHARS)}\n…[truncated ${body.length - MAX_SUMMARY_BODY_CHARS} characters]`;
}

/**
 * Builds the plain-text summary file attached to the Discord message.
 */
export function buildEmailSummary(email: Omit<EmailRecord, 'id'>, extractedText: string, storedId: number): string {
	const body = truncateSummary(extractedText || email.text || '(No body text)');

	const attachments =
		(email.attachments?.length ?? 0) > 0
			? (email.attachments ?? [])
					.map((a, i) => `${i + 1}. ${a.filename ?? '(no filename)'} (${a.mimeType}, ${a.disposition ?? 'unknown'})`)
					.join('\n')
			: '-';

	const section = (title: string, bar: string, content: string) => `${title}\n${bar}\n${content}`;

	return [
		section(
			'EMAIL SUMMARY',
			'=============',
			[
				`Stored ID: ${storedId}`,
				`Subject:   ${email.subject || '(No Subject)'}`,
				`From:      ${formatAddress(email.from)}`,
				`To:        ${formatAddressList(email.to)}`,
				`Date:      ${email.date ?? '-'}`,
			].join('\n'),
		),
		section('ATTACHMENTS', '===========', attachments),
		section('BODY', '====', body),
	].join('\n\n');
}
