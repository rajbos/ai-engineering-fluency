/**
 * Counts the sessions other environments uploaded to the private usage repository in this machine's
 * own totals (docs/specs/private-repo-sync.md). Host-neutral: the caller supplies the copy of the
 * repository and the IDs of the sessions it already counts.
 *
 * A session is counted once. The caller's own reading always wins, so this machine's uploads and
 * sessions it shares with a container are left out, and of several environments that uploaded one
 * session the highest total counts, as in the Environments view.
 */
import { addDailyStats } from './chartDataBuilder';
import { sessionCountsAsSession } from './sessionCounting';
import { accumulatePeriod, addSessionToDailyStats, COPILOT_EDITOR_NAMES, normalizeEditorLabel, sortedDailyStats, type AggregateResult, type UtcDateRanges } from './statsHelpers';
import { TASK_CATEGORIES, type TaskCategory, type TaskCategoryBreakdown } from './taskClassification';
import type { DailyTokenStats, ModelUsage, SyncedPeriodUsage } from './types';
import type { UsageSyncLines, UsageSyncRow } from './usageSync';
import { combineSessions, storedUsage, type SyncedUsageCopy } from './usageSyncReport';
import { isUnsafeObjectKey } from './utils/protoGuard';
import { repositoryIdentity } from './workspaceGrouping';

/** A session that only another environment, or a deleted log of this machine, has. */
export interface SyncedSession {
	id: string;
	editor: string;
	repository?: string;
	/** Whether it is a session of its own; a sub-agent only adds its usage. */
	countsAsSession: boolean;
	rows: readonly UsageSyncRow[];
	/** Absent when its environment uploaded with a version that did not send these yet. */
	tasks?: TaskCategoryBreakdown;
	lines?: UsageSyncLines;
}

/** The uploaded shares as local sessions have them, without kinds of task this version does not know. */
function taskShares(tasks: Record<string, number> | undefined): TaskCategoryBreakdown | undefined {
	const shares = Object.fromEntries(TASK_CATEGORIES.map(task => [task, tasks && Object.hasOwn(tasks, task) ? tasks[task] : 0])) as TaskCategoryBreakdown;
	return Object.values(shares).some(share => share > 0) ? shares : undefined;
}

function largestShare(shares: TaskCategoryBreakdown): TaskCategory {
	return TASK_CATEGORIES.reduce((largest, task) => (shares[task] > shares[largest] ? task : largest));
}

/** The row's models as local sessions have them. Which session used a model is counted by the day it ran. */
function modelUsageOf(row: UsageSyncRow): ModelUsage {
	return Object.fromEntries(Object.entries(row.models).map(([model, usage]) => [model, { ...usage, sessions: 0 }]));
}

/** The sessions in the repository that are not in `localSessions` (IDs from syncSessionId()). */
export function syncedSessionsElsewhere(copy: SyncedUsageCopy, localSessions: ReadonlySet<string>): SyncedSession[] {
	return [...combineSessions(storedUsage(copy))].flatMap(([id, { rows, tokens, interactions }]) => {
		if (localSessions.has(id)) { return []; }
		const editor = normalizeEditorLabel(rows[0].editor);
		const repository = rows.find(row => row.repository)?.repository;
		const tasks = taskShares(rows.find(row => row.tasks)?.tasks);
		const lines = rows.find(row => row.lines)?.lines;
		return [{
			id, rows, ...(repository ? { repository } : {}), ...(tasks ? { tasks } : {}), ...(lines ? { lines } : {}),
			editor: isUnsafeObjectKey(editor) ? 'Unknown' : editor,
			countsAsSession: !rows.some(row => row.parent) && sessionCountsAsSession({ tokens, interactions }),
		}];
	});
}

export type SyncedPeriods = Record<'today' | 'month' | 'lastMonth' | 'last30Days', SyncedPeriodUsage>;

function periodsOfDay(day: string, dates: UtcDateRanges): Array<keyof SyncedPeriods> {
	return [
		...(day >= dates.last30DaysUtcStartKey ? ['last30Days' as const] : []),
		...(day >= dates.monthUtcStartKey ? ['month' as const] : []),
		...(day === dates.todayUtcKey ? ['today' as const] : []),
		...(day >= dates.lastMonthUtcStartKey && day <= dates.lastMonthUtcEndKey ? ['lastMonth' as const] : []),
	];
}

/**
 * Adds the sessions to the period totals and returns how much of each period they are. The per-day
 * stats stay as they were: views that compare days with this machine's sessions read those.
 */
export function addSyncedSessions(totals: AggregateResult, sessions: readonly SyncedSession[], dates: UtcDateRanges): SyncedPeriods {
	const none = (): SyncedPeriodUsage => ({ sessions: 0, tokens: 0, costUsd: 0 });
	const added: SyncedPeriods = { today: none(), month: none(), lastMonth: none(), last30Days: none() };
	const accumulators = { today: totals.todayStats, month: totals.monthStats, lastMonth: totals.lastMonthStats, last30Days: totals.last30DaysStats };
	for (const { editor, countsAsSession, rows } of sessions) {
		const counted = new Set<keyof SyncedPeriods>();
		// The uploaded cost has the exact Copilot billing. Others are estimated here, as for local sessions.
		const isCopilot = COPILOT_EDITOR_NAMES.has(editor);
		for (const row of rows) {
			const cached = Object.values(row.models).reduce((sum, model) => sum + (model.cachedReadTokens ?? 0), 0);
			for (const period of periodsOfDay(row.day, dates)) {
				const isNew = countsAsSession && !counted.has(period);
				counted.add(period);
				// No text-based estimate is uploaded. As neither estimated nor actual tokens these
				// leave the service overhead, a comparison of the two, to the sessions that have both.
				accumulatePeriod(accumulators[period], row.tokens, 0, 0, row.thinkingTokens ?? 0, cached, row.interactions, isNew, editor, modelUsageOf(row), isCopilot ? row.costUsd : undefined);
				added[period].sessions += isNew ? 1 : 0;
				added[period].tokens += row.tokens;
				added[period].costUsd += row.costUsd;
			}
		}
	}
	return added;
}

/** The sessions per day, under the name `repositories` has for their repository. */
function syncedDays(sessions: readonly SyncedSession[], repositories: ReadonlyMap<string, string>): DailyTokenStats[] {
	const days = new Map<string, DailyTokenStats>();
	for (const { id, editor, repository, countsAsSession, rows, tasks, lines } of sessions) {
		const tokens = rows.reduce((sum, row) => sum + row.tokens, 0);
		const interactions = rows.reduce((sum, row) => sum + row.interactions, 0);
		const perDay = <T>(pick: (row: UsageSyncRow) => T): Record<string, T> => Object.fromEntries(rows.map(row => [row.day, pick(row)]));
		addSessionToDailyStats(days, {
			// Only used to count the session once, and a sub-agent's path keeps it from counting as one.
			file: countsAsSession ? `synced/${id}` : `synced/subagents/${id}`,
			editorType: editor,
			repository: repository && (repositories.get(repository) ?? repository),
			tokens, interactions, modelUsage: {},
			dailyFractions: tokens > 0 ? perDay(row => row.tokens / tokens) : {},
			dailyInteractions: perDay(row => row.interactions),
			dailyModelUsage: perDay(modelUsageOf),
			...(tasks ? { taskCategory: largestShare(tasks), taskCategoryShares: tasks } : {}),
			...(lines ? { linesAdded: lines.added, linesRemoved: lines.removed } : {}),
		});
	}
	return sortedDailyStats(days);
}

/** The days of sessions whose kind of task was not uploaded. It is unknown, and would show as "Conversation". */
function withoutTasks(days: DailyTokenStats[]): DailyTokenStats[] {
	for (const day of days) {
		delete day.taskCategoryTokens;
		delete day.taskCategorySessions;
		delete day.taskCategoryModelUsage;
	}
	return days;
}

/** This machine's days with the sessions added, for the Chart. `local` is not changed. */
export function withSyncedDays(local: DailyTokenStats[], sessions: readonly SyncedSession[]): DailyTokenStats[] {
	if (sessions.length === 0) { return local; }
	// Local repositories are remotes as git has them, uploaded ones are normalized.
	const repositories = new Map(local.flatMap(day => Object.keys(day.repositoryUsage)).flatMap((name): Array<[string, string]> => {
		const identity = repositoryIdentity(name);
		return identity ? [[identity, name]] : [];
	}));
	const days = new Map(local.map(day => [day.date, day]));
	const added = [
		...syncedDays(sessions.filter(session => session.tasks), repositories),
		...withoutTasks(syncedDays(sessions.filter(session => !session.tasks), repositories)),
	];
	for (const day of added) {
		const own = days.get(day.date);
		days.set(day.date, own ? addDailyStats(own, day) : day);
	}
	return sortedDailyStats(days);
}
