/**
 * The "Copilot projects" insight: one row per GitHub Copilot app Project, joining what data.db
 * records about it (`copilotProjects.ts`) with what the analysed session logs say about the
 * coordinator session and its children — how long the project has been used, what it cost,
 * how often its context was compacted, and which child session was worked on last.
 *
 * Editor-neutral: hosts pass the analysed sessions and the cost / compaction functions they
 * already use for every other session, so the numbers match the rest of the views.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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
	/** Event logs of latest children outside the analysis window, by UUID (see {@link resolveLatestChildFiles}). */
	childFiles?: ReadonlyMap<string, string>;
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

/** Where the Copilot CLI keeps a session's event log. */
export function copilotSessionEventsPath(sessionId: string, home: string = os.homedir()): string {
	return path.join(home, '.copilot', 'session-state', sessionId, 'events.jsonl');
}

/**
 * Event-log paths of each project's latest child that is not among the analysed sessions (it was
 * last used before the analysis window), so the Latest link still opens it. Children whose log
 * is gone (or that live only in `session-store.db`) are left out and render as plain text.
 */
export async function resolveLatestChildFiles(
	records: readonly CopilotProjectRecord[],
	sessionsById: ReadonlyMap<string, AnalysedProjectSession>,
	home: string = os.homedir(),
): Promise<Map<string, string>> {
	const files = new Map<string, string>();
	await Promise.all(records.map(async record => {
		const child = record.children[0];
		// A child whose record names its file (Vibe) needs no lookup; latestProjectChild uses it.
		if (!child || child.sessionFile || sessionsById.has(child.sessionId) || sessionsById.has(child.sessionId.toLowerCase())) { return; }
		const file = copilotSessionEventsPath(child.sessionId, home);
		try {
			await fs.promises.access(file);
			files.set(child.sessionId, file);
		} catch { /* no local event log */ }
	}));
	return files;
}

/** The project's most recently active child, linked to its session file when analysed. */
export function latestProjectChild(record: CopilotProjectRecord, deps: Pick<CopilotProjectInsightDeps, 'sessionsById' | 'childFiles'>): SessionRelationRef | undefined {
	const child = record.children[0];
	if (!child) { return undefined; }
	const analysed = deps.sessionsById.get(child.sessionId) ?? deps.sessionsById.get(child.sessionId.toLowerCase());
	const sessionFile = analysed?.file ?? deps.childFiles?.get(child.sessionId) ?? child.sessionFile;
	return {
		uuid: child.sessionId,
		name: child.title || analysed?.sessionData.title || child.sessionId,
		...(sessionFile ? { sessionFile } : {}),
		...(child.lastActivity ? { lastActivity: child.lastActivity } : {}),
	};
}

function childTotals(
	record: CopilotProjectRecord, deps: CopilotProjectInsightDeps, coordinatorIds: ReadonlySet<string>,
): Pick<CopilotProjectInsight, 'childTokens' | 'childCostUsd' | 'childCompactions' | 'childrenActiveLast7Days' | 'nestedCoordinatorCostUsd'> {
	const recentCutoff = deps.now.getTime() - RECENT_CHILD_DAYS * DAY_MS;
	const totals = { childTokens: 0, childCostUsd: 0, childCompactions: 0, childrenActiveLast7Days: 0 };
	let nestedCoordinatorCostUsd = 0;
	for (const child of record.children) {
		const at = child.lastActivity ? Date.parse(child.lastActivity) : NaN;
		if (Number.isFinite(at) && at >= recentCutoff) { totals.childrenActiveLast7Days++; }
		const analysed = lookup(deps, child.sessionId);
		if (!analysed) { continue; }
		totals.childTokens += sessionTokens(analysed.sessionData);
		const cost = deps.sessionCost(analysed.sessionData);
		totals.childCostUsd += cost;
		totals.childCompactions += deps.compactions(analysed.sessionData);
		// A child that coordinates a listed project of its own (a nested Vibe coordinator) has its
		// cost in that project's row too: noted, so a sum over all rows can leave it out once.
		if (coordinatorIds.has(child.sessionId.toLowerCase())) { nestedCoordinatorCostUsd += cost; }
	}
	return nestedCoordinatorCostUsd > 0 ? { ...totals, nestedCoordinatorCostUsd } : totals;
}

/** What the coordinator's own log (or, without one, data.db) says about its use and cost. */
function coordinatorTotals(record: CopilotProjectRecord, data: SessionFileCache | undefined, deps: CopilotProjectInsightDeps): Pick<CopilotProjectInsight, 'activeDays' | 'spanMs' | 'interactions' | 'totalTokens' | 'costUsd' | 'compactions' | 'agentMergeCostUsd'> {
	const dbTokens = record.inputTokens + record.outputTokens;
	const span = spanMs(data?.firstInteraction ?? record.createdAt, data?.lastInteraction ?? record.lastActivity);
	const totals = {
		activeDays: 0, interactions: 0, totalTokens: dbTokens, costUsd: record.exactCostUsd ?? 0, compactions: 0,
		...(record.agentMergeCostUsd ? { agentMergeCostUsd: record.agentMergeCostUsd } : {}),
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
export function buildCopilotProjectInsight(
	record: CopilotProjectRecord, deps: CopilotProjectInsightDeps, coordinatorIds: ReadonlySet<string> = new Set(),
): CopilotProjectInsight {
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
		...childTotals(record, deps, coordinatorIds),
		handoffs: record.handoffs,
		activeSubscriptions: record.activeSubscriptions,
		...(latestChild ? { latestChild } : {}),
		...(record.source ? { source: record.source } : {}),
	};
}

/** Insight rows for every Project, most recently active first. Empty when there are none. */
export function buildCopilotProjectInsights(records: readonly CopilotProjectRecord[], deps: CopilotProjectInsightDeps): CopilotProjectInsight[] {
	const coordinatorIds = new Set(records.map(r => r.sessionId.toLowerCase()));
	return records
		.map(record => buildCopilotProjectInsight(record, deps, coordinatorIds))
		.sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''));
}
