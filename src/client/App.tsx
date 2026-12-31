import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowLeft, Inbox, Lock, Mail, RefreshCw, Search } from 'lucide-react';
import { toast } from 'sonner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Toaster } from '@/components/ui/sonner';
import { cn } from '@/lib/utils';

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

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
	const response = await fetch(path, { ...init, cache: 'no-store' });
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
	return <iframe title="Message HTML" sandbox="" referrerPolicy="no-referrer" srcDoc={doc} className="size-full border-0 bg-white" />;
}

export default function App() {
	const [view, setView] = useState<'checking' | 'locked' | 'open'>('checking');
	const [notice, setNotice] = useState('');

	useEffect(() => {
		let live = true;
		api<ListResponse>('/api/emails?limit=1')
			.then(() => {
				if (live) setView('open');
			})
			.catch((error: unknown) => {
				if (!live) return;
				setView('locked');
				if (!(error instanceof ApiError) || error.status !== 401) setNotice(messageOf(error));
			});
		return () => {
			live = false;
		};
	}, []);

	const lock = useCallback(async (message = '') => {
		await api('/api/logout', { method: 'POST' }).catch(() => undefined);
		setNotice(message);
		setView('locked');
	}, []);

	if (view === 'checking') {
		return (
			<>
				<Toaster />
				<div className="grid min-h-dvh place-items-center p-5">
					<Card className="w-[min(380px,100%)]">
						<CardContent className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
							<Spinner /> Loading…
						</CardContent>
					</Card>
				</div>
			</>
		);
	}

	if (view === 'open') {
		return (
			<>
				<Toaster />
				<Mailbox onLock={() => void lock()} onExpired={() => void lock('Session expired. Enter the password again.')} />
			</>
		);
	}

	return (
		<>
			<Toaster />
			<Login notice={notice} onUnlock={() => setView('open')} />
		</>
	);
}

function Login({ onUnlock, notice }: { onUnlock: () => void; notice: string }) {
	const [value, setValue] = useState('');
	const [error, setError] = useState(notice);
	const [busy, setBusy] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		inputRef.current?.focus();
	}, []);

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!value || busy) return;

		setBusy(true);
		setError('');
		try {
			await api('/api/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ password: value }),
			});
			onUnlock();
		} catch (caught) {
			setError(caught instanceof ApiError && caught.status === 401 ? 'Wrong password.' : messageOf(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="grid min-h-dvh place-items-center p-5">
			<Card className="w-[min(380px,100%)]">
				<CardHeader>
					<CardTitle className="flex items-center gap-2 text-xl">
						<Mail className="size-5" /> Mailbox
					</CardTitle>
					<CardDescription>Enter the password to read this mailbox.</CardDescription>
				</CardHeader>
				<CardContent>
					<form className="flex flex-col gap-4" onSubmit={submit}>
						<div className="flex flex-col gap-2">
							<label htmlFor="password" className="text-sm font-medium">
								Password
							</label>
							<Input
								ref={inputRef}
								id="password"
								type="password"
								autoComplete="current-password"
								value={value}
								onChange={(event) => setValue(event.target.value)}
								aria-invalid={Boolean(error)}
								required
							/>
						</div>
						{error ? (
							<Alert variant="destructive">
								<AlertDescription>{error}</AlertDescription>
							</Alert>
						) : null}
						<Button type="submit" disabled={busy || value === ''}>
							{busy ? (
								<>
									<Spinner /> Checking…
								</>
							) : (
								<>
									<Lock /> Unlock
								</>
							)}
						</Button>
					</form>
				</CardContent>
			</Card>
		</div>
	);
}

function Mailbox({ onLock, onExpired }: { onLock: () => void; onExpired: () => void }) {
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

		api<ListResponse>(`/api/emails?${params}`, { signal: controller.signal })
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
	}, [query, refreshKey, onExpired]);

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

		api<DetailResponse>(`/api/emails/${selectedId}`, { signal: controller.signal })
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
	}, [selectedId, refreshKey, onExpired]);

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
			const data = await api<ListResponse>(`/api/emails?${params}`);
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

	const hasHtml = Boolean(detail?.html);

	return (
		<div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
			<header className="flex h-14 shrink-0 items-center gap-3 border-b bg-card px-4">
				<div className="flex items-center gap-2 font-semibold tracking-tight">
					<Mail className="size-4" />
					<span className="hidden sm:inline">Mailbox</span>
				</div>
				<div className="max-w-[520px] flex-1">
					<InputGroup>
						<InputGroupAddon>
							<Search />
						</InputGroupAddon>
						<InputGroupInput
							type="search"
							placeholder="Search sender, subject, body"
							aria-label="Search messages"
							value={searchInput}
							onChange={(event) => setSearchInput(event.target.value)}
							spellCheck={false}
						/>
					</InputGroup>
				</div>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					onClick={() => {
						setRefreshKey((key) => key + 1);
						toast('Refreshing…');
					}}
				>
					<RefreshCw /> Refresh
				</Button>
				<Button type="button" variant="ghost" size="sm" onClick={onLock}>
					<Lock /> Lock
				</Button>
			</header>

			<main className="layout grid min-h-0 flex-1 grid-cols-[minmax(300px,380px)_minmax(0,1fr)]">
				<section className="list-pane flex min-h-0 flex-col border-r bg-muted/30" aria-label="Messages">
					<div className="flex items-center justify-between gap-2 border-b px-4 py-2 text-xs text-muted-foreground">
						<Badge variant="secondary">
							{listLoading ? 'Loading…' : `${emails.length} message${emails.length === 1 ? '' : 's'}`}
						</Badge>
						{listError ? <span className="truncate text-destructive">{listError}</span> : null}
					</div>

					<ScrollArea className="min-h-0 flex-1">
						{listLoading && emails.length === 0 ? (
							<div className="flex flex-col gap-4 p-4">
								{Array.from({ length: 4 }, (_, index) => (
									<div key={index} className="flex flex-col gap-2">
										<Skeleton className="h-4 w-2/3" />
										<Skeleton className="h-4 w-full" />
										<Skeleton className="h-3 w-4/5" />
									</div>
								))}
							</div>
						) : emails.length === 0 ? (
							<Empty className="py-16">
								<EmptyHeader>
									<EmptyMedia variant="icon">
										<Inbox />
									</EmptyMedia>
									<EmptyTitle>{query ? 'No matches' : 'No messages yet'}</EmptyTitle>
									<EmptyDescription>
										{query ? 'No messages match your search.' : 'Incoming email will show up here.'}
									</EmptyDescription>
								</EmptyHeader>
							</Empty>
						) : (
							<ul className="flex flex-col">
								{emails.map((email) => {
									const selected = email.id === selectedId;
									return (
										<li key={email.id}>
											<button
												type="button"
												aria-current={selected ? 'true' : undefined}
												onClick={() => {
													setSelectedId(email.id);
													setDetailError('');
												}}
												className={cn(
													'flex w-full flex-col gap-1 border-b px-4 py-3 text-left transition-colors hover:bg-accent/60',
													selected && 'bg-accent shadow-[inset_3px_0_0_var(--color-primary)]',
												)}
											>
												<span className="flex items-baseline justify-between gap-2">
													<span className="truncate text-sm font-semibold">
														{email.sender || 'Unknown sender'}
													</span>
													<span className="shrink-0 text-xs text-muted-foreground">
														{formatCompact(email.received_at)}
													</span>
												</span>
												<span className="truncate text-sm">{subjectOf(email.subject)}</span>
												<span className="line-clamp-2 text-xs text-muted-foreground">
													{snippetOf(email.snippet) || '(No preview)'}
												</span>
											</button>
										</li>
									);
								})}
							</ul>
						)}
					</ScrollArea>

					{nextOffset !== null ? (
						<div className="border-t p-3">
							<Button type="button" variant="outline" className="w-full" onClick={loadMore} disabled={moreLoading}>
								{moreLoading ? (
									<>
										<Spinner /> Loading…
									</>
								) : (
									'Load more'
								)}
							</Button>
						</div>
					) : null}
				</section>

				<section className="reader flex min-h-0 min-w-0 flex-col bg-card" aria-label="Message">
					{selectedId === null ? (
						<Empty className="flex-1">
							<EmptyHeader>
								<EmptyMedia variant="icon">
									<Mail />
								</EmptyMedia>
								<EmptyTitle>No message selected</EmptyTitle>
								<EmptyDescription>Pick a message from the list to read it.</EmptyDescription>
							</EmptyHeader>
						</Empty>
					) : (
						<article className="flex min-h-0 flex-1 flex-col">
							<header className="flex items-start gap-3 border-b px-4 py-3">
								<Button
									type="button"
									variant="ghost"
									size="icon-sm"
									className="back"
									aria-label="Back to list"
									onClick={() => setSelectedId(null)}
								>
									<ArrowLeft />
								</Button>
								<div className="min-w-0 flex-1">
									<h1 className="mb-1 text-base leading-snug font-semibold wrap-anywhere">
										{detail ? subjectOf(detail.subject) : detailLoading ? 'Loading…' : '(No subject)'}
									</h1>
									{detail ? (
										<div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
											<span className="wrap-anywhere">
												<span className="font-medium">From</span> {detail.sender || 'Unknown'}
											</span>
											<span className="wrap-anywhere">
												<span className="font-medium">To</span> {detail.recipient || 'Unknown'}
											</span>
											<span className="wrap-anywhere">
												<span className="font-medium">Date</span> {formatFull(detail.received_at)}
											</span>
										</div>
									) : null}
								</div>
							</header>

							{detail ? (
								<Tabs
									value={tab}
									onValueChange={(value) => setTab(value as Tab)}
									className="flex min-h-0 flex-1 flex-col gap-0"
								>
									<div className="flex items-center gap-3 border-b bg-muted/30 px-4 py-2">
										<TabsList>
											<TabsTrigger value="html" disabled={!hasHtml}>
												HTML
											</TabsTrigger>
											<TabsTrigger value="text">Text</TabsTrigger>
										</TabsList>
										{detailError ? (
											<span className="flex-1 text-right text-xs text-destructive">{detailError}</span>
										) : null}
									</div>
									<TabsContent value="html" className="flex min-h-0 flex-1 flex-col">
										{detail.html ? <HtmlBody html={detail.html} /> : null}
									</TabsContent>
									<TabsContent value="text" className="flex min-h-0 flex-1 flex-col">
										<pre className="min-h-0 flex-1 overflow-auto p-4 font-mono text-[13px] leading-relaxed wrap-anywhere whitespace-pre-wrap">
											{detail.body_text?.trim() || '(No text body)'}
										</pre>
									</TabsContent>
								</Tabs>
							) : (
								<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
									{detailLoading ? (
										<>
											<Spinner /> <span className="text-sm text-muted-foreground">Loading message…</span>
										</>
									) : detailError ? (
										<Alert variant="destructive" className="max-w-md">
											<AlertDescription>{detailError}</AlertDescription>
										</Alert>
									) : (
										<span className="text-sm text-muted-foreground">Message unavailable.</span>
									)}
								</div>
							)}
						</article>
					)}
				</section>
			</main>
		</div>
	);
}
