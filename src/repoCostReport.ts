/**
 * Cost per repository — aggregates each session's estimated cost into repository
 * groups, using the shared workspace grouping (src/workspaceGrouping.ts) so
 * worktrees, scratch clones and remote-spelling variants of one repository count
 * once. On top of that, optional user rules fold repositories into named buckets
 * ("groups of repositories", e.g. everything under one org → "work").
 *
 * The module is pure: it never touches the filesystem itself. Disk facts come in
 * through {@link WorkspaceGroupingProbes} (the Node implementation lives in
 * workspaceGroupingProbes.ts), so every rule is unit-testable offline. Hosts build
 * one {@link RepoCostSessionInput} per session file (workspace path + repository
 * from the session adapters, per-model usage from getModelUsageFromSession) and
 * render the report as a table, JSON or CSV.
 */
import {
	groupWorkspaces,
	groupFolders,
	repositoryIdentity,
	samePathKey,
	stripWindowsLongPathPrefix,
	type WorkspaceGroup,
	type WorkspaceGroupingProbes,
	type WorkspaceUsageEntry,
} from './workspaceGrouping';
import { calculateEstimatedCost } from './tokenEstimation';
import type { ModelPricing, ModelUsage } from './types';

/** One session's contribution to the report, as gathered by the host. */
export interface RepoCostSessionInput {
	/** Absolute workspace path recorded by the session's adapter; absent when unknown. */
	workspacePath?: string;
	/** Git remote recorded by the session (e.g. `git@github.com:acme/widget.git`), if any. */
	repository?: string;
	/** Per-model token usage — always from getModelUsageFromSession(), never estimateTokensFromJsonlSession().modelUsage. */
	modelUsage: ModelUsage;
	/** User-request turns in the session, if known. */
	interactions?: number;
	/** ISO timestamp of the session's last activity, for firstSeen/lastSeen columns. */
	lastActivity?: string;
}

/** A named bucket folding several repositories together. First matching rule wins. */
export interface RepoGroupRule {
	name: string;
	/** Match the group's normalized repository identity prefix, e.g. `github.com/myorg/`. Lower-cased at parse time. */
	remotePrefix?: string;
	/** Match the group's canonical path prefix, e.g. `C:/clients/x/`. Compared with samePathKey semantics. */
	pathPrefix?: string;
}

export interface RepoCostReportDeps {
	probes: WorkspaceGroupingProbes;
	modelPricing: { [model: string]: ModelPricing };
	pricingSource?: 'provider' | 'copilot';
	rules?: RepoGroupRule[];
}

export interface RepoCostModelRow {
	tokens: number;
	costUsd: number;
}

export interface RepoCostRow {
	/** Rule bucket name, else the repository identity, else the display name. */
	bucket: string;
	/** Normalized `host/owner/name` repository identity, when known. */
	repositoryId?: string;
	/** Name shown in the UI: repository name when known, else the canonical folder name. */
	displayName: string;
	/** The group's representative folder. Empty for the Unknown row. */
	canonicalPath: string;
	/** Every folder merged into this row (worktrees, clones, …). */
	memberPaths: string[];
	sessions: number;
	/** Sum of input tokens; per the ModelUsage contract this includes cache reads and creation. */
	inputTokens: number;
	cachedReadTokens: number;
	cacheCreationTokens: number;
	outputTokens: number;
	thinkingTokens: number;
	/** inputTokens + outputTokens. */
	tokens: number;
	costUsd: number;
	models: { [model: string]: RepoCostModelRow };
	firstSeen?: string;
	lastSeen?: string;
}

export interface RepoCostTotals {
	sessions: number;
	inputTokens: number;
	cachedReadTokens: number;
	cacheCreationTokens: number;
	outputTokens: number;
	thinkingTokens: number;
	tokens: number;
	costUsd: number;
}

export interface RepoCostReport {
	/** One row per repository group, sorted by costUsd desc, then tokens desc, then displayName. */
	rows: RepoCostRow[];
	total: RepoCostTotals;
	/** Sessions that named no workspace, counted in the Unknown row and in total.sessions. */
	unknownSessions: number;
	pricingSource: 'provider' | 'copilot';
}

const UNKNOWN_ROW_KEY = '\0unknown';

/** The grouping inputs for these sessions: one entry per session that has a workspace path. */
export function repoCostEntries(sessions: Pick<RepoCostSessionInput, 'workspacePath' | 'repository' | 'interactions'>[]): WorkspaceUsageEntry[] {
	const entries: WorkspaceUsageEntry[] = [];
	for (const s of sessions) {
		if (!s.workspacePath) { continue; }
		entries.push({
			path: stripWindowsLongPathPrefix(s.workspacePath),
			sessionCount: 1,
			interactionCount: s.interactions ?? 0,
			...(s.repository ? { repository: s.repository } : {}),
		});
	}
	return entries;
}

/**
 * Validate and normalize a parsed repo-groups config file:
 * `{ "groups": [ { "name": "work", "remotePrefix": "github.com/myorg/" } ] }`.
 * Throws on anything malformed so a bad config never silently disables grouping.
 */
export function parseRepoGroupRules(json: unknown): RepoGroupRule[] {
	if (!json || typeof json !== 'object' || Array.isArray(json)) {
		throw new Error('repo groups config must be a JSON object with a "groups" array');
	}
	const groups = (json as { groups?: unknown }).groups;
	if (!Array.isArray(groups)) {
		throw new Error('repo groups config must be a JSON object with a "groups" array');
	}
	return groups.map((g, i) => {
		if (!g || typeof g !== 'object' || Array.isArray(g)) {
			throw new Error(`groups[${i}] must be an object`);
		}
		const rec = g as { name?: unknown; remotePrefix?: unknown; pathPrefix?: unknown };
		if (typeof rec.name !== 'string' || rec.name.length === 0) {
			throw new Error(`groups[${i}].name must be a non-empty string`);
		}
		const remotePrefix = typeof rec.remotePrefix === 'string' && rec.remotePrefix.length > 0
			? rec.remotePrefix.toLowerCase() : undefined;
		const pathPrefix = typeof rec.pathPrefix === 'string' && rec.pathPrefix.length > 0
			? rec.pathPrefix : undefined;
		if (!remotePrefix && !pathPrefix) {
			throw new Error(`groups[${i}] ("${rec.name}") needs a remotePrefix or pathPrefix`);
		}
		return {
			name: rec.name,
			...(remotePrefix ? { remotePrefix } : {}),
			...(pathPrefix ? { pathPrefix } : {}),
		};
	});
}

/** The bucket a row falls into: the first matching rule, else the repository identity, else the display name. */
export function repoCostBucketOf(row: Pick<RepoCostRow, 'repositoryId' | 'displayName' | 'canonicalPath'>, rules: RepoGroupRule[], platform: string): string {
	for (const rule of rules) {
		if (rule.remotePrefix && row.repositoryId && row.repositoryId.startsWith(rule.remotePrefix)) {
			return rule.name;
		}
		if (rule.pathPrefix && samePathKey(row.canonicalPath, platform).startsWith(samePathKey(rule.pathPrefix, platform))) {
			return rule.name;
		}
	}
	return row.repositoryId ?? row.displayName;
}

interface MutableRow extends RepoCostRow {
	models: { [model: string]: RepoCostModelRow };
}

function emptyRow(key: string, group: WorkspaceGroup | undefined): MutableRow {
	return {
		bucket: key,
		repositoryId: group?.repositoryId,
		displayName: group?.displayName ?? 'Unknown',
		canonicalPath: group?.canonicalPath ?? '',
		memberPaths: group?.memberPaths ?? [],
		sessions: 0,
		inputTokens: 0,
		cachedReadTokens: 0,
		cacheCreationTokens: 0,
		outputTokens: 0,
		thinkingTokens: 0,
		tokens: 0,
		costUsd: 0,
		models: {},
	};
}

/** Every folder of every group maps back to the group, keyed exactly like the grouping keys paths. */
function groupIndex(groups: WorkspaceGroup[], platform: string): Map<string, WorkspaceGroup> {
	const groupByPath = new Map<string, WorkspaceGroup>();
	for (const group of groups) {
		for (const folder of groupFolders(group)) {
			groupByPath.set(samePathKey(folder, platform), group);
		}
	}
	return groupByPath;
}

/** Where one session's work belongs: its repository and the rule bucket that repository falls into. */
export interface RepoGroupResolution {
	/** Rule bucket name, else the repository identity, else the display name. */
	bucket: string;
	/** Repository name when known, else the folder name; `Unknown` when the session named neither. */
	displayName: string;
	repositoryId?: string;
	/** False when the session named no workspace and no repository. */
	known: boolean;
}

export const UNKNOWN_REPO_NAME = 'Unknown';

/**
 * Resolves each session to its repository and rule bucket with the same grouping and rules as
 * {@link buildRepoCostReport}, for reports that cross repositories with another dimension.
 * A session with a git remote but no workspace folder is still placed by that remote.
 */
export function createRepoGroupResolver(
	sessions: Pick<RepoCostSessionInput, 'workspacePath' | 'repository' | 'interactions'>[],
	deps: Pick<RepoCostReportDeps, 'probes' | 'rules'>,
): (session: Pick<RepoCostSessionInput, 'workspacePath' | 'repository'>) => RepoGroupResolution {
	const platform = deps.probes.platform;
	const rules = deps.rules ?? [];
	const groupByPath = groupIndex(groupWorkspaces(repoCostEntries(sessions), deps.probes), platform);
	return session => {
		const { group } = sessionRowKey(session, groupByPath, platform);
		const repositoryId = group?.repositoryId ?? repositoryIdentity(session.repository);
		if (!group && !repositoryId) { return { bucket: UNKNOWN_REPO_NAME, displayName: UNKNOWN_REPO_NAME, known: false }; }
		const displayName = group?.displayName ?? repositoryId!.split('/').pop()!;
		const bucket = repoCostBucketOf({ repositoryId, displayName, canonicalPath: group?.canonicalPath ?? '' }, rules, platform);
		return { bucket, displayName, ...(repositoryId ? { repositoryId } : {}), known: true };
	};
}

/** The row key a session lands in: its group's canonical path, or the Unknown row. */
function sessionRowKey(s: Pick<RepoCostSessionInput, 'workspacePath'>,groupByPath: Map<string, WorkspaceGroup>, platform: string): { key: string; group?: WorkspaceGroup } {
	if (!s.workspacePath) { return { key: UNKNOWN_ROW_KEY }; }
	const group = groupByPath.get(samePathKey(stripWindowsLongPathPrefix(s.workspacePath), platform));
	return group ? { key: group.canonicalPath, group } : { key: UNKNOWN_ROW_KEY };
}

/** Add one session's tokens and estimated cost to its row, per model and overall. */
function accumulateSession(row: MutableRow, s: RepoCostSessionInput, modelPricing: { [model: string]: ModelPricing }, pricingSource: 'provider' | 'copilot'): void {
	row.sessions++;
	row.costUsd += calculateEstimatedCost(s.modelUsage, modelPricing, pricingSource);
	if (s.lastActivity) {
		if (!row.firstSeen || s.lastActivity < row.firstSeen) { row.firstSeen = s.lastActivity; }
		if (!row.lastSeen || s.lastActivity > row.lastSeen) { row.lastSeen = s.lastActivity; }
	}
	for (const [model, usage] of Object.entries(s.modelUsage)) {
		const m = row.models[model] ?? { tokens: 0, costUsd: 0 };
		m.tokens += usage.inputTokens + usage.outputTokens;
		m.costUsd += calculateEstimatedCost({ [model]: usage }, modelPricing, pricingSource);
		row.models[model] = m;
		row.inputTokens += usage.inputTokens;
		row.cachedReadTokens += usage.cachedReadTokens ?? 0;
		row.cacheCreationTokens += usage.cacheCreationTokens ?? 0;
		row.outputTokens += usage.outputTokens;
		row.thinkingTokens += usage.thinkingTokens ?? 0;
	}
	row.tokens = row.inputTokens + row.outputTokens;
}

function emptyTotals(): RepoCostTotals {
	return {
		sessions: 0, inputTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0,
		outputTokens: 0, thinkingTokens: 0, tokens: 0, costUsd: 0,
	};
}

function addToTotals(total: RepoCostTotals, row: RepoCostRow): void {
	total.sessions += row.sessions;
	total.inputTokens += row.inputTokens;
	total.cachedReadTokens += row.cachedReadTokens;
	total.cacheCreationTokens += row.cacheCreationTokens;
	total.outputTokens += row.outputTokens;
	total.thinkingTokens += row.thinkingTokens;
	total.tokens += row.tokens;
	total.costUsd += row.costUsd;
}

/**
 * Build the report: group the sessions' workspace folders with the shared
 * {@link groupWorkspaces}, attribute each session's estimated cost to its group,
 * then apply the bucket rules. Sessions without a workspace land in one "Unknown" row.
 */
export function buildRepoCostReport(sessions: RepoCostSessionInput[], deps: RepoCostReportDeps): RepoCostReport {
	const platform = deps.probes.platform;
	const pricingSource = deps.pricingSource ?? 'provider';
	const rules = deps.rules ?? [];

	const groupByPath = groupIndex(groupWorkspaces(repoCostEntries(sessions), deps.probes), platform);
	const rowsByKey = new Map<string, MutableRow>();
	let unknownSessions = 0;

	for (const s of sessions) {
		const { key, group } = sessionRowKey(s, groupByPath, platform);
		if (!group) { unknownSessions++; }
		let row = rowsByKey.get(key);
		if (!row) {
			row = emptyRow(key, group);
			rowsByKey.set(key, row);
		}
		accumulateSession(row, s, deps.modelPricing, pricingSource);
	}

	const rows: RepoCostRow[] = [...rowsByKey.values()].map(row => ({ ...row, bucket: repoCostBucketOf(row, rules, platform) }));
	rows.sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || (a.displayName < b.displayName ? -1 : a.displayName > b.displayName ? 1 : 0));

	const total = emptyTotals();
	for (const row of rows) { addToTotals(total, row); }
	return { rows, total, unknownSessions, pricingSource };
}

/** A copy of the report with only the rows in `bucket`, with the total recomputed over those rows. */
export function filterRepoCostReportByBucket(report: RepoCostReport, bucket: string): RepoCostReport {
	const rows = report.rows.filter(r => r.bucket === bucket);
	const total = emptyTotals();
	for (const row of rows) { addToTotals(total, row); }
	const unknown = rows.find(r => r.displayName === 'Unknown');
	return { rows, total, unknownSessions: unknown?.sessions ?? 0, pricingSource: report.pricingSource };
}

// ── Renderers ────────────────────────────────────────────────────────────────

function csvCell(value: string | number): string {
	const s = String(value);
	return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const REPO_COST_CSV_HEADER = [
	'bucket', 'repository', 'displayName', 'canonicalPath', 'sessions',
	'inputTokens', 'cachedReadTokens', 'cacheCreationTokens', 'outputTokens', 'thinkingTokens', 'tokens',
	'costUsd', 'firstSeen', 'lastSeen', 'models', 'memberPaths',
] as const;

/** Render the report as RFC-4180 CSV (CRLF line endings), one row per repository group. */
export function repoCostReportToCsv(report: RepoCostReport): string {
	const lines: string[] = [REPO_COST_CSV_HEADER.join(',')];
	for (const row of report.rows) {
		const models = Object.entries(row.models)
			.map(([model, m]) => `${model} tokens=${m.tokens} costUsd=${m.costUsd.toFixed(6)}`)
			.join('; ');
		lines.push([
			csvCell(row.bucket),
			csvCell(row.repositoryId ?? ''),
			csvCell(row.displayName),
			csvCell(row.canonicalPath),
			csvCell(row.sessions),
			csvCell(row.inputTokens),
			csvCell(row.cachedReadTokens),
			csvCell(row.cacheCreationTokens),
			csvCell(row.outputTokens),
			csvCell(row.thinkingTokens),
			csvCell(row.tokens),
			csvCell(row.costUsd.toFixed(6)),
			csvCell(row.firstSeen ?? ''),
			csvCell(row.lastSeen ?? ''),
			csvCell(models),
			csvCell(row.memberPaths.join('; ')),
		].join(','));
	}
	return lines.join('\r\n') + '\r\n';
}
