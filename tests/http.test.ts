import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchWithRetry, parseRetryAfter } from '../src/http';

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('parseRetryAfter', () => {
	it('reads seconds', () => {
		expect(parseRetryAfter('2')).toBe(2000);
	});

	it('reads an HTTP date', () => {
		const date = new Date(Date.now() + 5000).toUTCString();
		const value = parseRetryAfter(date);
		expect(value).toBeGreaterThan(3000);
		expect(value).toBeLessThanOrEqual(5000);
	});

	it('ignores invalid values', () => {
		expect(parseRetryAfter(null)).toBeUndefined();
		expect(parseRetryAfter('')).toBeUndefined();
		expect(parseRetryAfter('   ')).toBeUndefined();
		expect(parseRetryAfter('soon')).toBeUndefined();
	});
});

describe('fetchWithRetry', () => {
	it('retries a 429 and honours Retry-After', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '0' } }))
			.mockResolvedValueOnce(new Response('ok', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		const response = await fetchWithRetry('https://example.com', { method: 'POST' }, { attempts: 2 });

		expect(response.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('does not retry a client error', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('bad', { status: 400 }));
		vi.stubGlobal('fetch', fetchMock);

		const response = await fetchWithRetry('https://example.com', { method: 'POST' });

		expect(response.status).toBe(400);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('returns the last response when attempts run out', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 503, headers: { 'retry-after': '0' } }));
		vi.stubGlobal('fetch', fetchMock);

		const response = await fetchWithRetry('https://example.com', { method: 'POST' }, { attempts: 2 });

		expect(response.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('passes an abort signal so a hung request cannot stall the worker', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		await fetchWithRetry('https://example.com', { method: 'GET' });

		const init = fetchMock.mock.calls[0]![1] as RequestInit;
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});
});
