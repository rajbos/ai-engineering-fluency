/**
 * The "Copilot projects" insight: one row per GitHub Copilot app Project, joining what data.db
 * records about it (`copilotProjects.ts`) with what the analysed session logs say about the
 * coordinator session and its children — how long the project has been used, what it cost,
 * how often its context was compacted, and which child session was worked on last.
 *
 * Editor-neutral: hosts pass the analysed sessions and the cost / compaction functions they
 * already use for every other session, so the numbers match the rest of the views.
 */
import { computeSessionTotalTokens } from './statsHelpers';
import { lifetimeActiveDays } from './sessionWindowSlice';
import type { CopilotProjectInsight, CopilotProjectRecord, SessionFileCache, SessionRelationRef } from './types';

/** An analysed session, keyed by its Copilot CLI session UUID in {@link CopilotProjectInsightDeps}. */
export interface AnalysedProjectSession {
	file: string;
	sessionData: SessionFileCache;
}

export interface CopilotProjectInsightDeps {
	/** Analysed sessions by lowercase-insensitive session UUID. */
	sessionsById: ReadonlyMap<string, AnalysedProjectSession>;
	/** Session cost in USD: exact when the provider reports it, else estimated. */
	sessionCost: (sessionData: SessionFileCache) => number;
	/** Automatic context compactions recorded in a session. */
	compactions: (sessionData: SessionFileCache) => number;
	now: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_CHILD_DAYS = 7;

function sessionTokens(sessionData: SessionFileCache): number {
	let input = 0, output = 0;
	for (const usage of Object.values(sessionData.modelUsage || {})) {
		input += usage.inputTokens || 0;
		output += usage.outputTokens || 0;
	}
	const total = computeSessionTotalTokens(input, output, sessionData.thinkingTokens || 0);
	if (total > 0) { return total; }
	return (sessionData.actualTokens ?? 0) > 0 ? sessionData.actualTokens! : sessionData.tokens || 0;
}

function spanMs(first: string | null | undefined, last: string | null | undefined): number | undefined {
	const a = first ? Date.parse(first) : NaN;
	const b = last ? Date.parse(last) : NaN;
	return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : undefined;
}

function lookup(deps: CopilotProjectInsightDeps, id: string): AnalysedProjectSession | undefined {
	return deps.sessionsById.get(id) ?? deps.sessionsById.get(id.toLowerCase());
}

/**
 * Automatic context compactions in a session: Copilot CLI compactions (or, for logs without them,
 * its message truncations — most truncations happen as part of a compaction, so the two are not
 * added up) plus Claude Code auto-compacts.
 */
export function countSessionCompactions(sessionData: Pick<SessionFileCache, 'truncationCount' | 'compactionCount' | 'usageAnalysis'>): number {
	return Math.max(sessionData.compactionCount ?? 0, sessionData.truncationCount ?? 0)
		+ (sessionData.usageAnalysis?.toolCalls.byTool['__auto_compact__'] ?? 0);
}

/** The project's most recently active child, linked to its session file when analysed. */
export function latestProjectChild(record: CopilotProjectRecord, deps: Pick<CopilotProjectInsightDeps, 'sessionsById'>): SessionRelationRef | undefined {
	const child = record.children[0];
	if (!child) { return undefined; }
	const analysed = deps.sessionsById.get(child.sessionId) ?? deps.sessionsById.get(child.sessionId.toLowerCase());
	return {
		uuid: child.sessionId,
		name: child.title || analysed?.sessionData.title || child.sessionId,
		...(analysed ? { sessionFile: analysed.file } : {}),
		...(child.lastActivity ? { lastActivity: child.lastActivity } : {}),
	};
}

function childTotals(record: CopilotProjectRecord, deps: CopilotProjectInsightDeps): Pick<CopilotProjectInsight, 'childTokens' | 'childCostUsd' | 'childCompactions' | 'childrenActiveLast7Days'> {
	const recentCutoff = deps.now.getTime() - RECENT_CHILD_DAYS * DAY_MS;
	const totals = { childTokens: 0, childCostUsd: 0, childCompactions: 0, childrenActiveLast7Days: 0 };
	for (const child of record.children) {
		const at = child.lastActivity ? Date.parse(child.lastActivity) : NaN;
		if (Number.isFinite(at) && at >= recentCutoff) { totals.childrenActiveLast7Days++; }
		const analysed = lookup(deps, child.sessionId);
		if (!analysed) { continue; }
		totals.childTokens += sessionTokens(analysed.sessionData);
		totals.childCostUsd += deps.sessionCost(analysed.sessionData);
		totals.childCompactions += deps.compactions(analysed.sessionData);
	}
	return totals;
}

/** What the coordinator's own log (or, without one, data.db) says about its use and cost. */
function coordinatorTotals(record: CopilotProjectRecord, data: SessionFileCache | undefined, deps: CopilotProjectInsightDeps): Pick<CopilotProjectInsight, 'activeDays' | 'spanMs' | 'interactions' | 'totalTokens' | 'costUsd' | 'compactions'> {
	const dbTokens = record.inputTokens + record.outputTokens;
	const span = spanMs(data?.firstInteraction ?? record.createdAt, data?.lastInteraction ?? record.lastActivity);
	const totals = {
		activeDays: 0, interactions: 0, totalTokens: dbTokens, costUsd: record.exactCostUsd ?? 0, compactions: 0,
		...(span !== undefined ? { spanMs: span } : {}),
	};
	if (!data) { return totals; }
	return {
		...totals,
		activeDays: lifetimeActiveDays(data),
		interactions: data.interactions,
		totalTokens: sessionTokens(data) || dbTokens,
		costUsd: record.exactCostUsd ?? deps.sessionCost(data),
		compactions: deps.compactions(data),
	};
}

/** One insight row for a Project; the coordinator's own log wins over data.db where both exist. */
export function buildCopilotProjectInsight(record: CopilotProjectRecord, deps: CopilotProjectInsightDeps): CopilotProjectInsight {
	const coordinator = lookup(deps, record.sessionId);
	const latestChild = latestProjectChild(record, deps);
	return {
		name: record.name,
		...(coordinator ? { sessionFile: coordinator.file } : {}),
		createdAt: record.createdAt,
		lastActivity: record.lastActivity ?? coordinator?.sessionData.lastInteraction ?? null,
		archived: record.archived,
		...coordinatorTotals(record, coordinator?.sessionData, deps),
		...(record.contextCurrentTokens ? { contextCurrentTokens: record.contextCurrentTokens } : {}),
		...(record.contextWindowLimit ? { contextWindowLimit: record.contextWindowLimit } : {}),
		childCount: record.children.length,
		...childTotals(record, deps),
		handoffs: record.handoffs,
		activeSubscriptions: record.activeSubscriptions,
		...(latestChild ? { latestChild } : {}),
	};
}

/** Insight rows for every Project, most recently active first. Empty when there are none. */
export function buildCopilotProjectInsights(records: readonly CopilotProjectRecord[], deps: CopilotProjectInsightDeps): CopilotProjectInsight[] {
	return records
		.map(record => buildCopilotProjectInsight(record, deps))
		.sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''));
}
