/**
 * Copilot Dreaming probe: read-only calls that report whether a GitHub token can see the
 * account's Copilot Dreaming runs and Copilot Memory settings.
 *
 * Status: **discovery probe**, not a product feature yet. None of these routes are
 * documented. They were taken from the GitHub Copilot desktop app, which shows Dreaming
 * runs under Automations → Dreaming, and verified against live data:
 *
 *   GET https://api.github.com/user/copilot/dreams/summaries
 *       ?is_user_included=true            personal "memory curation" runs
 *       &repository_ids=<id>,<id>         repository runs (numeric repository ids)
 *       &page_token=<token>
 *     -> 200 { summaries: DreamSummary[], next_page_token, unavailable_repository_ids,
 *              is_user_unavailable }
 *     -> 422 when neither parameter is given, or an id is not accessible to the token
 *     -> 404 for OAuth clients the route is not enabled for (the GitHub CLI's token gets
 *        this; the Copilot CLI's token gets 200). Whether VS Code's GitHub session works is
 *        exactly what this probe exists to find out.
 *
 *   GET https://api.githubcopilot.com/agents/swe/internal/memory/v0/enabled
 *     -> 200 { enabled: boolean, user_enabled: boolean }   (account-level memory switch)
 *
 * Editor-neutral (no `vscode` import): the fetch function is injected, so the CLI could
 * reuse it and the unit tests run offline. Nothing here writes anything, and the token is
 * redacted from every string that is returned.
 */

export const DREAMS_API_BASE = 'https://api.github.com';
export const COPILOT_API_BASE = 'https://api.githubcopilot.com';
const MEMORY_INTEGRATION_ID = 'copilot-developer-cli';
/** GitHub's REST API rejects requests without one; fetch adds its own, `https.request` does not. */
const USER_AGENT = 'ai-engineering-fluency';
const DEFAULT_TIMEOUT_MS = 15_000;

/** One Dreaming run, as the summaries route returns it. Unknown fields ride along. */
export interface DreamSummary {
	run_id: string;
	dream_type?: string;
	scope?: { type?: string; user?: { id?: number; login?: string }; repository?: { id?: number; full_name?: string } };
	created_at?: string;
	completed_at?: string | null;
	execution_status?: string;
	result_status?: string;
	summary?: string | null;
	memory_counts?: { added?: number; updated?: number; deleted?: number } | null;
	pull_request?: unknown;
	task_outcome?: { status?: string; failure_reason?: string | null; next_step?: string | null; warning?: string | null } | null;
	[key: string]: unknown;
}

/** The outcome of one probe request: always a status, never a thrown error. */
export interface ProbeCall<T> {
	url: string;
	/** HTTP status, or undefined when the request never got a response. */
	status?: number;
	data?: T;
	/** Redacted error text or the start of a non-2xx body. */
	error?: string;
}

export interface DreamSummariesPage {
	summaries: DreamSummary[];
	nextPageToken: string | null;
	unavailableRepositoryIds: number[];
	isUserUnavailable: boolean;
}

export interface DreamsProbeResult {
	memoryEnabled: ProbeCall<{ enabled?: boolean; user_enabled?: boolean }>;
	repository?: { slug: string; lookup: ProbeCall<{ id: number }> };
	userDreams: ProbeCall<DreamSummariesPage>;
	repositoryDreams?: ProbeCall<DreamSummariesPage>;
	/** The repository request again with a `repo`-permission sign-in, when the user chose to retry. */
	repositoryDreamsRetry?: RepositoryRetry;
}

/** The repository requests repeated with another sign-in: the id lookup (when it had failed) and the runs. */
export interface RepositoryRetry {
	lookup?: ProbeCall<{ id: number }>;
	call?: ProbeCall<DreamSummariesPage>;
	/** Why nothing (more) was sent, when that is the case. */
	note?: string;
}

export interface DreamsProbeOptions {
	token: string;
	/** `owner/name` of the open repository, when there is one. */
	repoSlug?: string;
	fetchFn?: typeof fetch;
	timeoutMs?: number;
	/** Told about each request as it starts and ends (URL and status only, never the token). */
	log?: (line: string) => void;
	/** Checked before each request; once it returns true, no further request is sent. */
	isCancelled?: () => boolean;
}

export function buildDreamSummariesUrl(params: { includeUser: boolean; repositoryIds?: readonly number[]; pageToken?: string }, apiBase = DREAMS_API_BASE): string {
	const query = new URLSearchParams();
	if (params.includeUser) { query.set('is_user_included', 'true'); }
	if (params.repositoryIds && params.repositoryIds.length > 0) { query.set('repository_ids', params.repositoryIds.join(',')); }
	if (params.pageToken) { query.set('page_token', params.pageToken); }
	const qs = query.toString();
	return `${apiBase}/user/copilot/dreams/summaries${qs ? `?${qs}` : ''}`;
}

/** A GET that honours cancellation, logs URL and status only, and never throws. */
function createGetter(options: Omit<DreamsProbeOptions, 'repoSlug'>) {
	const fetchFn = options.fetchFn ?? fetch;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	// URLs carry the repository slug, which a token could match: redact every line and the result,
	// and keep the raw URL only for the request itself.
	const log = (line: string) => options.log?.(redact(line, options.token));
	return async <T>(url: string, headers: Record<string, string>): Promise<ProbeCall<T>> => {
		if (options.isCancelled?.()) {
			log(`GET ${url} not sent: cancelled`);
			return { url, error: 'Not sent: the probe was cancelled.' };
		}
		const started = Date.now();
		log(`GET ${url} …`);
		const call = await getJson<T>(url, headers, options.token, fetchFn, timeoutMs);
		log(`GET ${url} → ${call.status ?? 'no response'}${call.status === undefined && call.error ? ` (${call.error})` : ''} in ${Date.now() - started} ms`);
		return call;
	};
}

function githubHeaders(token: string): Record<string, string> {
	return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': USER_AGENT };
}

/** Run every probe request. Never throws; each call reports its own status. */
export async function probeCopilotDreams(options: DreamsProbeOptions): Promise<DreamsProbeResult> {
	const get = createGetter(options);
	const github = githubHeaders(options.token);

	const memoryEnabled = await get<{ enabled?: boolean; user_enabled?: boolean }>(
		`${COPILOT_API_BASE}/agents/swe/internal/memory/v0/enabled`,
		{ Authorization: `Bearer ${options.token}`, 'Copilot-Integration-Id': MEMORY_INTEGRATION_ID, Accept: 'application/json', 'User-Agent': USER_AGENT },
	);
	const userDreams = toPage(await get<unknown>(buildDreamSummariesUrl({ includeUser: true }), github));

	const result: DreamsProbeResult = { memoryEnabled, userDreams };
	if (options.repoSlug && isRepoSlug(options.repoSlug)) {
		result.repository = { slug: options.repoSlug, lookup: await lookUpRepository(get, options.repoSlug, github) };
		const id = result.repository.lookup.data?.id;
		if (id !== undefined) {
			result.repositoryDreams = toPage(await get<unknown>(buildDreamSummariesUrl({ includeUser: false, repositoryIds: [id] }), github));
		}
	}
	return redactDeep(result, options.token) as DreamsProbeResult;
}

async function lookUpRepository(get: ReturnType<typeof createGetter>, slug: string, headers: Record<string, string>): Promise<ProbeCall<{ id: number }>> {
	const lookup = await get<{ id: number }>(`${DREAMS_API_BASE}/repos/${slug}`, headers);
	return { ...lookup, data: typeof lookup.data?.id === 'number' ? { id: lookup.data.id } : undefined };
}

/**
 * The repository requests again with another token (one with the `repo` permission, after the
 * first token got 422 on the runs or 404 on the lookup). With `repoSlug` the id is looked up
 * first; with `repositoryId` only the runs are requested. Never throws; the token is redacted.
 */
export async function probeRepositoryDreams(
	options: Omit<DreamsProbeOptions, 'repoSlug'> & ({ repositoryId: number; repoSlug?: undefined } | { repoSlug: string; repositoryId?: undefined }),
): Promise<RepositoryRetry> {
	const get = createGetter(options);
	const github = githubHeaders(options.token);
	const retry: RepositoryRetry = {};
	let id = options.repositoryId;
	if (options.repoSlug !== undefined) {
		if (!isRepoSlug(options.repoSlug)) { return { note: 'Not retried: the repository name is not valid.' }; }
		retry.lookup = await lookUpRepository(get, options.repoSlug, github);
		id = retry.lookup.data?.id;
	}
	if (id !== undefined) {
		retry.call = toPage(await get<unknown>(buildDreamSummariesUrl({ includeUser: false, repositoryIds: [id] }), github));
	}
	return redactDeep(retry, options.token) as RepositoryRetry;
}

/** A Markdown report of the probe, safe to show: it never contains the token. */
export function formatDreamsProbeReport(result: DreamsProbeResult, context: { tokenSource: string; generatedAt: Date }): string {
	const lines: string[] = [
		'# Copilot Dreaming probe',
		'',
		`Generated ${context.generatedAt.toISOString()} using ${context.tokenSource}. Read-only; these routes are undocumented.`,
		'',
		'## Copilot Memory (account)',
		'',
		callLine(result.memoryEnabled),
	];
	if (result.memoryEnabled.data) {
		lines.push('', `- enabled: \`${String(result.memoryEnabled.data.enabled)}\``, `- user_enabled: \`${String(result.memoryEnabled.data.user_enabled)}\``);
	}
	lines.push('', '## Personal Dreaming runs', '', ...pageSection(result.userDreams));
	if (result.repository) {
		lines.push('', `## Repository Dreaming runs: ${result.repository.slug}`, '', `Repository id lookup: ${callLine(result.repository.lookup)}`);
		if (result.repositoryDreams) { lines.push('', ...pageSection(result.repositoryDreams)); }
		if (result.repositoryDreamsRetry) { lines.push('', '### Retried with the `repo` permission', '', ...retrySection(result.repositoryDreamsRetry)); }
	} else {
		lines.push('', '## Repository Dreaming runs', '', 'No github.com repository is open in this (trusted) workspace, so no repository was probed.');
	}
	lines.push('', '## Reading this', '',
		'- `200` on the summaries route means this token can read Dreaming runs.',
		'- `404` there means the route is not enabled for this sign-in (the GitHub CLI token gets 404; the Copilot CLI token gets 200).',
		'- `422` means the repository is not accessible to this token for Dreaming, and a `404` on the repository lookup means the token cannot see it at all (a private repository). With the `read:user` sign-in both are expected; a retry with the `repo` permission tells that apart from an organization OAuth app policy or SAML SSO, which answers `403`.',
		'',
		'Documentation: https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-dreaming',
		'');
	return lines.join('\n');
}

function retrySection(retry: RepositoryRetry): string[] {
	const parts: string[][] = [];
	if (retry.note) { parts.push([cell(retry.note)]); }
	if (retry.lookup) { parts.push([`Repository id lookup: ${callLine(retry.lookup)}`]); }
	if (retry.call) { parts.push(pageSection(retry.call)); }
	return parts.flatMap((part, i) => (i ? ['', ...part] : part));
}

function pageSection(call: ProbeCall<DreamSummariesPage>): string[] {
	const out = [callLine(call)];
	const page = call.data;
	if (!page) { return out; }
	out.push('', `${page.summaries.length} run(s); next_page_token: \`${page.nextPageToken ?? 'null'}\`; unavailable_repository_ids: \`${JSON.stringify(page.unavailableRepositoryIds)}\`; is_user_unavailable: \`${page.isUserUnavailable}\``);
	if (page.summaries.length > 0) {
		out.push('', '| Created | Type | Scope | Execution | Result | Summary | Memories (+/~/-) | Outcome |', '|---|---|---|---|---|---|---|---|');
		out.push(...page.summaries.map(runRow));
		out.push('', '<details><summary>Raw first run</summary>', '', '```json', JSON.stringify(page.summaries[0], null, 2), '```', '', '</details>');
	}
	return out;
}

function runRow(run: DreamSummary): string {
	const scope = run.scope?.repository?.full_name ?? run.scope?.user?.login ?? run.scope?.type ?? '';
	const counts = run.memory_counts ? `${run.memory_counts.added ?? 0}/${run.memory_counts.updated ?? 0}/${run.memory_counts.deleted ?? 0}` : '';
	const outcome = [run.task_outcome?.status, run.task_outcome?.failure_reason].filter(Boolean).join(': ');
	return `| ${cell(run.created_at)} | ${cell(run.dream_type)} | ${cell(scope)} | ${cell(run.execution_status)} | ${cell(run.result_status)} | ${cell(run.summary)} | ${counts} | ${cell(outcome)} |`;
}

function callLine(call: ProbeCall<unknown>): string {
	const status = call.status === undefined ? 'no response' : `HTTP ${call.status}`;
	return `\`GET ${call.url}\` → **${status}**${call.error ? `: ${cell(call.error)}` : ''}`;
}

function cell(value: unknown): string {
	return value === undefined || value === null ? '' : String(value).replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function isRepoSlug(slug: string): boolean {
	return /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(slug) && !slug.split('/').some(part => part === '.' || part === '..');
}

function toPage(call: ProbeCall<unknown>): ProbeCall<DreamSummariesPage> {
	const body = call.data as Record<string, unknown> | undefined;
	if (!body || typeof body !== 'object' || !Array.isArray(body.summaries)) {
		return { url: call.url, status: call.status, error: call.error ?? (call.status === 200 ? 'Response had no summaries array.' : undefined) };
	}
	return {
		url: call.url,
		status: call.status,
		data: {
			summaries: body.summaries.filter((s): s is DreamSummary => !!s && typeof s === 'object' && typeof (s as DreamSummary).run_id === 'string'),
			nextPageToken: typeof body.next_page_token === 'string' ? body.next_page_token : null,
			unavailableRepositoryIds: Array.isArray(body.unavailable_repository_ids) ? body.unavailable_repository_ids.filter((n): n is number => typeof n === 'number') : [],
			isUserUnavailable: body.is_user_unavailable === true,
		},
	};
}

/**
 * A deadline that rejects on its own timer and aborts the request. The abort signal alone is
 * not enough: VS Code's extension host swaps the global fetch for a proxy-aware one that can
 * ignore it, which left the probe waiting forever.
 */
function startDeadline(timeoutMs: number): { signal: AbortSignal; expired: Promise<never>; clear(): void } {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Error(`No response within ${Math.round(timeoutMs / 1000)} s.`));
		}, timeoutMs);
	});
	expired.catch(() => { /* raced below; never unhandled */ });
	return { signal: controller.signal, expired, clear: () => clearTimeout(timer) };
}

async function getJson<T>(url: string, headers: Record<string, string>, token: string, fetchFn: typeof fetch, timeoutMs: number): Promise<ProbeCall<T>> {
	const deadline = startDeadline(timeoutMs);
	try {
		const response = await Promise.race([fetchFn(url, { method: 'GET', headers, signal: deadline.signal }), deadline.expired]);
		let raw: string;
		try {
			raw = await Promise.race([response.text(), deadline.expired]);
		} catch (readError) {
			// Headers arrived but the body did not (timeout, dropped connection): keep the
			// status, and say so, rather than reporting an empty successful read.
			return { url, status: response.status, error: `Response body could not be read: ${redact(errorText(readError), token)}` };
		}
		const text = redact(raw, token);
		// Redacting the raw text misses a token spelled with JSON escapes (`\u0067ho_…`), which
		// JSON.parse turns back into the token itself; redact the decoded keys and values too.
		const parsed = parseJson(text);
		const data = parsed.ok ? redactDeep(parsed.value, token) : undefined;
		if (!response.ok) {
			// An error body is shown to the user, so a JSON one is re-serialized from its
			// redacted decoded form: no escaped copy of the token survives into the report.
			const body = parsed.ok ? JSON.stringify(data) : text;
			return { url, status: response.status, error: body.slice(0, 500) || undefined };
		}
		if (!text) { return { url, status: response.status }; }
		if (!parsed.ok) { return { url, status: response.status, error: 'Response was not JSON.' }; }
		return { url, status: response.status, data: data as T };
	} catch (error) {
		return { url, error: redact(errorText(error), token) };
	} finally {
		deadline.clear();
	}
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
	if (!text) { return { ok: false }; }
	try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Redact the token from every decoded string value and object key. */
function redactDeep(value: unknown, token: string): unknown {
	if (typeof value === 'string') { return redact(value, token); }
	if (Array.isArray(value)) { return value.map(item => redactDeep(item, token)); }
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key, token), redactDeep(item, token)]));
	}
	return value;
}

function redact(text: string, token: string): string {
	return token ? text.split(token).join('[REDACTED]') : text;
}

// ---------------------------------------------------------------------------------------------
// Data layer for the Usage Analysis "Copilot Dreaming" section: repository-id lookups, batched
// and paged run requests, and a pure summary of the runs. Same transport rules as the probe
// above: an injected fetch, a hard deadline per request, cancellation before every request, and
// the token redacted from everything returned.
// ---------------------------------------------------------------------------------------------

export const DREAMING_DOCS_URL = 'https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-dreaming';
/** Repository ids per summaries request. Keeps the URL short; the route's own limit is unknown. */
export const DREAMING_BATCH_SIZE = 25;
/** Pages per request before the result is marked truncated. */
export const DREAMING_MAX_PAGES = 10;
const LOOKUP_CONCURRENCY = 4;

/** What every Dreaming request needs. */
export type DreamingRequestOptions = Omit<DreamsProbeOptions, 'repoSlug'>;

/** The outcome of looking up one `owner/name` on the REST API. */
export interface RepositoryLookup {
	/** `owner/name` as it was asked for. */
	slug: string;
	owner: string;
	id?: number;
	/** `owner/name` as GitHub returned it, which differs after a rename or transfer. */
	fullName?: string;
	status?: number;
	error?: string;
}

/** Look up repository ids, a few at a time. Never throws; one result per slug, in order. */
export async function lookUpRepositories(options: DreamingRequestOptions & { slugs: readonly string[]; concurrency?: number }): Promise<RepositoryLookup[]> {
	const get = createGetter(options);
	const headers = githubHeaders(options.token);
	const slugs = [...new Set(options.slugs)];
	const results = new Array<RepositoryLookup>(slugs.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < slugs.length) {
			const i = next++;
			const slug = slugs[i];
			const owner = slug.split('/')[0] ?? '';
			if (!isRepoSlug(slug)) {
				results[i] = { slug, owner, error: 'Not a valid owner/name.' };
				continue;
			}
			const call = await get<{ id?: unknown; full_name?: unknown }>(`${DREAMS_API_BASE}/repos/${slug}`, headers);
			const id = typeof call.data?.id === 'number' ? call.data.id : undefined;
			results[i] = {
				slug,
				owner,
				...(id !== undefined ? { id } : {}),
				...(typeof call.data?.full_name === 'string' ? { fullName: call.data.full_name } : {}),
				...(call.status !== undefined ? { status: call.status } : {}),
				...(call.error ? { error: call.error } : {}),
			};
		}
	};
	await Promise.all(Array.from({ length: Math.min(options.concurrency ?? LOOKUP_CONCURRENCY, slugs.length) }, worker));
	return redactDeep(results, options.token) as RepositoryLookup[];
}

/** Every page of the summaries route for one set of parameters. */
export interface DreamRunsFetch {
	summaries: DreamSummary[];
	/** Ids the route listed in `unavailable_repository_ids`. */
	unavailableRepositoryIds: number[];
	/** Ids whose requests failed on their own, after splitting a failing batch down to one id. */
	failedRepositories: Array<{ id: number; status?: number; error?: string }>;
	isUserUnavailable: boolean;
	/** The personal request's own outcome, when it was asked for. */
	user?: { status?: number; error?: string };
	/** More pages were left than {@link DREAMING_MAX_PAGES}, or a later page failed. */
	truncated: boolean;
	/** A request was not sent because the check was cancelled. */
	cancelled: boolean;
}

interface PagedOutcome {
	ok: boolean;
	status?: number;
	error?: string;
	summaries: DreamSummary[];
	unavailable: number[];
	isUserUnavailable: boolean;
	truncated: boolean;
	cancelled: boolean;
}

/**
 * Fetch personal runs and/or the runs of the given repositories. Repository ids go in batches of
 * {@link DREAMING_BATCH_SIZE}. One inaccessible id fails the whole request with 422, personal
 * runs included when `is_user_included` is in it (checked live), so personal runs get a request of
 * their own and a batch that fails with 403, 404 or 422 is split in halves until the failing ids
 * stand alone. `unavailable_repository_ids` is still honoured should the route start using it.
 */
export async function fetchDreamRuns(options: DreamingRequestOptions & {
	includeUser: boolean;
	repositoryIds?: readonly number[];
	batchSize?: number;
	maxPages?: number;
}): Promise<DreamRunsFetch> {
	const get = createGetter(options);
	const headers = githubHeaders(options.token);
	const maxPages = options.maxPages ?? DREAMING_MAX_PAGES;
	const result: DreamRunsFetch = { summaries: [], unavailableRepositoryIds: [], failedRepositories: [], isUserUnavailable: false, truncated: false, cancelled: false };

	const pageAll = async (params: { includeUser: boolean; repositoryIds?: readonly number[] }): Promise<PagedOutcome> => {
		const outcome: PagedOutcome = { ok: true, summaries: [], unavailable: [], isUserUnavailable: false, truncated: false, cancelled: false };
		let pageToken: string | undefined;
		for (let page = 0; page < maxPages; page++) {
			if (options.isCancelled?.()) { outcome.cancelled = true; }
			const call = toPage(await get<unknown>(buildDreamSummariesUrl({ ...params, pageToken }), headers));
			if (!call.data) {
				if (call.status === undefined && options.isCancelled?.()) { outcome.cancelled = true; }
				// A later page failing keeps what the earlier pages returned.
				if (page === 0) { return { ...outcome, ok: false, status: call.status, error: call.error }; }
				return { ...outcome, truncated: true };
			}
			outcome.status = call.status;
			outcome.summaries.push(...call.data.summaries);
			outcome.unavailable.push(...call.data.unavailableRepositoryIds);
			outcome.isUserUnavailable ||= call.data.isUserUnavailable;
			if (!call.data.nextPageToken) { return outcome; }
			pageToken = call.data.nextPageToken;
		}
		return { ...outcome, truncated: true };
	};

	const absorb = (outcome: PagedOutcome): void => {
		result.summaries.push(...outcome.summaries);
		result.unavailableRepositoryIds.push(...outcome.unavailable);
		result.isUserUnavailable ||= outcome.isUserUnavailable;
		result.truncated ||= outcome.truncated;
		result.cancelled ||= outcome.cancelled;
	};

	const runBatch = async (ids: readonly number[]): Promise<void> => {
		const outcome = await pageAll({ includeUser: false, repositoryIds: ids });
		absorb(outcome);
		if (outcome.ok) { return; }
		const splittable = ids.length > 1 && !outcome.cancelled && (outcome.status === 403 || outcome.status === 404 || outcome.status === 422);
		if (splittable) {
			const half = Math.ceil(ids.length / 2);
			await runBatch(ids.slice(0, half));
			await runBatch(ids.slice(half));
			return;
		}
		for (const id of ids) {
			result.failedRepositories.push({ id, ...(outcome.status !== undefined ? { status: outcome.status } : {}), ...(outcome.error ? { error: outcome.error } : {}) });
		}
	};

	if (options.includeUser) {
		const outcome = await pageAll({ includeUser: true });
		absorb(outcome);
		result.user = { ...(outcome.status !== undefined ? { status: outcome.status } : {}), ...(outcome.ok ? {} : { error: outcome.error ?? 'No response.' }) };
	}
	const ids = [...new Set(options.repositoryIds ?? [])];
	const batchSize = Math.max(1, options.batchSize ?? DREAMING_BATCH_SIZE);
	for (let i = 0; i < ids.length; i += batchSize) {
		await runBatch(ids.slice(i, i + batchSize));
	}
	result.unavailableRepositoryIds = [...new Set(result.unavailableRepositoryIds)];
	return redactDeep(result, options.token) as DreamRunsFetch;
}

// ---- Summary ---------------------------------------------------------------------------------

/** One line about a scope's runs or its access, worst first in {@link DREAMING_STATUS_ORDER}. */
export type DreamingStatusCode =
	| 'all-failed' | 'latest-failed' | 'sso' | 'no-access' | 'not-found' | 'unavailable' | 'error'
	| 'some-failed' | 'no-runs' | 'healthy';

export const DREAMING_STATUS_ORDER: readonly DreamingStatusCode[] = [
	'all-failed', 'latest-failed', 'sso', 'no-access', 'not-found', 'unavailable', 'error', 'some-failed', 'no-runs', 'healthy',
];

export interface DreamingPullRequest { url: string; number?: number; title?: string }

/** What the runs of one scope (the user, or a repository) add up to. Plain data: it is stored. */
export interface DreamingRunsInsight {
	status: DreamingStatusCode;
	runCount: number;
	failedCount: number;
	/** Consecutive failed runs, counting back from the latest. */
	failedStreak: number;
	/** `created_at` of the oldest run seen. */
	firstRunAt?: string;
	/** `created_at` of the oldest run in the current failing streak. */
	failingSince?: string;
	/** The latest failed run's `failure_reason`. */
	failureReason?: string;
	lastRun?: {
		createdAt?: string;
		executionStatus?: string;
		resultStatus?: string;
		summary?: string;
		nextStep?: string;
		warning?: string;
	};
	/** Distinct `dream_type` values, most frequent first. */
	types: string[];
	/** Median days between runs; undefined with fewer than two runs. */
	cadenceDays?: number;
	memoryCounts: { added: number; updated: number; deleted: number };
	pullRequests: DreamingPullRequest[];
	/** HTTP status of the failing request, for access problems. */
	httpStatus?: number;
	/** GitHub's own error message, for an `error` status; never a URL from the response. */
	message?: string;
}

export interface DreamingRepositoryInsight extends DreamingRunsInsight {
	slug: string;
	owner: string;
	/** The organization to authorize SSO for, on a SAML `403`. */
	ssoOrg?: string;
}

export interface DreamingFailureGroup {
	reason: string;
	/** Repository slugs, plus `''` for the personal runs. */
	scopes: string[];
	runCount: number;
}

export type DreamingCheckScope = 'personal' | 'workspace' | 'all';
/** Whether the `repo` sign-in the repository runs need was available. */
export type DreamingRepoPermission = 'granted' | 'declined' | 'different-account' | 'not-needed';

export interface DreamingInsights {
	checkedAt: string;
	account: string;
	scope: DreamingCheckScope;
	memory?: { enabled?: boolean; userEnabled?: boolean; httpStatus?: number };
	personal: DreamingRunsInsight;
	repoPermission: DreamingRepoPermission;
	/** Worst first. */
	repositories: DreamingRepositoryInsight[];
	/** `workspace` scope with no github.com repository open. */
	noRepositories?: boolean;
	failureGroups: DreamingFailureGroup[];
	organizations: string[];
	truncated: boolean;
}

export interface DreamingCheckData {
	checkedAt: Date;
	account: string;
	scope: DreamingCheckScope;
	memory?: ProbeCall<{ enabled?: boolean; user_enabled?: boolean }>;
	personal?: DreamRunsFetch;
	repoPermission: DreamingRepoPermission;
	lookups?: RepositoryLookup[];
	repoRuns?: DreamRunsFetch;
}

const FAILED = /^(failed|failure|error|errored|timed_out)$/i;

function isFailedRun(run: DreamSummary): boolean {
	return FAILED.test(run.execution_status ?? '') || FAILED.test(run.task_outcome?.status ?? '');
}

function timeOf(run: DreamSummary): number {
	const t = Date.parse(run.created_at ?? '');
	return Number.isFinite(t) ? t : 0;
}

function nonNegative(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function text(value: unknown, max = 500): string | undefined {
	if (typeof value !== 'string') { return undefined; }
	const trimmed = value.replace(/\s+/g, ' ').trim();
	return trimmed ? trimmed.slice(0, max) : undefined;
}

const PULL_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)$/;
const API_PULL_URL = /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pulls\/(\d+)$/;

/** A pull request link, only ever to github.com; the field's shape is undocumented. */
export function parseDreamPullRequest(value: unknown): DreamingPullRequest | undefined {
	const record = typeof value === 'string' ? { html_url: value } : (value && typeof value === 'object' ? value as Record<string, unknown> : undefined);
	if (!record) { return undefined; }
	for (const candidate of [record.html_url, record.url]) {
		if (typeof candidate !== 'string') { continue; }
		const html = PULL_URL.exec(candidate);
		const api = html ? undefined : API_PULL_URL.exec(candidate);
		const match = html ?? api;
		if (!match) { continue; }
		const pr: DreamingPullRequest = { url: `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`, number: Number(match[3]) };
		const title = text(record.title, 200);
		if (title) { pr.title = title; }
		return pr;
	}
	return undefined;
}

function median(values: number[]): number | undefined {
	if (values.length === 0) { return undefined; }
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Memory counts, run types (most frequent first) and distinct pull requests of some runs. */
function tallyRuns(runs: readonly DreamSummary[]): Pick<DreamingRunsInsight, 'memoryCounts' | 'types' | 'pullRequests'> {
	const counts = { added: 0, updated: 0, deleted: 0 };
	const typeCounts = new Map<string, number>();
	const pullRequests = new Map<string, DreamingPullRequest>();
	for (const run of runs) {
		counts.added += nonNegative(run.memory_counts?.added);
		counts.updated += nonNegative(run.memory_counts?.updated);
		counts.deleted += nonNegative(run.memory_counts?.deleted);
		const type = text(run.dream_type, 80);
		if (type) { typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1); }
		const pr = parseDreamPullRequest(run.pull_request);
		if (pr && !pullRequests.has(pr.url)) { pullRequests.set(pr.url, pr); }
	}
	return {
		memoryCounts: counts,
		types: [...typeCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([type]) => type),
		pullRequests: [...pullRequests.values()].slice(0, 10),
	};
}

function runsStatus(runCount: number, failedCount: number, failedStreak: number): DreamingStatusCode {
	if (runCount === 0) { return 'no-runs'; }
	if (failedCount === runCount) { return 'all-failed'; }
	if (failedStreak > 0) { return 'latest-failed'; }
	return failedCount > 0 ? 'some-failed' : 'healthy';
}

/** Median days between runs, to one decimal; undefined with fewer than two dated runs. */
function cadenceOf(newestFirst: readonly DreamSummary[]): number | undefined {
	const times = newestFirst.map(timeOf).filter(t => t > 0).reverse();
	const cadence = median(times.slice(1).map((t, i) => (t - times[i]) / 86_400_000));
	return cadence === undefined ? undefined : Math.round(cadence * 10) / 10;
}

function lastRunOf(latest: DreamSummary): NonNullable<DreamingRunsInsight['lastRun']> {
	const lastRun: NonNullable<DreamingRunsInsight['lastRun']> = {};
	const fields: Array<[keyof typeof lastRun, unknown]> = [
		['createdAt', latest.created_at], ['executionStatus', latest.execution_status], ['resultStatus', latest.result_status],
		['summary', latest.summary], ['nextStep', latest.task_outcome?.next_step], ['warning', latest.task_outcome?.warning],
	];
	for (const [key, value] of fields) {
		const v = text(value);
		if (v) { lastRun[key] = v; }
	}
	return lastRun;
}

/** Set the optional fields that are present; leaves the others out, so stored data stays small. */
function setPresent<T extends object>(target: T, values: Partial<T>): T {
	for (const [key, value] of Object.entries(values)) {
		if (value !== undefined && value !== null && value !== '') { (target as Record<string, unknown>)[key] = value; }
	}
	return target;
}

/** The runs of one scope, newest first in the result's `lastRun`. Pure. */
export function summarizeRuns(runs: readonly DreamSummary[]): DreamingRunsInsight {
	const sorted = [...runs].sort((a, b) => timeOf(b) - timeOf(a));
	const failedCount = sorted.filter(isFailedRun).length;
	let failedStreak = 0;
	while (failedStreak < sorted.length && isFailedRun(sorted[failedStreak])) { failedStreak++; }
	const insight: DreamingRunsInsight = {
		status: runsStatus(sorted.length, failedCount, failedStreak),
		runCount: sorted.length,
		failedCount,
		failedStreak,
		...tallyRuns(sorted),
	};
	return setPresent(insight, {
		firstRunAt: sorted[sorted.length - 1]?.created_at,
		failingSince: failedStreak > 0 ? sorted[failedStreak - 1].created_at : undefined,
		failureReason: text(sorted.find(isFailedRun)?.task_outcome?.failure_reason),
		cadenceDays: cadenceOf(sorted),
		lastRun: sorted[0] ? lastRunOf(sorted[0]) : undefined,
	});
}

/** GitHub's `message` from an error body; nothing else from it, so no SSO request URL leaks into the view. */
function errorMessage(error: string | undefined): string | undefined {
	if (!error) { return undefined; }
	let message: unknown;
	try { message = (JSON.parse(error) as { message?: unknown }).message; } catch { message = error; }
	const cleaned = text(typeof message === 'string' ? message.replace(/https?:\/\/\S+/g, '') : undefined, 200);
	return cleaned;
}

function isSaml(status: number | undefined, error: string | undefined): boolean {
	return status === 403 && /SAML/i.test(error ?? '');
}

const ORG_NAME = /^[A-Za-z0-9-]+$/;

function accessInsight(status: DreamingStatusCode, httpStatus: number | undefined, error: string | undefined): DreamingRunsInsight {
	const insight = summarizeRuns([]);
	insight.status = status;
	if (httpStatus !== undefined) { insight.httpStatus = httpStatus; }
	const message = status === 'error' ? errorMessage(error) : undefined;
	if (message) { insight.message = message; }
	return insight;
}

function accessStatus(status: number | undefined, error: string | undefined): DreamingStatusCode {
	if (isSaml(status, error)) { return 'sso'; }
	if (status === 404) { return 'not-found'; }
	if (status === 422) { return 'no-access'; }
	return 'error';
}

function summarizeRepository(lookup: RepositoryLookup, runs: readonly DreamSummary[], repoRuns: DreamRunsFetch | undefined): DreamingRepositoryInsight {
	const base = { slug: lookup.fullName ?? lookup.slug, owner: (lookup.fullName ?? lookup.slug).split('/')[0] };
	let insight: DreamingRunsInsight;
	const failed = lookup.id === undefined ? undefined : repoRuns?.failedRepositories.find(f => f.id === lookup.id);
	if (lookup.id === undefined) {
		insight = accessInsight(accessStatus(lookup.status, lookup.error), lookup.status, lookup.error);
	} else if (failed) {
		insight = accessInsight(accessStatus(failed.status, failed.error), failed.status, failed.error);
	} else if (repoRuns?.unavailableRepositoryIds.includes(lookup.id) && runs.length === 0) {
		insight = accessInsight('unavailable', undefined, undefined);
	} else {
		insight = summarizeRuns(runs);
	}
	const result: DreamingRepositoryInsight = { ...base, ...insight };
	if (insight.status === 'sso' && ORG_NAME.test(base.owner)) { result.ssoOrg = base.owner; }
	return result;
}

function failureGroups(scopes: Array<{ scope: string; runs: readonly DreamSummary[] }>): DreamingFailureGroup[] {
	const groups = new Map<string, DreamingFailureGroup>();
	for (const { scope, runs } of scopes) {
		for (const run of runs) {
			if (!isFailedRun(run)) { continue; }
			const reason = text(run.task_outcome?.failure_reason);
			if (!reason) { continue; }
			const key = reason.toLowerCase();
			const group = groups.get(key) ?? { reason, scopes: [], runCount: 0 };
			group.runCount++;
			if (!group.scopes.includes(scope)) { group.scopes.push(scope); }
			groups.set(key, group);
		}
	}
	return [...groups.values()].sort((a, b) => b.scopes.length - a.scopes.length || b.runCount - a.runCount || a.reason.localeCompare(b.reason));
}

function summarizePersonal(personal: DreamRunsFetch | undefined, runs: readonly DreamSummary[]): DreamingRunsInsight {
	const userCall = personal?.user;
	if (!personal || (userCall && userCall.status !== 200 && userCall.error)) {
		return accessInsight(userCall?.status === 404 ? 'not-found' : 'error', userCall?.status, userCall?.error ?? 'No response.');
	}
	if (personal.isUserUnavailable && runs.length === 0) { return accessInsight('unavailable', undefined, undefined); }
	return summarizeRuns(runs);
}

/** Repository runs by repository id, each run once. */
function runsByRepository(summaries: readonly DreamSummary[]): Map<number, DreamSummary[]> {
	const byRepo = new Map<number, DreamSummary[]>();
	for (const run of summaries) {
		const id = run.scope?.repository?.id;
		if (typeof id !== 'number') { continue; }
		const list = byRepo.get(id) ?? [];
		if (!list.some(r => r.run_id === run.run_id)) { list.push(run); }
		byRepo.set(id, list);
	}
	return byRepo;
}

function memoryInsight(memory: DreamingCheckData['memory']): DreamingInsights['memory'] {
	if (!memory) { return undefined; }
	const data = memory.data;
	return setPresent({}, {
		enabled: typeof data?.enabled === 'boolean' ? data.enabled : undefined,
		userEnabled: typeof data?.user_enabled === 'boolean' ? data.user_enabled : undefined,
		httpStatus: memory.status,
	} as NonNullable<DreamingInsights['memory']>);
}

/** Turn one check's raw results into the insights the section shows. Pure; the result is plain data. */
export function summarizeDreaming(data: DreamingCheckData): DreamingInsights {
	const personalRuns = (data.personal?.summaries ?? []).filter(run => !run.scope?.repository);
	const byRepo = runsByRepository(data.repoRuns?.summaries ?? []);
	const lookups = data.lookups ?? [];
	const rank = (s: DreamingStatusCode) => DREAMING_STATUS_ORDER.indexOf(s);
	const repositories = lookups
		.map(lookup => summarizeRepository(lookup, lookup.id === undefined ? [] : byRepo.get(lookup.id) ?? [], data.repoRuns))
		.sort((a, b) => rank(a.status) - rank(b.status) || b.failedCount - a.failedCount || a.slug.localeCompare(b.slug));
	const insights: DreamingInsights = {
		checkedAt: data.checkedAt.toISOString(),
		account: data.account,
		scope: data.scope,
		personal: summarizePersonal(data.personal, personalRuns),
		repoPermission: data.repoPermission,
		repositories,
		failureGroups: failureGroups([
			{ scope: '', runs: personalRuns },
			...lookups.filter(l => l.id !== undefined).map(l => ({ scope: l.fullName ?? l.slug, runs: byRepo.get(l.id as number) ?? [] })),
		]),
		organizations: [...new Set(repositories.map(r => r.owner))].sort((a, b) => a.localeCompare(b)),
		truncated: !!(data.personal?.truncated || data.repoRuns?.truncated),
	};
	const noRepositories = data.scope === 'workspace' && data.repoPermission === 'granted' && lookups.length === 0;
	return setPresent(insights, { memory: memoryInsight(data.memory), noRepositories: noRepositories || undefined });
}

/** The account-level memory switch, through the same transport. */
export async function fetchMemorySwitch(options: DreamingRequestOptions): Promise<ProbeCall<{ enabled?: boolean; user_enabled?: boolean }>> {
	const get = createGetter(options);
	const call = await get<{ enabled?: boolean; user_enabled?: boolean }>(
		`${COPILOT_API_BASE}/agents/swe/internal/memory/v0/enabled`,
		{ Authorization: `Bearer ${options.token}`, 'Copilot-Integration-Id': MEMORY_INTEGRATION_ID, Accept: 'application/json', 'User-Agent': USER_AGENT },
	);
	return redactDeep(call, options.token) as ProbeCall<{ enabled?: boolean; user_enabled?: boolean }>;
}
