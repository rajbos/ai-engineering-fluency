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
