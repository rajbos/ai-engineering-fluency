/**
 * Monthly AI Credit report for Copilot code review and this repository's own AI workflows.
 * Bundled by ai-workflow-credits.js with esbuild, so it runs the shared GitHub reader in
 * src/creditLedgerGithub.ts (listing, retries, usage-block and session parsing) instead of a copy.
 *
 * Read-only: GET requests to the GitHub REST API with the caller's token, nothing written.
 */
import {
	fetchPullSessionCredits,
	fetchRunCopilotUsageAllAttempts,
	fetchUpdatedPulls,
	fetchWorkflowRunsBetween,
	forEachLimited,
	GithubRequestError,
	type GithubDeps,
	type UpdatedPull,
	type WorkflowRunInfo,
} from '../../../src/creditLedgerGithub';
import { buildOverview, formatOverview, type Activity } from './overview';

/**
 * Workflows that run an AI model with the repository owner's Copilot token and print their usage
 * block (.github/workflows/scripts/copilot-usage-block.mjs). To add one, make its job run that
 * script after the model step, then add its file name here.
 */
export const DEFAULT_WORKFLOWS: readonly string[] = ['pr-risk-review.yml', 'mutation-benchmark.yml', 'skills-eval.yml'];

/** Runs read at the same time; GitHub's secondary rate limits push back on bursts. */
const CONCURRENCY = 3;

export interface Options {
	repo: string;
	month: string;
	workflows: string[];
	top: number;
	json: boolean;
	/** Also report Copilot code review on the repository's pull requests. */
	codeReview: boolean;
}

/** The source name of Copilot code review in the overview. */
const CODE_REVIEW = 'code review';

/** One Copilot code review session on a pull request. */
export interface Review { day: string; pullRequest: number; credits: number | null }

export interface Report {
	runs: RunUsage[];
	workflows: WorkflowReport[];
	reviews: Review[];
	/** Pull requests and agent tasks that could not be read, so their reviews are missing. */
	unreadReviews: string[];
}

export interface RunUsage extends WorkflowRunInfo {
	workflow: string;
	/** Null when the run's log has no usage block. */
	credits: number | null;
	stages: Record<string, number>;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** Why the log could not be read (e.g. `HTTP 410` for an expired log). */
	error?: string;
}

export interface WorkflowReport {
	workflow: string;
	runs: number;
	reported: number;
	withoutUsage: number;
	unreadable: number;
	inProgress: number;
	totalCredits: number;
	averageCredits: number | null;
}

/** `YYYY-MM` to its first and last UTC day. */
export function monthRange(month: string): { from: string; to: string } {
	const match = /^(\d{4})-(\d{2})$/.exec(month);
	if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) { throw new Error(`--month must be YYYY-MM, got "${month}"`); }
	const last = new Date(Date.UTC(Number(match[1]), Number(match[2]), 0)).getUTCDate();
	return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6;

export function summarize(workflow: string, runs: readonly RunUsage[]): WorkflowReport {
	const reported = runs.filter(r => r.credits !== null);
	const total = reported.reduce((sum, r) => sum + (r.credits ?? 0), 0);
	return {
		workflow,
		runs: runs.length,
		reported: reported.length,
		withoutUsage: runs.filter(r => r.credits === null && !r.error && r.conclusion !== null).length,
		unreadable: runs.filter(r => r.error).length,
		inProgress: runs.filter(r => r.credits === null && !r.error && r.conclusion === null).length,
		totalCredits: round(total),
		averageCredits: reported.length > 0 ? round(total / reported.length) : null,
	};
}

async function readRunUsage(deps: GithubDeps, repo: string, workflow: string, run: WorkflowRunInfo): Promise<RunUsage> {
	const base: RunUsage = { ...run, workflow, credits: null, stages: {}, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
	// A run still in progress has not printed its usage yet.
	if (run.conclusion === null) { return base; }
	try {
		const usage = await fetchRunCopilotUsageAllAttempts(deps, repo, { runId: run.runId, day: run.day });
		if (!usage) { return base; }
		return {
			...base,
			credits: usage.credits,
			stages: usage.stages,
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			cacheReadTokens: usage.cacheReadTokens,
			cacheWriteTokens: usage.cacheWriteTokens,
		};
	} catch (error) {
		if (error instanceof GithubRequestError && error.status !== undefined) { return { ...base, error: `HTTP ${error.status}` }; }
		throw error;
	}
}

/** The month's UTC days up to today: listing day by day stays under GitHub's 1,000 results per filtered listing. */
export function daysToList(month: string, today: string): string[] {
	const { from, to } = monthRange(month);
	const days: string[] = [];
	for (let n = 1; n <= Number(to.slice(8)); n++) {
		const day = `${from.slice(0, 8)}${String(n).padStart(2, '0')}`;
		if (day <= today) { days.push(day); }
	}
	return days;
}

/**
 * The pull request a run was for. GitHub drops the run's own link once the pull request closes, so
 * fall back to the head commit, then, for pull request events, to the newest one on that branch.
 */
export function attributePullRequest(run: WorkflowRunInfo, pulls: readonly UpdatedPull[]): number | null {
	if (run.pullRequest !== null) { return run.pullRequest; }
	const bySha = pulls.find(p => p.headSha === run.headSha);
	if (bySha) { return bySha.number; }
	if (!run.event.startsWith('pull_request')) { return null; }
	const onBranch = pulls
		.filter(p => p.headRepo === run.headRepo && p.headBranch === run.headBranch && p.createdAt.slice(0, 10) <= run.day)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	return onBranch[0]?.number ?? null;
}

async function collectWorkflow(deps: GithubDeps, options: Options, workflow: string, pulls: readonly UpdatedPull[], log: (line: string) => void): Promise<RunUsage[]> {
	const listed: WorkflowRunInfo[] = [];
	for (const day of daysToList(options.month, new Date().toISOString().slice(0, 10))) {
		listed.push(...await fetchWorkflowRunsBetween(deps, options.repo, workflow, day, day));
	}
	log(`${workflow}: reading ${listed.length} run log(s)...`);
	const usages: RunUsage[] = [];
	await forEachLimited(listed, CONCURRENCY, async (run) => {
		usages.push(await readRunUsage(deps, options.repo, workflow, { ...run, pullRequest: attributePullRequest(run, pulls) }));
	});
	return usages.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function collectReviews(deps: GithubDeps, options: Options, pulls: readonly UpdatedPull[], log: (line: string) => void): Promise<Pick<Report, 'reviews' | 'unreadReviews'>> {
	if (!options.codeReview) { return { reviews: [], unreadReviews: [] }; }
	const { from, to } = monthRange(options.month);
	log(`code review: reading the agent sessions of ${pulls.length} pull request(s)...`);
	const unreadReviews: string[] = [];
	const sessions = await fetchPullSessionCredits(deps, pulls, new Date(`${from}T00:00:00Z`), {
		kinds: ['codeReview'],
		onError: (what, error) => unreadReviews.push(`${what} (${error.status === undefined ? 'no response' : `HTTP ${error.status}`})`),
	});
	const reviews = sessions
		.map(s => ({ day: s.createdAt.toISOString().slice(0, 10), pullRequest: s.pullNumber, credits: s.credits }))
		.filter(r => r.day <= to);
	return { reviews, unreadReviews };
}

export async function collect(deps: GithubDeps, options: Options, log: (line: string) => void = () => {}): Promise<Report> {
	const { from } = monthRange(options.month);
	// A pull request with a run in the month was updated on or after its first day.
	const pulls = await fetchUpdatedPulls(deps, options.repo, new Date(`${from}T00:00:00Z`));
	const runs: RunUsage[] = [];
	const workflows: WorkflowReport[] = [];
	for (const workflow of options.workflows) {
		const usages = await collectWorkflow(deps, options, workflow, pulls, log);
		runs.push(...usages);
		workflows.push(summarize(workflow, usages));
	}
	return { runs, workflows, ...await collectReviews(deps, options, pulls, log) };
}

/** Code review sessions and the runs that reached a job, as one list for the overview. */
function activities(report: Report): Activity[] {
	return [
		...report.reviews.map(r => ({ source: CODE_REVIEW, ...r })),
		...report.runs.filter(r => r.conclusion !== 'skipped').map(r => ({ source: r.workflow.replace(/\.ya?ml$/, ''), day: r.day, pullRequest: r.pullRequest, credits: r.credits })),
	];
}

const fmt = (n: number): string => n.toFixed(2);

/** The model stages of a run, most expensive first: `claude-opus-5.5:high 12.00`. */
function stagesText(stages: Record<string, number>): string {
	return Object.entries(stages).sort((a, b) => b[1] - a[1]).map(([name, credits]) => `${name} ${fmt(credits)}`).join(', ');
}

function runLine(r: RunUsage): string {
	const pr = r.pullRequest !== null ? `PR #${r.pullRequest}` : r.event;
	return `  ${r.day}  run ${r.runId}  ${pr.padEnd(9)}  ${fmt(r.credits ?? 0).padStart(9)} AIC  ${stagesText(r.stages)}  ${r.url}`;
}

export function formatText(options: Options, result: Report): string {
	const { from, to } = monthRange(options.month);
	const lines = [`AI Credits in ${options.repo}, ${from} to ${to} (UTC days, exact values GitHub or the run reported)`, ''];
	lines.push(...formatOverview(buildOverview(activities(result), options.month)));
	if (result.unreadReviews.length > 0) { lines.push(`Code review could not be read for: ${result.unreadReviews.join(', ')}. Not counted.`, ''); }
	for (const w of result.workflows) {
		lines.push(`${w.workflow}: ${w.runs} run(s), ${w.reported} with a usage block`);
		if (w.reported > 0) {
			lines.push(`  total ${fmt(w.totalCredits)} AIC, average ${fmt(w.averageCredits ?? 0)} AIC per reported run`);
		}
		if (w.withoutUsage > 0) {
			lines.push(`  ${w.withoutUsage} run(s) have no usage block: made before the workflow reported usage, skipped by its gate, or ended before the model ran. Not counted.`);
		}
		if (w.inProgress > 0) { lines.push(`  ${w.inProgress} run(s) still in progress: not counted.`); }
		if (w.unreadable > 0) {
			const errors = result.runs.filter(r => r.workflow === w.workflow && r.error).map(r => `${r.runId} (${r.error})`);
			lines.push(`  ${w.unreadable} run log(s) could not be read: ${errors.join(', ')}. Not counted.`);
		}
		lines.push('');
	}
	const reported = result.runs.filter(r => r.credits !== null);
	const total = reported.reduce((sum, r) => sum + (r.credits ?? 0), 0);
	if (result.workflows.length > 1) {
		lines.push(`All workflows (without code review): ${fmt(total)} AIC over ${reported.length} reported run(s)${reported.length > 0 ? `, average ${fmt(total / reported.length)}` : ''}`, '');
	}
	if (reported.length === 0) {
		lines.push('No run in this month printed a usage block, so there is nothing to total yet.');
		return lines.join('\n');
	}
	const top = [...reported].sort((a, b) => (b.credits ?? 0) - (a.credits ?? 0)).slice(0, options.top);
	lines.push(`Most expensive ${top.length} run(s):`, ...top.map(runLine), '');
	lines.push('Every reported run, newest first:', ...reported.map(r => `${runLine(r)}  [${r.workflow}]`));
	return lines.join('\n');
}

export async function run(deps: GithubDeps, options: Options): Promise<string> {
	const result = await collect(deps, options, line => process.stderr.write(`${line}\n`));
	return options.json ? JSON.stringify({ repo: options.repo, month: options.month, overview: buildOverview(activities(result), options.month), ...result }, null, 2) : formatText(options, result);
}
