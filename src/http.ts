export interface RetryOptions {
	/** Total attempts, including the first one. Default 3. */
	attempts?: number;
	/** Base delay for exponential backoff, in ms. Default 500. */
	baseDelayMs?: number;
	/** Upper bound for a single backoff delay, in ms. Default 8000. */
	maxDelayMs?: number;
	/** Per-attempt timeout, in ms. Default 10000. */
	timeoutMs?: number;
}

/** Statuses worth a retry: rate limits, timeouts, and transient server errors. */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoff(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
	return Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
}

/** Reads `Retry-After` (seconds or HTTP date) and returns milliseconds. */
export function parseRetryAfter(value: string | null): number | undefined {
	if (!value?.trim()) return undefined;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const date = Date.parse(value);
	if (Number.isNaN(date)) return undefined;
	return Math.max(0, date - Date.now());
}

/**
 * POST/GET with a per-attempt timeout and bounded retries for 429/5xx.
 * The final response is returned as-is so callers can surface the body.
 */
export async function fetchWithRetry(url: string, init: RequestInit, options: RetryOptions = {}): Promise<Response> {
	const { attempts = 3, baseDelayMs = 500, maxDelayMs = 8000, timeoutMs = 10_000 } = options;

	let lastError: unknown;

	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
			if (!RETRYABLE_STATUS.has(response.status) || attempt === attempts) {
				return response;
			}

			const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
			await response.body?.cancel().catch(() => undefined);
			// Clamped: an absurd Retry-After (Telegram flood control can send hours)
			// would otherwise stall the waitUntil for that long.
			await sleep(Math.min(retryAfter ?? backoff(attempt, baseDelayMs, maxDelayMs), maxDelayMs));
		} catch (error) {
			lastError = error;
			if (attempt === attempts) throw error;
			await sleep(backoff(attempt, baseDelayMs, maxDelayMs));
		}
	}

	throw lastError ?? new Error('fetchWithRetry: no attempts were made');
}
