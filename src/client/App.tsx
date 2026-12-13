import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';

const TOKEN_KEY = 'email-client-token';
const PAGE_SIZE = 50;

type Tab = 'html' | 'text';

interface EmailSummary {
	id: number;
	recipient: string | null;
	sender: string | null;
	subject: string | null;
	snippet: string | null;
	received_at: string | null;
}

interface EmailDetail {
	id: number;
	recipient: string | null;
	sender: string | null;
	subject: string | null;
	body_text: string | null;
	message_id: string | null;
	received_at: string | null;
	html: string | null;
	htmlArchived: boolean;
}

interface ListResponse {
	emails: EmailSummary[];
	nextOffset: number | null;
}

interface DetailResponse {
	email: EmailDetail;
}

class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

async function api<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
	const headers = new Headers(init.headers);
	headers.set('authorization', `Bearer ${token}`);

	const response = await fetch(path, { ...init, headers, cache: 'no-store' });
	if (!response.ok) {
		let message = response.statusText || 'Request failed';
		try {
			const body = (await response.json()) as { error?: string };
			message = body.error ?? message;
		} catch {
			// Keep the status text when the body is not JSON.
		}
		throw new ApiError(response.status, message);
	}

	return (await response.json()) as T;
}

function messageOf(error: unknown): string {
	if (error instanceof ApiError) return error.message;
	if (error instanceof Error && error.name !== 'AbortError') return error.message;
	return 'Something went wrong.';
}

function isAbort(error: unknown): boolean {
	return error instanceof DOMException && error.name === 'AbortError';
}

const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const shortDateFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function parseReceived(value: string | null): Date | null {
	if (!value) return null;
	const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
	const date = new Date(normalized);
	return Number.isNaN(date.getTime()) ? null : date;
}

function formatFull(value: string | null): string {
	const date = parseReceived(value);
	return date ? dateFormatter.format(date) : (value ?? 'Unknown');
}

function formatCompact(value: string | null): string {
	const date = parseReceived(value);
	if (!date) return value ?? '';
	const now = new Date();
	return date.toDateString() === now.toDateString() ? timeFormatter.format(date) : shortDateFormatter.format(date);
}

function snippetOf(value: string | null): string {
	return (value ?? '').replace(/\s+/g, ' ').trim();
}

function subjectOf(subject: string | null): string {
	return subject?.trim() || '(No subject)';
}

/** Remote images stay blocked: only `data:` images and inline styles render. */
function wrapEmailHtml(html: string): string {
	return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src 'none'; form-action 'none'; base-uri 'none'"><meta name="referrer" content="no-referrer"><style>html{color-scheme:light}body{margin:16px;background:#fff;color:#111;font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;overflow-wrap:break-word}img{max-width:100%;height:auto}a{color:#2563eb}pre{white-space:pre-wrap}table{max-width:100%}</style></head><body>${html}</body></html>`;
}

function HtmlBody({ html }: { html: string }) {
	const doc = useMemo(() => wrapEmailHtml(html), [html]);
	return <iframe title="Message HTML" sandbox="" referrerPolicy="no-referrer" srcDoc={doc} />;
}

export default function App() {
	const [token, setToken] = useState(() => sessionStorage.getItem(TOKEN_KEY) ?? '');
	const [notice, setNotice] = useState('');

	const lock = useCallback((message = '') => {
		sessionStorage.removeItem(TOKEN_KEY);
		setToken('');
		setNotice(message);
	}, []);

	const expire = useCallback(() => lock('Session expired. Enter the token again.'), [lock]);
	const unlock = useCallback((next: string) => {
		sessionStorage.setItem(TOKEN_KEY, next);
		setToken(next);
		setNotice('');
	}, []);

	return token ? <Mailbox token={token} onLock={() => lock()} onExpired={expire} /> : <Login onUnlock={unlock} notice={notice} />;
}

function Login({ onUnlock, notice }: { onUnlock: (token: string) => void; notice: string }) {
	const [value, setValue] = useState('');
	const [error, setError] = useState(notice);
	const [busy, setBusy] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		inputRef.current?.focus();
	}, []);

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const candidate = value.trim();
		if (!candidate || busy) return;

		setBusy(true);
		setError('');
		try {
			await api<ListResponse>('/api/emails?limit=1', candidate);
			onUnlock(candidate);
		} catch (caught) {
			setError(caught instanceof ApiError && caught.status === 401 ? 'Wrong token.' : messageOf(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="overlay">
			<form className="login-card" onSubmit={submit}>
				<h1>Mailbox</h1>
				<p className="muted">
					Enter the <code>AUTH_TOKEN</code> configured for this Worker.
				</p>
				<label htmlFor="token">Access token</label>
				<input
					ref={inputRef}
					id="token"
					type="password"
					autoComplete="current-password"
					value={value}
					onChange={(event) => setValue(event.target.value)}
					required
				/>
				<p className="error" role="alert">
					{error}
				</p>
				<button type="submit" className="primary" disabled={busy || value.trim() === ''}>
					{busy ? 'Checking…' : 'Unlock'}
				</button>
			</form>
		</div>
	);
}

function Mailbox({ token, onLock, onExpired }: { token: string; onLock: () => void; onExpired: () => void }) {
	const [searchInput, setSearchInput] = useState('');
	const [query, setQuery] = useState('');
	const [emails, setEmails] = useState<EmailSummary[]>([]);
	const [nextOffset, setNextOffset] = useState<number | null>(null);
	const [listLoading, setListLoading] = useState(true);
	const [moreLoading, setMoreLoading] = useState(false);
	const [listError, setListError] = useState('');
	const [selectedId, setSelectedId] = useState<number | null>(null);
	const [detail, setDetail] = useState<EmailDetail | null>(null);
	const [detailLoading, setDetailLoading] = useState(false);
	const [detailError, setDetailError] = useState('');
	const [tab, setTab] = useState<Tab>('html');
	const [refreshKey, setRefreshKey] = useState(0);
	const [status, setStatus] = useState('');
	const [deleting, setDeleting] = useState(false);
	const statusTimer = useRef<number | undefined>(undefined);

	const flash = useCallback((message: string) => {
		setStatus(message);
		window.clearTimeout(statusTimer.current);
		statusTimer.current = window.setTimeout(() => setStatus(''), 2600);
	}, []);

	useEffect(() => () => window.clearTimeout(statusTimer.current), []);

	useEffect(() => {
		const timer = window.setTimeout(() => {
			const next = searchInput.trim();
			if (next !== query) {
				setQuery(next);
				setSelectedId(null);
			}
		}, 250);
		return () => window.clearTimeout(timer);
	}, [searchInput, query]);

	useEffect(() => {
		const controller = new AbortController();
		const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: '0' });
		if (query) params.set('q', query);

		setListLoading(true);
		setListError('');

		api<ListResponse>(`/api/emails?${params}`, token, { signal: controller.signal })
			.then((data) => {
				setEmails(data.emails);
				setNextOffset(data.nextOffset);
				setSelectedId((current) => (current !== null && !data.emails.some((email) => email.id === current) ? null : current));
			})
			.catch((error: unknown) => {
				if (isAbort(error)) return;
				if (error instanceof ApiError && error.status === 401) {
					onExpired();
					return;
				}
				setListError(messageOf(error));
			})
			.finally(() => {
				if (!controller.signal.aborted) setListLoading(false);
			});

		return () => controller.abort();
	}, [token, query, refreshKey, onExpired]);

	useEffect(() => {
		if (selectedId === null) {
			setDetail(null);
			setDetailError('');
			setDetailLoading(false);
			return;
		}

		const controller = new AbortController();
		setDetail(null);
		setDetailError('');
		setDetailLoading(true);

		api<DetailResponse>(`/api/emails/${selectedId}`, token, { signal: controller.signal })
			.then((data) => {
				setDetail(data.email);
				setTab((current) => (data.email.html ? current : current === 'html' ? 'text' : current));
			})
			.catch((error: unknown) => {
				if (isAbort(error)) return;
				if (error instanceof ApiError && error.status === 401) {
					onExpired();
					return;
				}
				setDetailError(error instanceof ApiError && error.status === 404 ? 'This message no longer exists.' : messageOf(error));
			})
			.finally(() => {
				if (!controller.signal.aborted) setDetailLoading(false);
			});

		return () => controller.abort();
	}, [selectedId, token, refreshKey, onExpired]);

	useEffect(() => {
		document.body.classList.toggle('reading', selectedId !== null);
		return () => document.body.classList.remove('reading');
	}, [selectedId]);

	useEffect(() => {
		document.title = detail ? `${subjectOf(detail.subject)} — Mailbox` : 'Mailbox';
	}, [detail]);

	async function loadMore() {
		if (nextOffset === null || moreLoading) return;

		const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(nextOffset) });
		if (query) params.set('q', query);

		setMoreLoading(true);
		try {
			const data = await api<ListResponse>(`/api/emails?${params}`, token);
			setEmails((current) => [...current, ...data.emails]);
			setNextOffset(data.nextOffset);
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) {
				onExpired();
				return;
			}
			setListError(messageOf(error));
		} finally {
			setMoreLoading(false);
		}
	}

	async function deleteSelected() {
		if (!detail || deleting) return;
		if (!window.confirm(`Delete "${subjectOf(detail.subject)}"? This cannot be undone.`)) return;

		setDeleting(true);
		setDetailError('');
		try {
			await api<{ ok: boolean }>(`/api/emails/${detail.id}`, token, { method: 'DELETE' });
			setEmails((current) => current.filter((email) => email.id !== detail.id));
			setSelectedId(null);
			setDetail(null);
			flash('Message deleted.');
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) {
				onExpired();
				return;
			}
			setDetailError(messageOf(error));
		} finally {
			setDeleting(false);
		}
	}

	const hasHtml = Boolean(detail?.html);

	return (
		<>
			<header className="topbar">
				<div className="brand" aria-hidden="true">
					Mailbox
				</div>
				<div className="search">
					<input
						type="search"
						placeholder="Search sender, subject, body"
						aria-label="Search messages"
						value={searchInput}
						onChange={(event) => setSearchInput(event.target.value)}
						spellCheck={false}
					/>
				</div>
				<button
					type="button"
					className="ghost"
					onClick={() => {
						setRefreshKey((key) => key + 1);
						flash('Refreshing…');
					}}
				>
					Refresh
				</button>
				<button type="button" className="ghost" onClick={onLock}>
					Lock
				</button>
			</header>

			<main className="layout">
				<section className="list-pane" aria-label="Messages">
					<div className="list-status">
						<span>{listLoading ? 'Loading…' : `${emails.length} message${emails.length === 1 ? '' : 's'}`}</span>
						<span className="error" role="alert">
							{listError}
						</span>
					</div>

					{listLoading && emails.length === 0 ? (
						<div className="list-placeholder">Loading messages…</div>
					) : emails.length === 0 ? (
						<div className="list-placeholder">{query ? 'No messages match your search.' : 'No messages yet.'}</div>
					) : (
						<ul className="email-list">
							{emails.map((email) => {
								const selected = email.id === selectedId;
								return (
									<li key={email.id}>
										<button
											type="button"
											className="item"
											aria-current={selected ? 'true' : undefined}
											onClick={() => {
												setSelectedId(email.id);
												setDetailError('');
											}}
										>
											<span className="item-top">
												<span className="item-sender">{email.sender || 'Unknown sender'}</span>
												<span className="item-date">{formatCompact(email.received_at)}</span>
											</span>
											<span className="item-subject">{subjectOf(email.subject)}</span>
											<span className="item-snippet">{snippetOf(email.snippet) || '(No preview)'}</span>
										</button>
									</li>
								);
							})}
						</ul>
					)}

					{nextOffset !== null ? (
						<button type="button" className="load-more" onClick={loadMore} disabled={moreLoading}>
							{moreLoading ? 'Loading…' : 'Load more'}
						</button>
					) : null}
				</section>

				<section className="reader" aria-label="Message">
					{selectedId === null ? (
						<div className="empty">
							<p>No message selected</p>
							<p className="muted">Pick a message from the list to read it.</p>
						</div>
					) : (
						<article>
							<header className="reader-head">
								<button type="button" className="ghost back" onClick={() => setSelectedId(null)}>
									Back
								</button>
								<div className="head-text">
									<h1>{detail ? subjectOf(detail.subject) : detailLoading ? 'Loading…' : '(No subject)'}</h1>
									{detail ? (
										<div className="meta">
											<span>
												<b>From</b> {detail.sender || 'Unknown'}
											</span>
											<span>
												<b>To</b> {detail.recipient || 'Unknown'}
											</span>
											<span>
												<b>Date</b> {formatFull(detail.received_at)}
											</span>
										</div>
									) : null}
								</div>
								<button type="button" className="danger" onClick={deleteSelected} disabled={!detail || deleting}>
									{deleting ? 'Deleting…' : 'Delete'}
								</button>
							</header>

							{detail ? (
								<>
									<div className="reader-bar">
										<div className="tabs" role="tablist" aria-label="Message format">
											<button
												type="button"
												role="tab"
												aria-selected={tab === 'html'}
												disabled={!hasHtml}
												onClick={() => setTab('html')}
											>
												HTML
											</button>
											<button type="button" role="tab" aria-selected={tab === 'text'} onClick={() => setTab('text')}>
												Text
											</button>
										</div>
										<span className="error" role="alert">
											{detailError}
										</span>
									</div>

									<div className="reader-body">
										{tab === 'html' && detail.html ? <HtmlBody html={detail.html} /> : null}
										{tab === 'text' ? <pre>{detail.body_text?.trim() || '(No text body)'}</pre> : null}
									</div>
								</>
							) : (
								<div className="empty">
									<p className={detailError ? 'error' : 'muted'} role={detailError ? 'alert' : undefined}>
										{detailLoading ? 'Loading message…' : detailError || 'Message unavailable.'}
									</p>
								</div>
							)}
						</article>
					)}
				</section>
			</main>

			{status ? (
				<div className="status" role="status" aria-live="polite">
					{status}
				</div>
			) : null}
		</>
	);
}
