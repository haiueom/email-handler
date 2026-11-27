/**
 * Exact sender addresses to block (lowercase).
 * Configure via BLOCKED_EMAILS env var (comma-separated).
 */
export function getBlockedEmails(env?: Env): string[] {
	if (!env?.BLOCKED_EMAILS) return [];
	return env.BLOCKED_EMAILS.split(',')
		.map((e) => e.trim().toLowerCase())
		.filter(Boolean);
}

/**
 * Domain glob patterns to block. '*' matches any characters.
 * Configure via BLOCK_PATTERNS env var (comma-separated).
 *
 * Examples:
 *   'spam.com'   — blocks spam.com exactly
 *   '*.spam.com' — blocks all subdomains of spam.com
 */
export function getBlockPatterns(env?: Env): string[] {
	if (!env?.BLOCK_PATTERNS) return [];
	return env.BLOCK_PATTERNS.split(',')
		.map((p) => p.trim())
		.filter(Boolean);
}

interface CompiledBlocklist {
	/** Cache key derived from both env vars, so a rotated secret applies on the next invocation. */
	key: string;
	emails: Set<string>;
	patterns: RegExp[];
}

let cache: CompiledBlocklist | null = null;

/** Compiles both env vars once per distinct configuration. */
function compileBlocklist(env?: Env): CompiledBlocklist {
	const emailsRaw = env?.BLOCKED_EMAILS ?? '';
	const patternsRaw = env?.BLOCK_PATTERNS ?? '';
	const key = `${emailsRaw}\u0000${patternsRaw}`;

	if (cache?.key === key) return cache;

	const emails = new Set(getBlockedEmails(env));
	const patterns = getBlockPatterns(env).map((pattern) => {
		const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
		return new RegExp(`^${escaped.replace(/\*/g, '.*')}$`, 'i');
	});

	cache = { key, emails, patterns };
	return cache;
}

/**
 * Returns true if the lowercase sender address or its domain is blocked.
 */
export function isSenderBlocked(sender: string, env?: Env): boolean {
	const normalizedSender = sender.toLowerCase();
	const { emails, patterns } = compileBlocklist(env);

	if (emails.has(normalizedSender)) return true;

	const at = normalizedSender.lastIndexOf('@');
	if (at <= 0 || at === normalizedSender.length - 1) return false;

	const domain = normalizedSender.slice(at + 1);
	return patterns.some((re) => re.test(domain));
}
