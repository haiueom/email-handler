import { describe, it, expect } from 'vitest';
import { isSenderBlocked } from '../src/filter';

describe('isSenderBlocked', () => {
	it('blocks exact address', () => {
		const env = { BLOCKED_EMAILS: 'spam@example.com' } as Env;
		expect(isSenderBlocked('spam@example.com', env)).toBe(true);
		expect(isSenderBlocked('other@example.com', env)).toBe(false);
	});

	it('is case-insensitive', () => {
		const env = { BLOCKED_EMAILS: 'Spam@Example.com' } as Env;
		expect(isSenderBlocked('spam@example.com', env)).toBe(true);
	});

	it('blocks exact domain pattern', () => {
		const env = { BLOCK_PATTERNS: 'spam.com' } as Env;
		expect(isSenderBlocked('user@spam.com', env)).toBe(true);
		expect(isSenderBlocked('user@notspam.com', env)).toBe(false);
	});

	it('blocks wildcard subdomain pattern', () => {
		const env = { BLOCK_PATTERNS: '*.spam.com' } as Env;
		expect(isSenderBlocked('user@mail.spam.com', env)).toBe(true);
		expect(isSenderBlocked('user@spam.com', env)).toBe(false);
	});

	it('handles missing env', () => {
		expect(isSenderBlocked('user@example.com')).toBe(false);
	});

	it('handles invalid sender (no @)', () => {
		const env = { BLOCK_PATTERNS: 'spam.com' } as Env;
		expect(isSenderBlocked('not-an-email', env)).toBe(false);
	});

	it('applies a rotated blocklist without restarting the isolate', () => {
		const before = { BLOCKED_EMAILS: 'old@example.com' } as Env;
		expect(isSenderBlocked('old@example.com', before)).toBe(true);
		expect(isSenderBlocked('new@example.com', before)).toBe(false);

		// Same isolate, new secret value: the cache must key off the config,
		// not just the regex list.
		const after = { BLOCKED_EMAILS: 'new@example.com' } as Env;
		expect(isSenderBlocked('new@example.com', after)).toBe(true);
		expect(isSenderBlocked('old@example.com', after)).toBe(false);
	});

	it('applies rotated domain patterns without restarting the isolate', () => {
		expect(isSenderBlocked('user@first.example', { BLOCK_PATTERNS: 'first.example' } as Env)).toBe(true);

		const rotated = { BLOCK_PATTERNS: 'second.example' } as Env;
		expect(isSenderBlocked('user@second.example', rotated)).toBe(true);
		expect(isSenderBlocked('user@first.example', rotated)).toBe(false);
	});

	it('does not let a wildcard escape the domain boundary', () => {
		const env = { BLOCK_PATTERNS: '*.spam.com' } as Env;
		expect(isSenderBlocked('user@evilspam.com', env)).toBe(false);
		expect(isSenderBlocked('user@spam.com.evil.com', env)).toBe(false);
	});
});
