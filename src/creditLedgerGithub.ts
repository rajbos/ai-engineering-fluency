/**
 * GitHub reads for the AI Credit gap ledger (creditLedger.ts): the Copilot quota, the user's
 * pull requests, and the runs of AI-Credit-consuming workflows per repository.
 *
 * Every request goes to the GitHub REST API, or for agent sessions to the Copilot API GitHub's own
 * clients use for them (api.githubcopilot.com), with the caller's token; nothing is written to
 * GitHub. `fetchFn` is injected so tests never reach the network.
 *
 * Where exact cost comes from: an agent session on a pull request (Copilot code review, the
 * code-scanning AI agents, the cloud agent) belongs to an agent task, and the task reports each
 * session's `usage` in AI Credits. Review tasks do not show up in the task listings, so they are
 * found per pull request instead (`fetchRepoAgentCredits`).
 *
 * What counts as an AI run:
 * - GitHub's own agent workflows, which show up in the Actions API with a `dynamic/...` path
 *   (Copilot code review, the code-scanning AI agents, the AI security scan, code quality, the
 *   cloud agent). See `classifyAiWorkflow`.
 * - A repository's own workflow whose file hands Copilot a token (`COPILOT_GITHUB_TOKEN`) or runs
 *   the Copilot CLI package. Those bill the token owner's AI Credits. Detected from the workflow
 *   file, plus any file name the caller adds.
 */
import {
	AI_RUN_KINDS,
	classifyAiWorkflow,
	parseAiScanUsage,
	workflowFileName,
	type AiRunKind,
	type AiScanRecord,
	type CreditSnapshot,
	type RepoDayActivity,
} from './creditLedger';
import { toLocalDayKey } from './utils/dayKeys';

export const GITHUB_API_BASE = 'https://api.github.com';
/** The Copilot API, which serves agent sessions by pull request and the tasks they belong to. */
export const COPILOT_API_BASE = 'https://api.githubcopilot.com';
const USER_AGENT = 'ai-engineering-fluency';
const DEFAULT_TIMEOUT_MS = 30_000;
/** Pages of 100 read per listing at most, so one busy repository cannot run the command for ages. */
const MAX_PAGES = 20;

export interface GithubDeps {
	token: string;
	fetchFn?: typeof fetch;
	apiBase?: string;
	copilotApiBase?: string;
	timeoutMs?: number;
	/** Waits between retries; injected so tests do not sleep. */
	sleepFn?: (ms: number) => Promise<void>;
}

/** Retries after a rate limit (429) or a server error before a request gives up. */
const MAX_RETRIES = 4;
/** Longest wait honoured from a `Retry-After` header. */
const MAX_RETRY_WAIT_MS = 60_000;

/**
 * Whether a failed response is worth retrying: a rate limit (429, or a 403 that GitHub marks as
 * a secondary or exhausted rate limit with `Retry-After` or `X-RateLimit-Remaining: 0`) or a
 * server error. A plain 403 is a permission problem and is not retried.
 */
export function isRetryableResponse(response: Pick<Response, 'status' | 'headers'>): boolean {
	const { status, headers } = response;
	if (status === 403) { return headers.get('retry-after') !== null || headers.get('x-ratelimit-remaining') === '0'; }
	return status === 429 || status === 502 || status === 503 || status === 504;
}

/**
 * How long to wait before retry `attempt` (0-based): `Retry-After` when given, else until
 * `X-RateLimit-Reset` when the limit is used up, else 2, 4, 8, 16 seconds. At most a minute.
 */
export function retryDelayMs(response: Pick<Response, 'headers'>, attempt: number, now: number = Date.now()): number {
	const header = Number(response.headers.get('retry-after'));
	let ms = 2000 * 2 ** attempt;
	if (Number.isFinite(header) && header > 0) {
		ms = header * 1000;
	} else if (response.headers.get('x-ratelimit-remaining') === '0') {
		const reset = Number(response.headers.get('x-ratelimit-reset'));
		if (Number.isFinite(reset) && reset * 1000 > now) { ms = reset * 1000 - now; }
	}
	return Math.min(ms, MAX_RETRY_WAIT_MS);
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** A request that failed; the message never carries the token. */
export class GithubRequestError extends Error {
	constructor(message: string, readonly status?: number) { super(message); this.name = 'GithubRequestError'; }
}

function redact(text: string, token: string): string {
	return token ? text.split(token).join('[REDACTED]') : text;
}

function requestHeaders(deps: GithubDeps, accept: string, copilotApi: boolean): Record<string, string> {
	const headers: Record<string, string> = { Authorization: `Bearer ${deps.token}`, Accept: accept, 'User-Agent': USER_AGENT };
	// The Copilot API rejects the REST API's version header.
	if (!copilotApi) { headers['X-GitHub-Api-Version'] = '2022-11-28'; }
	return headers;
}

async function fetchOnce(deps: GithubDeps, url: string, path: string, headers: Record<string, string>): Promise<Response> {
	try {
		return await (deps.fetchFn ?? fetch)(url, {
			headers,
			signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS) : undefined,
		});
	} catch (error) {
		throw new GithubRequestError(`GET ${path} failed: ${redact(error instanceof Error ? error.message : String(error), deps.token)}`);
	}
}

async function request(deps: GithubDeps, path: string, accept = 'application/vnd.github+json', copilotApi = false): Promise<Response> {
	const url = `${copilotApi ? deps.copilotApiBase ?? COPILOT_API_BASE : deps.apiBase ?? GITHUB_API_BASE}${path}`;
	const headers = requestHeaders(deps, accept, copilotApi);
	for (let attempt = 0; ; attempt++) {
		const response = await fetchOnce(deps, url, path, headers);
		if (response.ok) { return response; }
		if (!isRetryableResponse(response) || attempt >= MAX_RETRIES) {
			throw new GithubRequestError(`GET ${path}: HTTP ${response.status}`, response.status);
		}
		await (deps.sleepFn ?? defaultSleep)(retryDelayMs(response, attempt));
	}
}

async function getJson(deps: GithubDeps, path: string, copilotApi = false): Promise<unknown> {
	const response = await request(deps, path, copilotApi ? 'application/json' : 'application/vnd.github+json', copilotApi);
	try {
		return await response.json();
	} catch (error) {
		throw new GithubRequestError(`GET ${path}: malformed JSON (${error instanceof Error ? error.name : 'parse error'})`);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

function num(value: unknown): number | undefined {
	if (value === null || value === undefined || value === '') { return undefined; }
	const n = Number(value);
	return Number.isFinite(n) ? n : undefined;
}

/**
 * Turns a `copilot_internal/user` response into a reading, or null when the account has no
 * metered quota. Used credits are entitlement minus remaining, the same figure the extension's
 * Billing tab shows.
 */
export function parseQuotaSnapshot(body: unknown, now: Date): CreditSnapshot | null {
	if (!isRecord(body) || !isRecord(body.quota_snapshots)) { return null; }
	const quota = body.quota_snapshots.premium_interactions;
	if (!isRecord(quota) || quota.unlimited === true) { return null; }
	const entitlement = num(quota.entitlement);
	const remaining = num(quota.quota_remaining) ?? num(quota.remaining);
	if (entitlement === undefined || entitlement <= 0 || remaining === undefined) { return null; }
	const resetDate = typeof body.quota_reset_date_utc === 'string' ? body.quota_reset_date_utc
		: typeof body.quota_reset_date === 'string' ? body.quota_reset_date : undefined;
	return {
		takenAt: now.toISOString(),
		day: toLocalDayKey(now),
		usedCredits: Math.round(Math.max(0, entitlement - remaining) * 10) / 10,
		entitlementCredits: entitlement,
		...(resetDate ? { resetDate } : {}),
	};
}

/** Reads the Copilot quota. Null when the account has no metered quota. */
export async function fetchQuotaSnapshot(deps: GithubDeps, now: Date = new Date()): Promise<CreditSnapshot | null> {
	return parseQuotaSnapshot(await getJson(deps, '/copilot_internal/user'), now);
}

export async function fetchViewerLogin(deps: GithubDeps): Promise<string> {
	const body = await getJson(deps, '/user');
	if (!isRecord(body) || typeof body.login !== 'string') { throw new GithubRequestError('GET /user: no login in the response'); }
	return body.login;
}

/** `owner/name` from an API `repository_url`; null when it is not one. */
function repoFromApiUrl(url: unknown): string | null {
	if (typeof url !== 'string') { return null; }
	const match = /\/repos\/([^/]+\/[^/]+)$/.exec(url);
	return match ? match[1] : null;
}

/** The object items of the array under `key` in one page's body; empty when there is none. */
function pageItems(body: unknown, key: string): Array<Record<string, unknown>> {
	const list = isRecord(body) ? body[key] : undefined;
	return Array.isArray(list) ? list.filter(isRecord) : [];
}

/**
 * Reads a paged listing (100 per page) until a short page or `maxPages`, mapping each item of the
 * array under `key` and keeping the ones `map` accepts.
 */
async function readPages<T>(deps: GithubDeps, pathWithQuery: string, key: string, map: (item: Record<string, unknown>) => T | null, maxPages = MAX_PAGES): Promise<T[]> {
	const out: T[] = [];
	const sep = pathWithQuery.includes('?') ? '&' : '?';
	for (let page = 1; page <= maxPages; page++) {
		const items = pageItems(await getJson(deps, `${pathWithQuery}${sep}per_page=100&page=${page}`), key);
		for (const item of items) {
			const mapped = map(item);
			if (mapped !== null) { out.push(mapped); }
		}
		if (items.length < 100) { break; }
	}
	return out;
}

/** A valid date from an API timestamp field, or null. */
function apiDate(value: unknown): Date | null {
	if (typeof value !== 'string') { return null; }
	const date = new Date(value);
	return isNaN(date.getTime()) ? null : date;
}

/** Pull requests the user opened since `sinceDay`, as `{ repo, day }`. Capped at 1,000 by the search API. */
export async function fetchAuthoredPrs(deps: GithubDeps, login: string, sinceDay: string): Promise<Array<{ repo: string; day: string }>> {
	const q = encodeURIComponent(`is:pr author:${login} created:>=${sinceDay}`);
	return readPages(deps, `/search/issues?q=${q}`, 'items', (item) => {
		const repo = repoFromApiUrl(item.repository_url);
		const created = apiDate(item.created_at);
		return repo && created ? { repo, day: toLocalDayKey(created) } : null;
	}, 10);
}

interface WorkflowInfo { id: number; path: string; state: string }

async function fetchWorkflows(deps: GithubDeps, repo: string): Promise<WorkflowInfo[]> {
	return readPages(deps, `/repos/${repo}/actions/workflows`, 'workflows', (w) =>
		typeof w.id === 'number' && typeof w.path === 'string' ? { id: w.id, path: w.path, state: typeof w.state === 'string' ? w.state : '' } : null);
}

/** Whether a workflow file gives the Copilot CLI or an agent a Copilot token: its runs bill that token's owner. */
export function workflowSpendsCopilotCredits(source: string): boolean {
	return /\bCOPILOT_GITHUB_TOKEN\b|@github\/copilot(?:@|\s|"|'|$)/m.test(source);
}

async function fetchWorkflowSource(deps: GithubDeps, repo: string, path: string): Promise<string> {
	const encoded = path.split('/').map(encodeURIComponent).join('/');
	const response = await request(deps, `/repos/${repo}/contents/${encoded}`, 'application/vnd.github.raw');
	return response.text();
}

export interface AiRun { kind: AiRunKind; workflow: string; runId: number; day: string; conclusion: string | null }

async function fetchRunsSince(deps: GithubDeps, repo: string, workflowId: number, sinceDay: string): Promise<Array<{ id: number; createdAt: Date; conclusion: string | null }>> {
	const created = encodeURIComponent(`>=${sinceDay}`);
	return readPages(deps, `/repos/${repo}/actions/workflows/${workflowId}/runs?created=${created}`, 'workflow_runs', (r) => {
		const createdAt = apiDate(r.created_at);
		return typeof r.id === 'number' && createdAt ? { id: r.id, createdAt, conclusion: typeof r.conclusion === 'string' ? r.conclusion : null } : null;
	});
}

/** One run of a workflow, as `fetchWorkflowRunsBetween` lists it. */
export interface WorkflowRunInfo {
	runId: number;
	/** UTC day the run was created. */
	day: string;
	createdAt: string;
	conclusion: string | null;
	event: string;
	title: string;
	/** The pull request the run belongs to, when GitHub links one (not for fork PRs). */
	pullRequest: number | null;
	url: string;
	/** The commit, branch and `owner/name` the run was for, to find its pull request once GitHub drops the link. */
	headSha: string;
	headBranch: string;
	headRepo: string;
}

/**
 * Every run of one workflow (by file name, e.g. `pr-risk-review.yml`) created between two UTC
 * days, inclusive, newest first.
 */
export async function fetchWorkflowRunsBetween(deps: GithubDeps, repo: string, workflowFile: string, fromDay: string, toDay: string): Promise<WorkflowRunInfo[]> {
	const created = encodeURIComponent(`${fromDay}..${toDay}`);
	return readPages(deps, `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?created=${created}`, 'workflow_runs', (r) => {
		const createdAt = apiDate(r.created_at);
		if (typeof r.id !== 'number' || !createdAt) { return null; }
		const pulls = Array.isArray(r.pull_requests) ? r.pull_requests.filter(isRecord) : [];
		return {
			runId: r.id,
			day: createdAt.toISOString().slice(0, 10),
			createdAt: createdAt.toISOString(),
			conclusion: typeof r.conclusion === 'string' ? r.conclusion : null,
			event: typeof r.event === 'string' ? r.event : '',
			title: typeof r.display_title === 'string' ? r.display_title : '',
			pullRequest: pulls.length > 0 && typeof pulls[0].number === 'number' ? pulls[0].number : null,
			url: typeof r.html_url === 'string' ? r.html_url : '',
			headSha: str(r.head_sha),
			headBranch: str(r.head_branch),
			headRepo: isRecord(r.head_repository) ? str(r.head_repository.full_name) : '',
		};
	});
}

/** File names of the repository's active workflows that spend Copilot credits, plus `extraWorkflows`. */
async function detectOwnSpenders(deps: GithubDeps, repo: string, workflows: readonly WorkflowInfo[], extraWorkflows: readonly string[]): Promise<Set<string>> {
	const spenders = new Set(extraWorkflows);
	const candidates = workflows.filter(w => w.path.startsWith('.github/workflows/') && w.state === 'active' && !spenders.has(workflowFileName(w.path)));
	for (const w of candidates) {
		try {
			if (workflowSpendsCopilotCredits(await fetchWorkflowSource(deps, repo, w.path))) { spenders.add(workflowFileName(w.path)); }
		} catch { /* a file that cannot be read (removed, renamed) is simply not counted */ }
	}
	return spenders;
}

/**
 * Every AI run in a repository since `sinceDay` (a local day). The `created` filter is in UTC, so
 * runs from the evening before `sinceDay` can come back; the caller drops days before its window.
 */
export async function fetchRepoAiRuns(deps: GithubDeps, repo: string, sinceDay: string, extraWorkflows: readonly string[] = []): Promise<AiRun[]> {
	const workflows = await fetchWorkflows(deps, repo);
	const ownSpenders = await detectOwnSpenders(deps, repo, workflows, extraWorkflows);
	const runs: AiRun[] = [];
	for (const w of workflows) {
		const kind = classifyAiWorkflow(w.path, [...ownSpenders]);
		if (!kind) { continue; }
		for (const run of await fetchRunsSince(deps, repo, w.id, sinceDay)) {
			// Skipped runs never reached a job that could spend anything.
			if (run.conclusion === 'skipped') { continue; }
			runs.push({ kind, workflow: workflowFileName(w.path), runId: run.id, day: toLocalDayKey(run.createdAt), conclusion: run.conclusion });
		}
	}
	return runs;
}

/** Folds PRs, runs and agent-session credits into per-day activity for one repository, for days on or after `sinceDay`. */
export function buildRepoDays(repo: string, prs: ReadonlyArray<{ repo: string; day: string }>, runs: readonly AiRun[], sinceDay: string, agentCredits: readonly AgentCredit[] = []): Record<string, RepoDayActivity> {
	const days: Record<string, RepoDayActivity> = {};
	const day = (key: string): RepoDayActivity => {
		if (!Object.hasOwn(days, key)) { days[key] = { prs: 0, runs: {} }; }
		return days[key];
	};
	for (const pr of prs) {
		if (pr.repo === repo && pr.day >= sinceDay) { day(pr.day).prs += 1; }
	}
	for (const run of runs) {
		if (run.day >= sinceDay && (AI_RUN_KINDS as readonly string[]).includes(run.kind)) { addRun(day(run.day), run); }
	}
	addAgentCredits(day, agentCredits.filter(c => c.day >= sinceDay && c.credits > 0));
	return days;
}

/** Sums agent-session credits into each day's `credits` by kind, rounded once at the end. */
function addAgentCredits(day: (key: string) => RepoDayActivity, agentCredits: readonly AgentCredit[]): void {
	const touched = new Set<Partial<Record<AiRunKind, number>>>();
	for (const credit of agentCredits) {
		const activity = day(credit.day);
		const credits = activity.credits ?? {};
		credits[credit.kind] = (credits[credit.kind] ?? 0) + credit.credits;
		activity.credits = credits;
		touched.add(credits);
	}
	for (const credits of touched) {
		for (const kind of Object.keys(credits) as AiRunKind[]) { credits[kind] = Math.round((credits[kind] ?? 0) * 10) / 10; }
	}
}

function addRun(activity: RepoDayActivity, run: AiRun): void {
	activity.runs[run.kind] = (activity.runs[run.kind] ?? 0) + 1;
	if (run.kind !== 'workflow') { return; }
	const workflows = activity.workflows ?? {};
	workflows[run.workflow] = (Object.hasOwn(workflows, run.workflow) ? workflows[run.workflow] : 0) + 1;
	activity.workflows = workflows;
}

/** The jobs of a run that have a log: of its latest attempt, or of every attempt. */
async function fetchRunJobs(deps: GithubDeps, repo: string, runId: number, allAttempts: boolean): Promise<Array<{ id: number; attemptKey: string }>> {
	const filter = allAttempts ? 'filter=all&' : '';
	const body = await getJson(deps, `/repos/${repo}/actions/runs/${runId}/jobs?${filter}per_page=100`);
	return pageItems(body, 'jobs').flatMap((job) => {
		// A skipped job ran nothing and has no log to read.
		if (typeof job.id !== 'number' || job.conclusion === 'skipped') { return []; }
		// A "re-run failed jobs" lists the jobs it did not run again under the new attempt too, with
		// their original start time, so those count once.
		const attemptKey = typeof job.started_at === 'string' ? `${str(job.name)} ${job.started_at}` : String(job.id);
		return [{ id: job.id, attemptKey }];
	});
}

async function fetchJobLog(deps: GithubDeps, repo: string, jobId: number): Promise<string> {
	// Redirects to a short-lived storage URL; fetch drops the Authorization header on the way.
	return (await request(deps, `/repos/${repo}/actions/jobs/${jobId}/logs`, 'application/vnd.github+json')).text();
}

/**
 * Reads the `Copilot usage:` block from a run's job logs: the one an AI security scan prints, and
 * the same block this repository's own AI workflows print (pr-risk-review, through
 * `.github/workflows/scripts/copilot-usage-block.mjs`). Null when the run has no such block (still
 * running, failed before the model ran, made before the workflow reported usage, or a log format
 * this does not recognize).
 */
export async function fetchAiScanUsage(deps: GithubDeps, repo: string, run: Pick<AiRun, 'runId' | 'day'>): Promise<AiScanRecord | null> {
	let log = '';
	for (const job of await fetchRunJobs(deps, repo, run.runId, false)) {
		log += await fetchJobLog(deps, repo, job.id);
		log += '\n';
	}
	const usage = parseAiScanUsage(log);
	return usage ? { repo, runId: run.runId, day: run.day, ...usage } : null;
}

/** `fetchAiScanUsage` under a name that fits any workflow run that prints the usage block. */
export const fetchRunCopilotUsage = fetchAiScanUsage;

type ParsedUsage = NonNullable<ReturnType<typeof parseAiScanUsage>>;

function addUsage(total: ParsedUsage, next: ParsedUsage): ParsedUsage {
	const stages = { ...total.stages };
	for (const [name, credits] of Object.entries(next.stages)) { stages[name] = (stages[name] ?? 0) + credits; }
	return {
		credits: total.credits + next.credits,
		inputTokens: total.inputTokens + next.inputTokens,
		outputTokens: total.outputTokens + next.outputTokens,
		cacheReadTokens: total.cacheReadTokens + next.cacheReadTokens,
		cacheWriteTokens: total.cacheWriteTokens + next.cacheWriteTokens,
		stages,
	};
}

/** What a run spent over all its attempts: each attempt's usage block is billed. */
export async function fetchRunCopilotUsageAllAttempts(deps: GithubDeps, repo: string, run: Pick<AiRun, 'runId' | 'day'>): Promise<AiScanRecord | null> {
	const jobs = new Map((await fetchRunJobs(deps, repo, run.runId, true)).map(job => [job.attemptKey, job.id]));
	let total: ParsedUsage | null = null;
	for (const jobId of jobs.values()) {
		const usage = parseAiScanUsage(await fetchJobLog(deps, repo, jobId));
		if (usage) { total = total ? addUsage(total, usage) : usage; }
	}
	return total ? { repo, runId: run.runId, day: run.day, ...total } : null;
}

/** A pull request as the pulls listing reports it. */
export interface UpdatedPull {
	/** Database id, which the Copilot API's session listing takes. */
	id: number;
	number: number;
	createdAt: string;
	headSha: string;
	headBranch: string;
	headRepo: string;
}

function updatedPull(pr: Record<string, unknown>, id: number): UpdatedPull {
	const head = isRecord(pr.head) ? pr.head : {};
	return {
		id,
		number: typeof pr.number === 'number' ? pr.number : 0,
		createdAt: str(pr.created_at),
		headSha: str(head.sha),
		headBranch: str(head.ref),
		headRepo: isRecord(head.repo) ? str(head.repo.full_name) : '',
	};
}

/** Pull requests updated since `since`, newest update first. */
export async function fetchUpdatedPulls(deps: GithubDeps, repo: string, since: Date): Promise<UpdatedPull[]> {
	const pulls: UpdatedPull[] = [];
	for (let page = 1; page <= MAX_PAGES; page++) {
		const body = await getJson(deps, `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`);
		const items = Array.isArray(body) ? body.filter(isRecord) : [];
		for (const pr of items) {
			const updated = apiDate(pr.updated_at);
			if (!updated || updated < since) { return pulls; }
			if (typeof pr.id === 'number') { pulls.push(updatedPull(pr, pr.id)); }
		}
		if (items.length < 100) { break; }
	}
	return pulls;
}

/** The kind of AI run an agent session is, from the fields the Copilot API reports for it. */
export function agentSessionKind(session: { agent_slug?: unknown; event_type?: unknown }): AiRunKind {
	if (session.agent_slug === 'copilot-pr-reviews' || session.event_type === 'review-request') { return 'codeReview'; }
	if (typeof session.event_type === 'string' && session.event_type.startsWith('code_scanning')) { return 'securityAgent'; }
	if (session.agent_slug === 'copilot-swe-agent') { return 'cloudAgent'; }
	return 'otherAgent';
}

interface AgentSessionRef { id: string; taskId: string; createdAt: Date; kind: AiRunKind }

/** Sessions the listing returns when it ignores `page_size`: a shorter page is the last one. */
const AGENT_SESSIONS_DEFAULT_PAGE = 20;

/**
 * Every agent session of a pull request. The listing returns only 20 unless asked for more, and
 * pages with `page_number`. The largest page it honours is not documented, so reading stops at a
 * page that is short of the default or adds no session, rather than one short of `page_size`.
 */
async function fetchPullSessionItems(deps: GithubDeps, pullId: number): Promise<Array<Record<string, unknown>>> {
	const sessions = new Map<unknown, Record<string, unknown>>();
	for (let page = 1; page <= MAX_PAGES; page++) {
		const items = pageItems(await getJson(deps, `/agents/sessions/resource/pull/${pullId}?page_size=100&page_number=${page}`, true), 'sessions');
		const before = sessions.size;
		for (const item of items) { sessions.set(item.id, item); }
		if (items.length < AGENT_SESSIONS_DEFAULT_PAGE || sessions.size === before) { break; }
	}
	return [...sessions.values()];
}

async function fetchPullAgentSessions(deps: GithubDeps, pullId: number): Promise<AgentSessionRef[]> {
	return (await fetchPullSessionItems(deps, pullId)).flatMap((s): AgentSessionRef[] => {
		const createdAt = apiDate(s.created_at);
		return typeof s.id === 'string' && typeof s.task_id === 'string' && s.task_id && createdAt
			? [{ id: s.id, taskId: s.task_id, createdAt, kind: agentSessionKind(s) }]
			: [];
	});
}

const NANO_CREDITS_PER_CREDIT = 1e9;

/**
 * AI Credits per session id from one agent task. The API reports `usage.amount` (also seen as
 * `usage.credits`) in billionths of a credit; a session billed in premium requests, or with no
 * usage yet, is left out.
 */
export function parseTaskSessionCredits(body: unknown): Map<string, number> {
	const credits = new Map<string, number>();
	const sessions = isRecord(body) && Array.isArray(body.sessions) ? body.sessions.filter(isRecord) : [];
	for (const session of sessions) {
		const usage = session.usage;
		if (typeof session.id !== 'string' || !isRecord(usage) || usage.type !== 'ai_credits') { continue; }
		const amount = num(usage.amount) ?? num(usage.credits);
		if (amount !== undefined && amount > 0) { credits.set(session.id, amount / NANO_CREDITS_PER_CREDIT); }
	}
	return credits;
}

/** Runs `fn` over `items`, `limit` at a time; the Copilot API pushes back on bursts. */
export async function forEachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) { await fn(items[next++]); }
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Credits GitHub reported for one agent session. */
export interface AgentCredit { kind: AiRunKind; day: string; credits: number }

/** How many pull requests and tasks are read at the same time. */
const AGENT_CONCURRENCY = 3;

/** One agent session on a pull request; `credits` is null when the API reports none for it. */
export interface PullAgentSession { pullNumber: number; kind: AiRunKind; createdAt: Date; credits: number | null }

export interface PullSessionOptions {
	/** Only these kinds; others are not priced. All kinds when left out. */
	kinds?: readonly AiRunKind[];
	/** Called for a pull request or task that cannot be read, to carry on without it. Without it the error is thrown. */
	onError?: (what: string, error: GithubRequestError) => void;
}

/** `fn`, with a failed read handed to `onError` when there is one. */
async function tolerate(what: string, options: PullSessionOptions, fn: () => Promise<void>): Promise<void> {
	try {
		await fn();
	} catch (error) {
		if (!options.onError || !(error instanceof GithubRequestError)) { throw error; }
		options.onError(what, error);
	}
}

/** The agent sessions started on or after `since` on the given pull requests, each with what its task says it cost. */
export async function fetchPullSessionCredits(deps: GithubDeps, pulls: readonly Pick<UpdatedPull, 'id' | 'number'>[], since: Date, options: PullSessionOptions = {}): Promise<PullAgentSession[]> {
	const sessions: Array<AgentSessionRef & { pullNumber: number }> = [];
	await forEachLimited(pulls, AGENT_CONCURRENCY, (pull) => tolerate(`pull request #${pull.number}`, options, async () => {
		for (const s of await fetchPullAgentSessions(deps, pull.id)) {
			if (s.createdAt >= since && (!options.kinds || options.kinds.includes(s.kind))) { sessions.push({ ...s, pullNumber: pull.number }); }
		}
	}));
	const usage = new Map<string, number>();
	await forEachLimited([...new Set(sessions.map(s => s.taskId))], AGENT_CONCURRENCY, (taskId) => tolerate(`agent task ${taskId}`, options, async () => {
		for (const [id, credits] of parseTaskSessionCredits(await getJson(deps, `/agents/tasks/${encodeURIComponent(taskId)}`, true))) { usage.set(id, credits); }
	}));
	return sessions.map(s => ({ pullNumber: s.pullNumber, kind: s.kind, createdAt: s.createdAt, credits: usage.get(s.id) ?? null }));
}

/**
 * Exact credits of the agent sessions started on or after `sinceDay` (a local day) on the
 * repository's pull requests: every pull request updated since then, its sessions, and each
 * session's usage from its task. Sessions the API reports no AI Credits for are left out.
 */
export async function fetchRepoAgentCredits(deps: GithubDeps, repo: string, sinceDay: string): Promise<AgentCredit[]> {
	const since = new Date(`${sinceDay}T00:00:00`);
	const sessions = await fetchPullSessionCredits(deps, await fetchUpdatedPulls(deps, repo, since), since);
	return sessions.flatMap((s): AgentCredit[] => (s.credits ? [{ kind: s.kind, day: toLocalDayKey(s.createdAt), credits: s.credits }] : []));
}
