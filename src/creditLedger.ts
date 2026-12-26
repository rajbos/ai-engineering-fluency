/**
 * The AI Credit gap ledger: a day-by-day record of what the Copilot quota API says was spent
 * against what this machine's session logs account for, next to the activity on GitHub that
 * spends AI Credits where no local log sees it (Copilot code review, the code-scanning AI
 * agents, the cloud agent, and workflows that run the Copilot CLI with the user's token).
 *
 * Why a ledger: the quota API reports one running total for the billing month and nothing else.
 * It has no per-product, per-repository or per-day breakdown, and for a seat licensed through an
 * organization the user billing endpoints do not exist at all. The only way to learn what the
 * untracked part is made of is to record the total over time and set each day's increase beside
 * what ran that day.
 *
 * This module is the pure half: the stored shape, merging, and the per-day rows. Fetching is in
 * creditLedgerGithub.ts; reading and writing the file is the CLI's (`credit-ledger` command).
 *
 * Days are local calendar days (YYYY-MM-DD), the same keys session logs are attributed with.
 */
import type { DailyRollupEntry } from './types';
import type { DailyExactUsage } from './cliUsageRecords';

/** File name inside the per-user data folder (`~/.ai-engineering-fluency/`). */
export const CREDIT_LEDGER_FILE = 'credit-ledger.json';
export const CREDIT_LEDGER_VERSION = 1;

const NANO_AIU_PER_CREDIT = 1e9;
const CREDITS_PER_DOLLAR = 100;

/** One reading of the quota API. */
export interface CreditSnapshot {
	/** ISO timestamp of the reading. */
	takenAt: string;
	/** Local day of the reading. */
	day: string;
	/** AI Credits used so far this billing month (entitlement minus remaining). */
	usedCredits: number;
	entitlementCredits: number;
	/** ISO date the quota resets, when the API reports it. */
	resetDate?: string;
}

/**
 * What kind of AI-Credit-consuming run a workflow is.
 * `workflow` is a repository's own workflow the user named with `--workflow`.
 */
export const AI_RUN_KINDS = ['codeReview', 'securityAgent', 'aiScan', 'codeQuality', 'cloudAgent', 'otherAgent', 'workflow'] as const;
export type AiRunKind = typeof AI_RUN_KINDS[number];

/** One repository's activity on one day. */
export interface RepoDayActivity {
	/** Pull requests the user opened that day. */
	prs: number;
	runs: Partial<Record<AiRunKind, number>>;
	/** Runs of user-named workflows, by workflow file name (the breakdown of `runs.workflow`). */
	workflows?: Record<string, number>;
	/**
	 * AI Credits GitHub's agent tasks API reports for the agent sessions started that day on the
	 * repository's pull requests (Copilot code review, above all), by kind. Exact billing figures.
	 */
	credits?: Partial<Record<AiRunKind, number>>;
}

export interface LedgerDay {
	/** AI Credits this machine's session logs record for the day (exact billing data only). */
	localCredits?: number;
	repos: Record<string, RepoDayActivity>;
}

/** Usage one AI security scan run printed in its own log. */
export interface AiScanUsage {
	credits: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** AI Credits per scan stage (e.g. `llm-scan:opus-5.5-high`). */
	stages: Record<string, number>;
}

export interface AiScanRecord extends AiScanUsage {
	repo: string;
	runId: number;
	day: string;
}

export interface CreditLedger {
	version: typeof CREDIT_LEDGER_VERSION;
	snapshots: CreditSnapshot[];
	days: Record<string, LedgerDay>;
	/** AI security scan runs whose usage was read from their log, keyed `owner/name#runId`. */
	aiScans: Record<string, AiScanRecord>;
}

export function emptyCreditLedger(): CreditLedger {
	return { version: CREDIT_LEDGER_VERSION, snapshots: [], days: {}, aiScans: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses a stored ledger. Returns null for anything that is not one, so the caller can refuse to
 * overwrite a file it does not understand: the snapshots in it cannot be fetched again.
 */
export function parseCreditLedger(text: string): CreditLedger | null {
	let parsed: unknown;
	try { parsed = JSON.parse(text); } catch { return null; }
	if (!isRecord(parsed) || parsed.version !== CREDIT_LEDGER_VERSION) { return null; }
	if (!Array.isArray(parsed.snapshots) || !isRecord(parsed.days) || !isRecord(parsed.aiScans)) { return null; }
	const snapshotsOk = parsed.snapshots.every(s => isRecord(s) && typeof s.takenAt === 'string' && typeof s.day === 'string' && DAY_KEY.test(s.day)
		&& typeof s.usedCredits === 'number' && Number.isFinite(s.usedCredits) && typeof s.entitlementCredits === 'number');
	const daysOk = Object.entries(parsed.days).every(([day, value]) => DAY_KEY.test(day) && isRecord(value) && isRecord(value.repos)
		&& Object.values(value.repos).every(isRecord));
	if (!snapshotsOk || !daysOk) { return null; }
	const ledger = parsed as unknown as CreditLedger;
	for (const day of Object.values(ledger.days)) {
		for (const activity of Object.values(day.repos)) { dropInvalidCredits(activity); }
	}
	return ledger;
}

/**
 * Keeps only known kinds with a finite, non-negative amount in an activity's `credits` (older
 * ledgers have none). A hand-edited value is dropped rather than refusing the whole file, which
 * holds readings that cannot be fetched again.
 */
function dropInvalidCredits(activity: RepoDayActivity): void {
	const raw: unknown = activity.credits;
	if (raw === undefined) { return; }
	const clean: Partial<Record<AiRunKind, number>> = {};
	if (isRecord(raw)) {
		for (const kind of AI_RUN_KINDS) {
			const value = raw[kind];
			if (typeof value === 'number' && Number.isFinite(value) && value >= 0) { clean[kind] = value; }
		}
	}
	if (Object.keys(clean).length > 0) { activity.credits = clean; } else { delete activity.credits; }
}

/**
 * Adds a reading. A run of readings with the same total keeps only its first and last, so a
 * frequently scheduled run does not grow the file while nothing is being spent.
 */
export function addSnapshot(ledger: CreditLedger, snapshot: CreditSnapshot): void {
	const s = ledger.snapshots;
	const flat = (a: CreditSnapshot, b: CreditSnapshot): boolean => a.usedCredits === b.usedCredits && a.entitlementCredits === b.entitlementCredits;
	if (s.length >= 2 && flat(s[s.length - 1], snapshot) && flat(s[s.length - 2], snapshot)) {
		s[s.length - 1] = snapshot;
	} else {
		s.push(snapshot);
	}
	s.sort((a, b) => a.takenAt.localeCompare(b.takenAt));
}

/** The built-in GitHub workflows that spend AI Credits, by the `path` the Actions API reports. */
const DYNAMIC_WORKFLOW_KINDS: ReadonlyArray<[RegExp, AiRunKind]> = [
	[/^dynamic\/agents\/copilot-pull-request-reviewer$/, 'codeReview'],
	[/^dynamic\/copilot-pull-request-reviewer\//, 'codeReview'],
	[/^dynamic\/agents\/github-advanced-security$/, 'securityAgent'],
	[/^dynamic\/github-code-scanning\/ai-scan$/, 'aiScan'],
	[/^dynamic\/github-code-quality\//, 'codeQuality'],
	[/^dynamic\/copilot-swe-agent\//, 'cloudAgent'],
	[/^dynamic\/agents\//, 'otherAgent'],
];

/** File name of a workflow path (`.github/workflows/x.yml` -> `x.yml`). */
export function workflowFileName(workflowPath: string): string {
	return workflowPath.slice(workflowPath.lastIndexOf('/') + 1);
}

/**
 * The kind of AI run a workflow is, or null when it spends no AI Credits as far as can be told.
 * `extraWorkflows` are file names of the repository's own workflows the user says run an AI CLI.
 */
export function classifyAiWorkflow(workflowPath: string, extraWorkflows: readonly string[] = []): AiRunKind | null {
	for (const [pattern, kind] of DYNAMIC_WORKFLOW_KINDS) {
		if (pattern.test(workflowPath)) { return kind; }
	}
	return workflowPath.startsWith('.github/workflows/') && extraWorkflows.includes(workflowFileName(workflowPath)) ? 'workflow' : null;
}

const USAGE_LINE = /([A-Za-z0-9:._-]+): (\d+) input, (\d+) output, (\d+) cache-read, (\d+) cache-write, (\d+(?:\.\d+)?) AI credits/;

/**
 * Reads the `Copilot usage:` block an AI security scan prints at the end of its "Run AI Scan"
 * step: a `total:` line followed by one line per stage. Returns null when the log has none.
 * A log with several blocks (a re-run job) is summed.
 */
export function parseAiScanUsage(log: string): AiScanUsage | null {
	const usage: AiScanUsage = { credits: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, stages: {} };
	let found = false;
	let inBlock = false;
	for (const line of log.split('\n')) {
		if (line.includes('Copilot usage:')) { inBlock = true; continue; }
		if (!inBlock) { continue; }
		const match = USAGE_LINE.exec(line);
		if (!match) { inBlock = false; continue; }
		const [, name, input, output, cacheRead, cacheWrite, credits] = match;
		if (name === 'total') {
			found = true;
			usage.credits += Number(credits);
			usage.inputTokens += Number(input);
			usage.outputTokens += Number(output);
			usage.cacheReadTokens += Number(cacheRead);
			usage.cacheWriteTokens += Number(cacheWrite);
		} else if (name !== '__proto__' && name !== 'constructor' && name !== 'prototype') {
			usage.stages[name] = (Object.hasOwn(usage.stages, name) ? usage.stages[name] : 0) + Number(credits);
		}
	}
	return found ? usage : null;
}

/** The slice of a parsed session the per-day credit split reads. */
export interface SessionCreditSource {
	copilotNanoAiu?: number;
	dailyFractions?: Record<string, number>;
	dailyExactUsage?: Record<string, DailyExactUsage>;
	dailyRollups?: Record<string, DailyRollupEntry>;
}

/**
 * AI Credits a session's own log records, per local day. Only exact billing data counts: dated
 * charges where the log has them, else the session's exact total split by its day shares. A
 * session without exact billing contributes nothing, so the local side never includes an estimate.
 */
export function sessionDailyCopilotCredits(session: SessionCreditSource): Record<string, number> {
	const days: Record<string, number> = {};
	const add = (day: string, credits: number): void => {
		if (DAY_KEY.test(day) && credits > 0) { days[day] = (days[day] ?? 0) + credits; }
	};
	const rollups = Object.entries(session.dailyRollups ?? {}).filter(([, r]) => (r.copilotExactCostDollars ?? 0) > 0);
	if (rollups.length > 0) {
		for (const [day, r] of rollups) { add(day, (r.copilotExactCostDollars ?? 0) * CREDITS_PER_DOLLAR); }
		return days;
	}
	const dated = Object.entries(session.dailyExactUsage ?? {}).filter(([, u]) => u.nanoAiu > 0);
	if (dated.length > 0) {
		for (const [day, u] of dated) { add(day, u.nanoAiu / NANO_AIU_PER_CREDIT); }
		return days;
	}
	const total = (session.copilotNanoAiu ?? 0) / NANO_AIU_PER_CREDIT;
	if (total > 0) {
		for (const [day, fraction] of Object.entries(session.dailyFractions ?? {})) { add(day, total * fraction); }
	}
	return days;
}

/** Freshly collected activity for a window of days, ready to merge into the stored ledger. */
export interface CollectedActivity {
	/** First day the collection covers; stored days before it are left alone. */
	since: string;
	/** Local AI Credits per day, when the session logs were read. */
	localCredits?: Record<string, number>;
	/** Repositories whose activity was read in full; only these replace what is stored. */
	repos: Record<string, Record<string, RepoDayActivity>>;
	aiScans: AiScanRecord[];
}

function ledgerDay(ledger: CreditLedger, day: string): LedgerDay {
	if (!Object.hasOwn(ledger.days, day)) { ledger.days[day] = { repos: {} }; }
	return ledger.days[day];
}

/**
 * Merges a collection into the ledger. Within the window, a collected repository's days replace
 * the stored ones (a repository that could not be read keeps what was stored), and local credits
 * are replaced when they were read. Days before the window are never touched: GitHub keeps run
 * history for a limited time, so the ledger is the only copy of older days.
 */
export function mergeCollectedActivity(ledger: CreditLedger, collected: CollectedActivity): void {
	const inWindow = (day: string): boolean => DAY_KEY.test(day) && day >= collected.since;
	const storedInWindow = Object.entries(ledger.days).filter(([day]) => inWindow(day)).map(([, stored]) => stored);
	if (collected.localCredits) {
		for (const stored of storedInWindow) { delete stored.localCredits; }
		for (const [day, credits] of Object.entries(collected.localCredits).filter(([d]) => inWindow(d))) {
			ledgerDay(ledger, day).localCredits = roundCredits(credits);
		}
	}
	for (const [repo, days] of Object.entries(collected.repos)) {
		for (const stored of storedInWindow) { delete stored.repos[repo]; }
		for (const [day, activity] of Object.entries(days).filter(([d]) => inWindow(d))) {
			ledgerDay(ledger, day).repos[repo] = activity;
		}
	}
	for (const scan of collected.aiScans) {
		ledger.aiScans[`${scan.repo}#${scan.runId}`] = scan;
	}
}

/**
 * Copies a repository's stored agent-session credits for days on or after `sinceDay` into freshly
 * collected days. For when the credits could not be read this time: the runs and PRs are new, but
 * the merge would otherwise replace the credits read on an earlier run with none.
 */
export function keepStoredCredits(ledger: CreditLedger, repo: string, sinceDay: string, days: Record<string, RepoDayActivity>): void {
	for (const [day, stored] of Object.entries(ledger.days)) {
		if (day < sinceDay || !Object.hasOwn(stored.repos, repo)) { continue; }
		const credits = stored.repos[repo].credits;
		if (!credits) { continue; }
		if (!Object.hasOwn(days, day)) { days[day] = { prs: 0, runs: {} }; }
		days[day].credits = { ...credits };
	}
}

function roundCredits(credits: number): number {
	return Math.round(credits * 10) / 10;
}

/** One repository's activity on a row's day, with the credits its AI scans reported. */
export interface LedgerRepoRow extends RepoDayActivity {
	repo: string;
	aiScanCredits: number;
	/** Sum of `credits`: what GitHub reported for the day's agent sessions. */
	agentCredits: number;
}

/** One day of the ledger, with the gap worked out. */
export interface LedgerRow {
	day: string;
	/** API total at the day's last reading; undefined when the day has no reading. */
	apiUsedCredits?: number;
	/**
	 * Increase in the API total since the previous reading on an earlier day. Undefined without a
	 * reading on this day, or without an earlier one to compare with.
	 */
	apiDeltaCredits?: number;
	/** Days the increase covers: more than 1 when earlier days had no reading. */
	spanDays?: number;
	/** Local credits for this day alone. */
	localCredits: number;
	/** `apiDeltaCredits` minus the local credits of every day the increase covers. */
	gapCredits?: number;
	/**
	 * The part of the gap nothing reported a cost for: `gapCredits` minus the agent-session and AI
	 * scan credits of every day the increase covers. Usage is attributed to the day a session or
	 * scan started, so a day's figure can dip below zero when work ran past the reading.
	 */
	unexplainedCredits?: number;
	prs: number;
	runs: Partial<Record<AiRunKind, number>>;
	/** Agent-session credits by kind, summed over the repositories. */
	credits: Partial<Record<AiRunKind, number>>;
	/** Sum of `credits`. */
	agentCredits: number;
	aiScanCredits: number;
	repos: LedgerRepoRow[];
}

function daysBetween(fromDay: string, toDay: string): number {
	return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000);
}

function sumRuns(target: Partial<Record<AiRunKind, number>>, runs: Partial<Record<AiRunKind, number>> | undefined): void {
	for (const kind of AI_RUN_KINDS) {
		const count = runs?.[kind] ?? 0;
		if (count > 0) { target[kind] = (target[kind] ?? 0) + count; }
	}
}

function sumKinds(values: Partial<Record<AiRunKind, number>> | undefined): number {
	let total = 0;
	for (const kind of AI_RUN_KINDS) { total += values?.[kind] ?? 0; }
	return total;
}

/** Credits something reported for a stored day: its agent sessions plus `scanCredits` for that day. */
function reportedCreditsOfDay(stored: LedgerDay | undefined, scanCredits: number): number {
	let total = scanCredits;
	for (const activity of Object.values(stored?.repos ?? {})) { total += sumKinds(activity.credits); }
	return total;
}

/** The API side of one day: its last reading and the increase since the previous reading day. */
function apiSideOfDay(ledger: CreditLedger, day: string, lastByDay: Map<string, CreditSnapshot>, readingDays: string[], scanCreditsByDay: Map<string, number>): Pick<LedgerRow, 'apiUsedCredits' | 'apiDeltaCredits' | 'spanDays' | 'gapCredits' | 'unexplainedCredits'> {
	const reading = lastByDay.get(day);
	if (!reading) { return {}; }
	const previousDay = readingDays[readingDays.indexOf(day) - 1];
	const previous = previousDay ? lastByDay.get(previousDay) : undefined;
	if (!previous || !previousDay) { return { apiUsedCredits: reading.usedCredits }; }
	// A lower total means the quota reset in between: everything used since counts.
	const delta = reading.usedCredits >= previous.usedCredits ? reading.usedCredits - previous.usedCredits : reading.usedCredits;
	let local = 0;
	let reported = 0;
	const coveredDays = new Set([...Object.keys(ledger.days), ...scanCreditsByDay.keys()]);
	for (const d of coveredDays) {
		if (d <= previousDay || d > day) { continue; }
		const stored = Object.hasOwn(ledger.days, d) ? ledger.days[d] : undefined;
		local += stored?.localCredits ?? 0;
		reported += reportedCreditsOfDay(stored, scanCreditsByDay.get(d) ?? 0);
	}
	return {
		apiUsedCredits: reading.usedCredits,
		apiDeltaCredits: roundCredits(delta),
		spanDays: daysBetween(previousDay, day),
		gapCredits: roundCredits(delta - local),
		unexplainedCredits: roundCredits(delta - local - reported),
	};
}

/**
 * The ledger as one row per day, oldest first: every day that has a reading or any activity.
 *
 * A day's increase is measured between the last reading of that day and the last reading of the
 * previous day that has one, so it is only as fine as the readings: with one reading a day it is
 * "since yesterday's reading", not midnight to midnight, and usage GitHub bills late lands on
 * the day it shows up.
 */
export function buildLedgerRows(ledger: CreditLedger, sinceDay?: string): LedgerRow[] {
	const lastByDay = new Map<string, CreditSnapshot>();
	for (const snapshot of [...ledger.snapshots].sort((a, b) => a.takenAt.localeCompare(b.takenAt))) {
		lastByDay.set(snapshot.day, snapshot);
	}
	const readingDays = [...lastByDay.keys()].sort();
	const scanCredits = new Map<string, number>();
	const scanCreditsByDay = new Map<string, number>();
	for (const scan of Object.values(ledger.aiScans)) {
		const key = `${scan.day}\0${scan.repo}`;
		scanCredits.set(key, (scanCredits.get(key) ?? 0) + scan.credits);
		scanCreditsByDay.set(scan.day, (scanCreditsByDay.get(scan.day) ?? 0) + scan.credits);
	}
	const allDays = [...new Set([...readingDays, ...Object.keys(ledger.days), ...Object.values(ledger.aiScans).map(s => s.day)])].sort();

	return allDays.filter(day => !sinceDay || day >= sinceDay).map((day) => {
		const stored = Object.hasOwn(ledger.days, day) ? ledger.days[day] : { repos: {} };
		const repoNames = new Set(Object.keys(stored.repos));
		for (const scan of Object.values(ledger.aiScans)) { if (scan.day === day) { repoNames.add(scan.repo); } }
		const runs: Partial<Record<AiRunKind, number>> = {};
		const credits: Partial<Record<AiRunKind, number>> = {};
		let prs = 0;
		let aiScanCredits = 0;
		const repos = [...repoNames].sort().map((repo): LedgerRepoRow => {
			const activity: RepoDayActivity = Object.hasOwn(stored.repos, repo) ? stored.repos[repo] : { prs: 0, runs: {} };
			const scan = roundCredits(scanCredits.get(`${day}\0${repo}`) ?? 0);
			prs += activity.prs;
			aiScanCredits += scan;
			sumRuns(runs, activity.runs);
			sumRuns(credits, activity.credits);
			return { repo, ...activity, aiScanCredits: scan, agentCredits: roundCredits(sumKinds(activity.credits)) };
		});
		for (const kind of AI_RUN_KINDS) { if (credits[kind] !== undefined) { credits[kind] = roundCredits(credits[kind] ?? 0); } }
		return {
			day,
			...apiSideOfDay(ledger, day, lastByDay, readingDays, scanCreditsByDay),
			localCredits: roundCredits(stored.localCredits ?? 0),
			prs,
			runs,
			credits,
			agentCredits: roundCredits(sumKinds(credits)),
			aiScanCredits: roundCredits(aiScanCredits),
			repos,
		};
	});
}

/** AI scan credits per repository per month (`YYYY-MM`), from the scans whose log was read. */
export function aiScanCreditsByRepoMonth(ledger: CreditLedger): Array<{ repo: string; month: string; scans: number; credits: number }> {
	const totals = new Map<string, { repo: string; month: string; scans: number; credits: number }>();
	for (const scan of Object.values(ledger.aiScans)) {
		const month = scan.day.slice(0, 7);
		const key = `${month}\0${scan.repo}`;
		const entry = totals.get(key) ?? { repo: scan.repo, month, scans: 0, credits: 0 };
		entry.scans += 1;
		entry.credits = roundCredits(entry.credits + scan.credits);
		totals.set(key, entry);
	}
	return [...totals.values()].sort((a, b) => a.month.localeCompare(b.month) || a.repo.localeCompare(b.repo));
}

/** A CSV cell. A value a spreadsheet would run as a formula is prefixed so it stays text. */
function csvCell(value: string | number | undefined): string {
	if (value === undefined) { return ''; }
	let s = String(value);
	if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) { s = `'${s}`; }
	return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CREDIT_LEDGER_CSV_HEADER = [
	'day', 'repo', 'api_used_credits', 'api_delta_credits', 'span_days', 'local_credits', 'gap_credits',
	'prs', ...AI_RUN_KINDS.map(kind => `runs_${kind}`), 'ai_scan_credits', 'agent_credits', 'unexplained_credits',
] as const;

/**
 * RFC-4180 CSV (CRLF): one `*` row per day with the totals and the gap, then one row per
 * repository active that day. The API, gap and unexplained columns are only filled on the `*` row.
 */
export function creditLedgerToCsv(rows: readonly LedgerRow[]): string {
	const lines: string[] = [CREDIT_LEDGER_CSV_HEADER.join(',')];
	const activity = (a: { prs: number; runs: Partial<Record<AiRunKind, number>>; aiScanCredits: number; agentCredits: number }): Array<string | number> =>
		[a.prs, ...AI_RUN_KINDS.map(kind => a.runs[kind] ?? 0), a.aiScanCredits, a.agentCredits];
	for (const row of rows) {
		lines.push([row.day, '*', row.apiUsedCredits, row.apiDeltaCredits, row.spanDays, row.localCredits, row.gapCredits, ...activity(row), row.unexplainedCredits].map(csvCell).join(','));
		for (const repo of row.repos) {
			lines.push([row.day, repo.repo, undefined, undefined, undefined, undefined, undefined, ...activity(repo), undefined].map(csvCell).join(','));
		}
	}
	return lines.join('\r\n') + '\r\n';
}

/** One day of the ledger as the extension's Billing tab shows it. */
export interface CreditLedgerViewRow {
	day: string;
	apiDeltaCredits?: number;
	spanDays?: number;
	localCredits: number;
	gapCredits?: number;
	agentCredits: number;
	aiScanCredits: number;
	unexplainedCredits?: number;
	prs: number;
	codeReviewRuns: number;
}

/** One repository's totals over the view's window. */
export interface CreditLedgerViewRepo {
	repo: string;
	prs: number;
	codeReviewRuns: number;
	/** Every other AI run (security agent, AI scan, cloud agent, the repository's own AI workflows). */
	otherAiRuns: number;
	agentCredits: number;
	aiScanCredits: number;
}

/** One calendar month of the ledger, to today when it is the current month. */
export interface CreditLedgerMonthView {
	/** `YYYY-MM`. */
	month: string;
	sinceDay: string;
	untilDay: string;
	/** Newest first. */
	rows: CreditLedgerViewRow[];
	/** Highest reported credits first. */
	repos: CreditLedgerViewRepo[];
	totals: { apiDeltaCredits: number; localCredits: number; gapCredits: number; agentCredits: number; aiScanCredits: number; unexplainedCredits: number };
}

/** What the extension's Billing tab needs from the ledger: small, numbers and repository names only. */
export interface CreditLedgerView {
	/** ISO time of the last quota reading; absent when the ledger has none. */
	lastReadingAt?: string;
	readings: number;
	/** The current month first, then the previous month. */
	months: CreditLedgerMonthView[];
}

function addRepoTotals(byRepo: Map<string, CreditLedgerViewRepo>, repo: LedgerRepoRow): void {
	const entry = byRepo.get(repo.repo) ?? { repo: repo.repo, prs: 0, codeReviewRuns: 0, otherAiRuns: 0, agentCredits: 0, aiScanCredits: 0 };
	const reviews = repo.runs.codeReview ?? 0;
	entry.prs += repo.prs;
	entry.codeReviewRuns += reviews;
	entry.otherAiRuns += sumKinds(repo.runs) - reviews;
	entry.agentCredits = roundCredits(entry.agentCredits + repo.agentCredits);
	entry.aiScanCredits = roundCredits(entry.aiScanCredits + repo.aiScanCredits);
	byRepo.set(repo.repo, entry);
}

/** The month before `month` (`YYYY-MM`). */
function previousMonth(month: string): string {
	const [year, mon] = month.split('-').map(Number);
	return mon === 1 ? `${year - 1}-12` : `${year}-${String(mon - 1).padStart(2, '0')}`;
}

/** The last day key of `month` (`YYYY-MM`). */
function lastDayOfMonth(month: string): string {
	const [year, mon] = month.split('-').map(Number);
	return `${month}-${String(new Date(Date.UTC(year, mon, 0)).getUTCDate()).padStart(2, '0')}`;
}

/**
 * The Billing tab's view of the ledger: the month of `today` (a local day key) up to today, and
 * the whole previous month.
 */
export function buildCreditLedgerView(ledger: CreditLedger, today: string): CreditLedgerView {
	const current = today.slice(0, 7);
	const previous = previousMonth(current);
	const last = ledger.snapshots.length > 0 ? [...ledger.snapshots].sort((a, b) => a.takenAt.localeCompare(b.takenAt))[ledger.snapshots.length - 1] : undefined;
	return {
		...(last ? { lastReadingAt: last.takenAt } : {}),
		readings: ledger.snapshots.length,
		months: [
			buildCreditLedgerMonthView(ledger, current, `${current}-01`, today),
			buildCreditLedgerMonthView(ledger, previous, `${previous}-01`, lastDayOfMonth(previous)),
		],
	};
}

function buildCreditLedgerMonthView(ledger: CreditLedger, month: string, sinceDay: string, untilDay: string): CreditLedgerMonthView {
	const rows = buildLedgerRows(ledger, sinceDay).filter(row => row.day <= untilDay);
	const byRepo = new Map<string, CreditLedgerViewRepo>();
	const totals = { apiDeltaCredits: 0, localCredits: 0, gapCredits: 0, agentCredits: 0, aiScanCredits: 0, unexplainedCredits: 0 };
	for (const row of rows) {
		for (const repo of row.repos) { addRepoTotals(byRepo, repo); }
		totals.localCredits += row.localCredits;
		totals.agentCredits += row.agentCredits;
		totals.aiScanCredits += row.aiScanCredits;
		totals.apiDeltaCredits += row.apiDeltaCredits ?? 0;
		totals.gapCredits += row.gapCredits ?? 0;
		totals.unexplainedCredits += row.unexplainedCredits ?? 0;
	}
	for (const key of Object.keys(totals) as Array<keyof typeof totals>) { totals[key] = roundCredits(totals[key]); }
	return {
		month,
		sinceDay,
		untilDay,
		rows: rows.reverse().map(row => ({
			day: row.day,
			...(row.apiDeltaCredits !== undefined ? { apiDeltaCredits: row.apiDeltaCredits } : {}),
			...(row.spanDays !== undefined ? { spanDays: row.spanDays } : {}),
			localCredits: row.localCredits,
			...(row.gapCredits !== undefined ? { gapCredits: row.gapCredits } : {}),
			agentCredits: row.agentCredits,
			aiScanCredits: row.aiScanCredits,
			...(row.unexplainedCredits !== undefined ? { unexplainedCredits: row.unexplainedCredits } : {}),
			prs: row.prs,
			codeReviewRuns: row.runs.codeReview ?? 0,
		})),
		repos: [...byRepo.values()]
			.filter(r => r.prs + r.codeReviewRuns + r.otherAiRuns > 0 || r.agentCredits + r.aiScanCredits > 0)
			.sort((a, b) => (b.agentCredits + b.aiScanCredits) - (a.agentCredits + a.aiScanCredits) || b.codeReviewRuns - a.codeReviewRuns || a.repo.localeCompare(b.repo)),
		totals,
	};
}
