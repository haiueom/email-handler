import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sendTelegramNotification } from '../src/telegram';

type ParsedEmail = Parameters<typeof sendTelegramNotification>[2];

const SUMMARY = 'EMAIL SUMMARY\n=============\nStored ID: 7\n\nBODY\n====\nHello there.';

function createEmail(overrides: Partial<Record<'from' | 'to' | 'subject', unknown>> = {}): ParsedEmail {
	return {
		from: { address: 'alice@example.com', name: 'Alice' },
		to: [{ address: 'bob@example.com', name: 'Bob' }],
		subject: 'Your verification code',
		...overrides,
	} as unknown as ParsedEmail;
}

function captionOf(call: unknown[]): string {
	const init = call[1] as RequestInit;
	return (init.body as FormData).get('caption') as string;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('sendTelegramNotification', () => {
	it('uploads the summary as a .txt document with an HTML caption', async () => {
		await sendTelegramNotification('bot-token', '12345', createEmail(), SUMMARY, 'Your verification code is 123456.', 7);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
		expect(url).toBe('https://api.telegram.org/botbot-token/sendDocument');
		expect(init.method).toBe('POST');

		const form = init.body as FormData;
		expect(form.get('chat_id')).toBe('12345');
		expect(form.get('parse_mode')).toBe('HTML');

		const caption = form.get('caption') as string;
		expect(caption).toContain('<b>Your verification code</b>');
		expect(caption).toContain('<code>alice@example.com</code>');
		expect(caption).toContain('<code>123456</code>');
		expect(caption).toContain('#7');

		const document = form.get('document') as File;
		expect(document.name).toBe('email-7.txt');
		expect(await document.text()).toBe(SUMMARY);
	});

	it('omits the OTP line when no code is present', async () => {
		await sendTelegramNotification('bot-token', '12345', createEmail(), SUMMARY, 'Nothing here.', 7);

		expect(captionOf(fetchMock.mock.calls[0]!)).not.toContain('OTP');
	});

	it('escapes HTML in the subject and addresses', async () => {
		const email = createEmail({
			from: { address: 'a&b@example.com', name: 'A' },
			subject: '<script>alert(1)</script>',
		});

		await sendTelegramNotification('bot-token', '12345', email, SUMMARY, '', 1);

		const caption = captionOf(fetchMock.mock.calls[0]!);
		expect(caption).toContain('&lt;script&gt;');
		expect(caption).toContain('a&amp;b@example.com');
		expect(caption).not.toContain('<script>');
	});

	it('keeps the caption within the 1024 character limit', async () => {
		const email = createEmail({ subject: 's'.repeat(500) });

		await sendTelegramNotification('bot-token', '12345', email, SUMMARY, 'code 123456', 7);

		expect(captionOf(fetchMock.mock.calls[0]!).length).toBeLessThanOrEqual(1024);
	});

	it('shrinks fields instead of cutting through markup', async () => {
		const email = createEmail({
			subject: 's'.repeat(500),
			to: [{ address: `${'a'.repeat(900)}@example.com`, name: 'Bob' }],
		});

		await sendTelegramNotification('bot-token', '12345', email, SUMMARY, 'code 123456', 7);

		const caption = captionOf(fetchMock.mock.calls[0]!);
		expect(caption.length).toBeLessThanOrEqual(1024);
		expect(caption.startsWith('<b>')).toBe(true);
		expect(caption).toContain('…');
		// Every opened tag is still closed.
		expect((caption.match(/<b>/g) ?? []).length).toBe((caption.match(/<\/b>/g) ?? []).length);
		expect((caption.match(/<code>/g) ?? []).length).toBe((caption.match(/<\/code>/g) ?? []).length);
	});

	it('stays parseable when the fixed fields alone overflow', async () => {
		const email = createEmail({ to: [{ address: `${'a'.repeat(2000)}@example.com`, name: 'Bob' }] });

		await sendTelegramNotification('bot-token', '12345', email, SUMMARY, '', 7);

		const caption = captionOf(fetchMock.mock.calls[0]!);
		expect(caption.length).toBeLessThanOrEqual(1024);
		expect((caption.match(/<code>/g) ?? []).length).toBe((caption.match(/<\/code>/g) ?? []).length);
		expect(caption).not.toMatch(/&[a-z]*…$/i);
	});

	it('throws with the response body when Telegram rejects the upload', async () => {
		fetchMock.mockResolvedValue(new Response('bad request', { status: 400 }));

		await expect(sendTelegramNotification('bot-token', '12345', createEmail(), SUMMARY, '', 7)).rejects.toThrow(
			'Telegram notification failed: 400',
		);
	});
});
