/**
 * Orchestration for the Dark Factory readiness scan.
 *
 * Turns a list of workspace paths into a {@link DarkFactoryReport}: it decides
 * which paths are repositories worth scanning, collects the filesystem tier
 * (`src/darkFactorySignals.ts`), joins whatever GitHub evidence the extension
 * has *already* fetched, and hands the result to the pure scorer
 * (`src/darkFactoryReadiness.ts`).
 *
 * It issues no network calls of its own. The only GitHub-derived signal it
 * uses is the pull-request statistics the Usage Analysis view already loads,
 * so opening the readiness view costs no extra API requests and cannot slow
 * the Fluency Score view down. Everything else in the API tier stays `unknown`,
 * which is the honest state for evidence nothing looked at.
 */
import * as path from 'path';
import {
	DARK_FACTORY_CATALOGUE_VERSION,
	agentPullRequestObservation,
	buildDarkFactoryReport,
	evaluatorObservation,
	scoreDarkFactoryReadiness,
	type DarkFactoryPrStats,
	type DarkFactoryRepoSignals,
} from '../../src/darkFactoryReadiness';
import { collectDarkFactoryFileSignals, isGitRepoRoot, readGitOriginUrl, resolveRepoIdentity } from '../../src/darkFactorySignals';
import { scheduledTaskFindings, scheduledTasksForRepo } from '../../src/scheduledTasks';
import type { DarkFactoryHosting, DarkFactoryReport, ScheduledTaskSummary, WorkspaceCustomizationRow } from '../../src/types';
import { buildGitHubHosts, parseGitHubRemote, type RepoPrStatsResult } from './githubPrService';

/**
 * Repositories scanned per run. The filesystem tier is cheap per repository,
 * but a workspace can contribute hundreds of paths, so the scan is bounded and
 * reports how many it skipped rather than silently truncating.
 */
export const MAX_SCANNED_REPOS = 25;

/** `globalState` key holding the last readiness report, shown instantly on the next open. */
export const DARK_FACTORY_CACHE_KEY = 'darkFactory.reportCache';

/** A cached report older than this is re-scanned in the background (a manual refresh always is). */
export const DARK_FACTORY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Narrow an untrusted persisted value to a usable report, or `undefined` when it is not one. */
export function parseCachedReport(value: unknown): DarkFactoryReport | undefined {
	if (!value || typeof value !== 'object') { return undefined; }
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) { return undefined; }
	const candidate = value as Partial<DarkFactoryReport>;
	if (!Array.isArray(candidate.repos) || typeof candidate.scannedAt !== 'string') { return undefined; }
	return Number.isFinite(Date.parse(candidate.scannedAt)) ? (value as DarkFactoryReport) : undefined;
}

/**
 * Identity of what a scan would cover: the ordered repository roots chosen from the
 * caller's paths. A cached report is only valid for the scope it was produced for, so
 * switching workspaces (or gaining a repository) is a cache miss, not a stale replay.
 */
export function readinessScopeKey(workspacePaths: readonly string[]): string {
	// The skipped count is part of the scope: crossing the scan cap changes the overview
	// without changing the selected roots. So is the catalogue version: a report scored
	// against an older catalogue lists controls that may no longer exist.
	const { roots, skipped } = selectRepoRoots(workspacePaths);
	// Sorted: the caller orders paths by activity, and a reshuffle is not a new scope.
	return `${[...roots].sort().join('|')}#${skipped}@${DARK_FACTORY_CATALOGUE_VERSION}`;
}

/** The persisted cache entry: a report plus the scope it was scanned for. */
export interface DarkFactoryCacheEntry { scopeKey: string; report: DarkFactoryReport }

/**
 * Read a persisted entry, returning its report only when it matches `scopeKey`.
 * A report carrying GitHub-derived evidence is withheld unless `apiEvidenceAllowed`,
 * so signing out cannot be undone by reopening the view.
 */
export function parseCacheEntry(value: unknown, scopeKey: string, apiEvidenceAllowed = true): DarkFactoryReport | undefined {
	if (!value || typeof value !== 'object') { return undefined; }
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) { return undefined; }
	const entry = value as Partial<DarkFactoryCacheEntry>;
	if (entry.scopeKey !== scopeKey) { return undefined; }
	const report = parseCachedReport(entry.report);
	return report && (apiEvidenceAllowed || !report.apiSignalsIncluded) ? report : undefined;
}

/** Whether a report is old enough (or its timestamp odd enough) that it should be re-scanned. */
export function isReportStale(report: DarkFactoryReport, now: Date = new Date()): boolean {
	const age = now.getTime() - Date.parse(report.scannedAt);
	return !(age >= 0 && age <= DARK_FACTORY_CACHE_TTL_MS);
}

/**
 * Resolve where a repository is hosted from its `origin` remote, and its
 * `owner/repo` when that remote is a GitHub one. A remote that is not on a known
 * GitHub host is `other` — which is also what a GitHub Enterprise Server remote
 * reads as until its URI is configured.
 */
function resolveHosting(repoRoot: string, hosts: Set<string>): { hosting: DarkFactoryHosting; nameWithOwner?: string } {
	const origin = readGitOriginUrl(repoRoot);
	if (!origin) { return { hosting: 'unknown' }; }
	const parsed = parseGitHubRemote(origin, hosts);
	return parsed ? { hosting: 'github', nameWithOwner: `${parsed.owner}/${parsed.repo}` } : { hosting: 'other' };
}

/**
 * Reduce the caller's workspace paths to distinct git repository roots, keeping
 * the caller's ordering so the paths it considers most relevant survive the cap.
 */
export function selectRepoRoots(workspacePaths: readonly string[]): { roots: string[]; skipped: number } {
	const seen = new Set<string>();
	// Linked worktrees share one git directory; group them so a repository is
	// listed once. The representative is always one of the caller's own paths: the
	// main checkout when it is among them, otherwise the first (most relevant)
	// worktree seen. Never a checkout the user did not open, which could be on
	// another branch.
	const groups = new Map<string, { root: string; isMain: boolean }>();
	for (const workspacePath of workspacePaths) {
		if (!workspacePath || workspacePath.startsWith('<unresolved:')) { continue; }
		const resolved = path.resolve(workspacePath);
		if (seen.has(resolved)) { continue; }
		seen.add(resolved);
		if (!isGitRepoRoot(resolved)) { continue; }
		const { key, isMainCheckout } = resolveRepoIdentity(resolved);
		const existing = groups.get(key);
		if (!existing || (isMainCheckout && !existing.isMain)) {
			groups.set(key, { root: resolved, isMain: isMainCheckout });
		}
	}
	const all = [...groups.values()].map(group => group.root);
	const roots = all.slice(0, MAX_SCANNED_REPOS);
	return { roots, skipped: all.length - roots.length };
}

/** The per-workspace activity fields the session-count join needs. */
export type WorkspaceSessions = Pick<WorkspaceCustomizationRow, 'workspacePath' | 'sessionCount' | 'memberPaths'>;

/** Git identity of a workspace path, or `undefined` when it is not a repository root. */
function repoKey(workspacePath: string): string | undefined {
	if (!workspacePath || workspacePath.startsWith('<unresolved:')) { return undefined; }
	const resolved = path.resolve(workspacePath);
	return isGitRepoRoot(resolved) ? resolveRepoIdentity(resolved).key : undefined;
}

/**
 * Stamp each scanned repository with the sessions recorded against it, so the view can
 * put the busiest one first. Applied when a report is served rather than when it is
 * scanned, so a cached report never shows day-old counts. Without rows (usage stats not
 * computed) the report is returned unchanged: unknown is not zero.
 */
export function withSessionCounts(report: DarkFactoryReport, rows: readonly WorkspaceSessions[] | undefined): DarkFactoryReport {
	if (!rows) { return report; }
	const counts = new Map<string, number>();
	for (const row of rows) {
		// One row counts once, even when several of its merged folders resolve.
		for (const workspacePath of [row.workspacePath, ...(row.memberPaths ?? [])]) {
			const key = repoKey(workspacePath);
			if (key === undefined) { continue; }
			counts.set(key, (counts.get(key) ?? 0) + row.sessionCount);
			break;
		}
	}
	return { ...report, repos: report.repos.map(repo => ({ ...repo, sessionCount: counts.get(repoKey(repo.repoRoot) ?? '') ?? 0 })) };
}

/** Index the already-fetched pull-request statistics by `owner/repo` for a cheap join. */
export function indexPrStats(prStats: RepoPrStatsResult | undefined): Map<string, DarkFactoryPrStats> {
	const index = new Map<string, DarkFactoryPrStats>();
	if (!prStats?.authenticated) { return index; }
	for (const repo of prStats.repos) {
		index.set(`${repo.owner}/${repo.repo}`.toLowerCase(), {
			totalPrs: repo.totalPrs,
			aiAuthoredPrs: repo.aiAuthoredPrs,
			aiReviewRequestedPrs: repo.aiReviewRequestedPrs,
			error: repo.error,
		});
	}
	return index;
}

/** Options for {@link scanDarkFactoryReadiness}. */
export interface DarkFactoryScanOptions {
	/** Candidate paths, most relevant first — only git repository roots are scanned. */
	workspacePaths: readonly string[];
	/** Pull-request statistics already fetched by the Usage Analysis view, when available. */
	prStats?: RepoPrStatsResult;
	/** Configured GitHub Enterprise URI, so enterprise remotes resolve to `owner/repo` too. */
	enterpriseUri?: string;
	/**
	 * Scheduled agent tasks (Claude Code scheduled tasks, Copilot automations) from the
	 * last Usage Analysis refresh; the ones targeting a repository add its stale and failing
	 * findings.
	 */
	scheduledTasks?: readonly ScheduledTaskSummary[];
	/** Injected clock, for deterministic tests. */
	now?: () => Date;
}

/**
 * Run the readiness scan across the caller's workspace paths.
 *
 * Synchronous filesystem work only — no `git` subprocesses and no HTTP — so it
 * is safe to run while building a webview's initial payload.
 */
export function scanDarkFactoryReadiness(options: DarkFactoryScanOptions): DarkFactoryReport {
	const { roots, skipped } = selectRepoRoots(options.workspacePaths);
	const hosts = buildGitHubHosts(options.enterpriseUri);
	const prIndex = indexPrStats(options.prStats);
	const now = options.now?.() ?? new Date();

	const reports = roots.map(repoRoot => {
		const { observations, facts } = collectDarkFactoryFileSignals(repoRoot);
		const { hosting, nameWithOwner } = resolveHosting(repoRoot, hosts);
		const prStats = nameWithOwner ? prIndex.get(nameWithOwner.toLowerCase()) : undefined;
		const evaluator = evaluatorObservation(observations['independent-evaluator-agent'], prStats);

		const signals: DarkFactoryRepoSignals = {
			name: path.basename(repoRoot),
			repoRoot,
			nameWithOwner,
			hosting,
			observations: {
				...observations,
				'agent-authored-pull-requests': agentPullRequestObservation(prStats),
				...(evaluator ? { 'independent-evaluator-agent': evaluator } : {}),
			},
			facts,
		};
		const report = scoreDarkFactoryReadiness(signals);
		const scheduled = scheduledTasksForRepo(options.scheduledTasks ?? [], { repoRoot, nameWithOwner });
		return scheduled.length > 0 ? { ...report, findings: [...report.findings, ...scheduledTaskFindings(scheduled, now)] } : report;
	});

	return buildDarkFactoryReport(reports, {
		scannedAt: now.toISOString(),
		apiSignalsIncluded: prIndex.size > 0,
		skippedRepoCount: skipped,
	});
}
