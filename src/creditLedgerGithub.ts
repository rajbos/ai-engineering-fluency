/**
 * GitHub reads for the AI Credit gap ledger (creditLedger.ts): the Copilot quota, the user's
 * pull requests, and the runs of AI-Credit-consuming workflows per repository.
 *
 * Every request goes to the GitHub REST API with the caller's token; nothing is written to
 * GitHub. `fetchFn` is injected so tests never reach the network.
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
const USER_AGENT = 'ai-engineering-fluency';
const DEFAULT_TIMEOUT_MS = 30_000;
/** Pages of 100 read per listing at most, so one busy repository cannot run the command for ages. */
const MAX_PAGES = 20;

export interface GithubDeps {
	token: string;
	fetchFn?: typeof fetch;
	apiBase?: string;
	timeoutMs?: number;
}

/** A request that failed; the message never carries the token. */
export class GithubRequestError extends Error {
	constructor(message: string, readonly status?: number) { super(message); this.name = 'GithubRequestError'; }
}

function redact(text: string, token: string): string {
	return token ? text.split(token).join('[REDACTED]') : text;
}

async function request(deps: GithubDeps, path: string, accept = 'application/vnd.github+json'): Promise<Response> {
	const fetchFn = deps.fetchFn ?? fetch;
	const url = `${deps.apiBase ?? GITHUB_API_BASE}${path}`;
	let response: Response;
	try {
		response = await fetchFn(url, {
			headers: { Authorization: `Bearer ${deps.token}`, Accept: accept, 'User-Agent': USER_AGENT, 'X-GitHub-Api-Version': '2022-11-28' },
			signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS) : undefined,
		});
	} catch (error) {
		throw new GithubRequestError(`GET ${path} failed: ${redact(error instanceof Error ? error.message : String(error), deps.token)}`);
	}
	if (!response.ok) {
		throw new GithubRequestError(`GET ${path}: HTTP ${response.status}`, response.status);
	}
	return response;
}

async function getJson(deps: GithubDeps, path: string): Promise<unknown> {
	const response = await request(deps, path);
	try {
		return await response.json();
	} catch (error) {
		throw new GithubRequestError(`GET ${path}: malformed JSON (${error instanceof Error ? error.name : 'parse error'})`);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/** Folds PRs and runs into per-day activity for one repository, for days on or after `sinceDay`. */
export function buildRepoDays(repo: string, prs: ReadonlyArray<{ repo: string; day: string }>, runs: readonly AiRun[], sinceDay: string): Record<string, RepoDayActivity> {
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
	return days;
}

function addRun(activity: RepoDayActivity, run: AiRun): void {
	activity.runs[run.kind] = (activity.runs[run.kind] ?? 0) + 1;
	if (run.kind !== 'workflow') { return; }
	const workflows = activity.workflows ?? {};
	workflows[run.workflow] = (Object.hasOwn(workflows, run.workflow) ? workflows[run.workflow] : 0) + 1;
	activity.workflows = workflows;
}

/**
 * Reads the usage block from an AI security scan run's job logs. Null when the run has no such
 * block (still running, failed before the scan, or a log format this does not recognize).
 */
export async function fetchAiScanUsage(deps: GithubDeps, repo: string, run: Pick<AiRun, 'runId' | 'day'>): Promise<AiScanRecord | null> {
	const body = await getJson(deps, `/repos/${repo}/actions/runs/${run.runId}/jobs?per_page=100`);
	const jobs = isRecord(body) && Array.isArray(body.jobs) ? body.jobs : [];
	let log = '';
	for (const job of jobs) {
		if (!isRecord(job) || typeof job.id !== 'number') { continue; }
		// Redirects to a short-lived storage URL; fetch drops the Authorization header on the way.
		log += await (await request(deps, `/repos/${repo}/actions/jobs/${job.id}/logs`, 'application/vnd.github+json')).text();
		log += '\n';
	}
	const usage = parseAiScanUsage(log);
	return usage ? { repo, runId: run.runId, day: run.day, ...usage } : null;
}
