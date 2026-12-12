import { describe, it, expect } from 'vitest';
import { extractTextFromHtml, extractOtpCodes, buildEmailSummary } from '../src/parser';

describe('extractTextFromHtml', () => {
	it('strips tags including attributes containing >', () => {
		const html =
			'<div class="container" style="color:red"><a href="https://example.com?x=1&y=2" title="link > here">click here</a></div>';
		expect(extractTextFromHtml(html)).toBe('click here');
	});

	it('drops script and style blocks', () => {
		const html = '<style>.x{color:red}</style><script>alert(1)</script><p>Hello</p>';
		expect(extractTextFromHtml(html)).toBe('Hello');
	});

	it('drops HTML comments', () => {
		const html = '<!-- comment with attr x="y" --><p>Hello</p>';
		expect(extractTextFromHtml(html)).toBe('Hello');
	});

	it('decodes entities', () => {
		const html = '<p>&lt;tag&gt; &amp; &quot;quoted&quot; &#39;apostrophe&#39; &nbsp;space</p>';
		expect(extractTextFromHtml(html)).toBe('<tag> & "quoted" \'apostrophe\' space');
	});
});

describe('extractOtpCodes', () => {
	it('extracts code with verification keyword', () => {
		expect(extractOtpCodes('Your verification code is 123456.')).toEqual(['123456']);
	});

	it('extracts code with otp keyword', () => {
		expect(extractOtpCodes('OTP: 987654')).toEqual(['987654']);
	});

	it('excludes phone numbers with country code', () => {
		expect(extractOtpCodes('Call +1 234-567-8901 for help.')).toEqual([]);
	});

	it('excludes codes in phone context', () => {
		expect(extractOtpCodes('mobile: 123456')).toEqual([]);
	});

	it('excludes codes embedded in larger numbers', () => {
		expect(extractOtpCodes('Your code is 1234567890')).toEqual([]);
	});

	it('works on html-extracted text', () => {
		const text = extractTextFromHtml('<p>Your verification code is <b>654321</b>.</p>');
		expect(extractOtpCodes(text)).toEqual(['654321']);
	});

	it('ignores short numbers after weak keywords', () => {
		expect(extractOtpCodes('Your order code 2024 has shipped.')).toEqual([]);
		expect(extractOtpCodes('Postal pin 1234 for this address.')).toEqual([]);
	});

	it('accepts 6-digit codes after weak keywords', () => {
		expect(extractOtpCodes('Your order code 482913 has shipped.')).toEqual(['482913']);
	});

	it('extracts alphanumeric codes', () => {
		expect(extractOtpCodes('Your verification code is A1B2C3.')).toEqual(['A1B2C3']);
		expect(extractOtpCodes('code: G-482913')).toEqual(['G-482913']);
	});

	it('decodes numeric and hex entities before scanning', () => {
		const text = extractTextFromHtml('<p>Your code is &#49;&#50;&#51;&#52;&#53;&#54; &amp; it expires soon.</p>');
		expect(text).toContain('123456');
		expect(extractOtpCodes(text)).toEqual(['123456']);
	});

	it('bounds the HTML it scans', () => {
		const html = `${'<p>x</p>'.repeat(100_000)}<p>Your code is 123456</p>`;
		expect(extractTextFromHtml(html)).not.toContain('123456');
	});
});

describe('buildEmailSummary', () => {
	type EmailArg = Parameters<typeof buildEmailSummary>[0];

	it('bounds the body attached to the notification', () => {
		const email = { raw: '', from: { address: 'a@b.c' }, to: [], subject: 's' } as unknown as EmailArg;

		const summary = buildEmailSummary(email, 'x'.repeat(300 * 1024), 1);

		expect(summary).toContain('[truncated');
		expect(summary.length).toBeLessThan(220 * 1024);
	});
});
