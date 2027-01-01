/**
 * The rows a session gets in the private usage repository (docs/specs/private-repo-sync.md): one
 * per day it was used. Shared by the CLI and the VS Code extension: the same session must give the
 * same rows in both, as they upload to the same files.
 */
import { toLocalDayKey } from './utils/dayKeys';
import { getPricingSourceForEditor } from './chartDataBuilder';
import type { ImportedSessionNumbers } from './extensionSessionCache';
import modelPricingData from './modelPricing.json';
import { sessionContributesToTotals } from './sessionCounting';
import { dailyRollupsFromCliData } from './sessionDailyRollups';
import { sessionLocFromUsageAnalysis } from './statsHelpers';
import { resolveSessionTaskAttribution } from './taskClassification';
import { calculateEstimatedCost, NANO_AIU_TO_DOLLARS } from './tokenEstimation';
import type { DailyRollupEntry, ModelPricing, ModelUsage, SessionUsageAnalysis } from './types';
import { apportion, syncParentSessionId, syncSessionId, syncTitle, withSessionDetails, type UsageSyncActivity, type UsageSyncModel, type UsageSyncRow } from './usageSync';
import { isUnsafeObjectKey } from './utils/protoGuard';
import { sanitizeForDisplay } from './utils/terminalSanitize';
import { repositoryIdentity } from './workspaceGrouping';

const modelPricing = modelPricingData.pricing as Record<string, ModelPricing>;

/** A parsed session with what `sync` needs beyond its numbers. */
export interface SyncableSession extends ImportedSessionNumbers {
	file: string;
	editorSource: string;
	syncDetails?: { title?: string; lastActivity?: string; activity?: UsageSyncActivity };
}

/** Tools whose session title is a name the user or the tool gave it. Others can fall back to the text of the first prompt. */
const TOOLS_WITH_REAL_TITLES = new Set(['claudecode']);

/**
 * What `sync` uploads of a session's metadata. `adapterId` is the adapter that handles the file.
 * The logs of Copilot Chat and Copilot CLI have no adapter that reads the time of the last event,
 * so it is left out for them: only the session database has it.
 */
export function syncSessionDetails(adapterId: string | undefined, file: string, meta: { title?: string | null; lastInteraction?: string | null } | undefined): { title?: string; lastActivity?: string } {
	const hasLastActivity = adapterId !== undefined && adapterId !== 'copilotchat' && (adapterId !== 'copilotcli' || file.includes('#'));
	return {
		...(meta?.title && TOOLS_WITH_REAL_TITLES.has(adapterId ?? '') ? { title: meta.title } : {}),
		...(meta?.lastInteraction && hasLastActivity ? { lastActivity: meta.lastInteraction } : {}),
	};
}

const MAX_TOOL_NAME_LENGTH = 100;

/** Calls per tool. Names that start with `__` are not tools: slash commands the user typed, and automatic compactions. */
function syncToolCalls({ toolCalls, mcpTools }: Partial<SessionUsageAnalysis>): Record<string, number> {
	const calls = new Map<string, number>();
	for (const [tool, count] of [...Object.entries(toolCalls?.byTool ?? {}), ...Object.entries(mcpTools?.byTool ?? {})]) {
		const name = sanitizeForDisplay(tool).slice(0, MAX_TOOL_NAME_LENGTH);
		if (!name || name.startsWith('__') || isUnsafeObjectKey(name) || !(count > 0)) { continue; }
		calls.set(name, (calls.get(name) ?? 0) + Math.round(count));
	}
	// In a fixed order, so the same session gives the same row in both hosts.
	return Object.fromEntries([...calls].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** What `sync` uploads about what a session did, attributed as the Chart attributes it for local sessions. */
export function syncActivity(analysis: SessionUsageAnalysis | undefined, title?: string | null): UsageSyncActivity {
	if (!analysis) { return {}; }
	const { taskCategory, taskCategoryShares } = resolveSessionTaskAttribution(analysis, title);
	const shares = Object.entries(taskCategoryShares ?? { [taskCategory]: 1 }).filter(([, share]) => share > 0);
	const { linesAdded, linesRemoved } = sessionLocFromUsageAnalysis(analysis);
	const tools = syncToolCalls(analysis);
	return {
		...(shares.length > 0 ? { tasks: Object.fromEntries(shares.map(([task, share]) => [task, Math.round(share * 1000) / 1000])) } : {}),
		...(linesAdded !== undefined && linesRemoved !== undefined ? { lines: { added: linesAdded, removed: linesRemoved } } : {}),
		...(Object.keys(tools).length > 0 ? { tools } : {}),
	};
}

/** VS Code can tell which app started a Copilot CLI session. The CLI can't, so that is not uploaded. */
function syncEditor(editor: string): string {
	return editor === 'MS Scout (Copilot CLI)' ? 'Copilot CLI' : editor;
}

const MODEL_COUNTS = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cacheCreationTokens', 'cacheCreation1hTokens'] as const;

/** A model's tokens in parts that don't overlap: input includes the cache tokens, and cache writes include the 1-hour ones. */
function tokenParts(usage: ModelUsage[string]): number[] {
	const read = usage.cachedReadTokens ?? 0;
	const written = usage.cacheCreationTokens ?? 0;
	const written1h = Math.min(usage.cacheCreation1hTokens ?? 0, written);
	return [Math.max(0, usage.inputTokens - read - written), read, written - written1h, written1h, usage.outputTokens];
}

/** Whether the parts are the whole usage. They are not when there are more cached tokens than input. */
function partsAddUp(usage: ModelUsage[string]): boolean {
	return tokenParts(usage).reduce((a, b) => a + b, 0) === usage.inputTokens + usage.outputTokens;
}

/** Whether rounding each day left the days off: from the session's counts, or with more cached tokens than input. */
function isRoundingGap(total: ModelUsage[string], days: ReadonlyArray<ModelUsage[string]>): boolean {
	const gaps = MODEL_COUNTS.map(count => Math.abs((total[count] ?? 0) - days.reduce((sum, day) => sum + (day[count] ?? 0), 0)));
	return (gaps.some(gap => gap > 0) || !days.every(partsAddUp)) && gaps.every(gap => gap <= days.length);
}

/**
 * Each day's models, adding up to the session's. The day split rounds every day on its own, which
 * can leave the days a few tokens off; a larger difference is not rounding and is left alone.
 * The parts are split, not the counts, so no day gets more cached tokens than it has input.
 */
function dayModels(days: readonly DailyRollupEntry[], session: ModelUsage, fractions: readonly number[]): ModelUsage[] {
	const result: ModelUsage[] = days.map(day => Object.fromEntries(Object.entries(day.modelUsage).map(([model, usage]) => [model, { ...usage }])));
	for (const [model, total] of Object.entries(session)) {
		const usedDays = [...result.keys()].filter(i => Object.hasOwn(result[i], model));
		const used = usedDays.map(i => result[i][model]);
		// A source that itself reports more cached tokens than input can't be split this way.
		if (!partsAddUp(total) || !isRoundingGap(total, used)) { continue; }
		const dayParts = used.map(tokenParts);
		const split = tokenParts(total).map((part, p) => apportion(part, dayParts.map(day => day[p]), usedDays.map(i => fractions[i])));
		used.forEach((usage, i) => {
			const [uncached, read, written5m, written1h, output] = split.map(days => days[i]);
			Object.assign(usage, {
				inputTokens: uncached + read + written5m + written1h,
				outputTokens: output,
				cachedReadTokens: read,
				cacheCreationTokens: written5m + written1h,
				cacheCreation1hTokens: written1h,
			});
		});
	}
	return result;
}

function syncModels(modelUsage: ModelUsage): Record<string, UsageSyncModel> {
	return Object.fromEntries(Object.entries(modelUsage).map(([model, usage]) => [model, {
		inputTokens: Math.round(usage.inputTokens),
		outputTokens: Math.round(usage.outputTokens),
		...(usage.cachedReadTokens ? { cachedReadTokens: Math.round(usage.cachedReadTokens) } : {}),
		...(usage.cacheCreationTokens ? { cacheCreationTokens: Math.round(usage.cacheCreationTokens) } : {}),
		...(usage.cacheCreation1hTokens ? { cacheCreation1hTokens: Math.round(usage.cacheCreation1hTokens) } : {}),
	}]));
}

/** The day's exact Copilot charge when there is one, else an estimate from the models that are uploaded. */
function dayCostUsd(rollup: DailyRollupEntry, models: ModelUsage, editor: string): number {
	const cost = rollup.copilotExactCostDollars ?? calculateEstimatedCost(models, modelPricing, getPricingSourceForEditor(editor));
	return Math.round(cost * 1_000_000) / 1_000_000;
}

/** Whether the session has usage to upload. Copilot can also bill one that has no tokens at all. */
export function hasUsageToSync(data: SyncableSession): boolean {
	return data.copilotNanoAiu > 0
		|| Object.values(data.dailyRollups ?? {}).some(day => (day.copilotExactCostDollars ?? 0) > 0)
		|| sessionContributesToTotals({ tokens: data.tokens, interactions: data.interactions, file: data.file });
}

/** Copilot can bill a day without tokens or turns, and a small model count can land on a day without either. */
function hasCounts(row: UsageSyncRow): boolean {
	return row.tokens > 0 || row.interactions > 0 || row.costUsd > 0
		|| Object.values(row.models).some(model => Object.values(model).some(count => count > 0));
}

/**
 * A session without dated usage gets the day its file changed, and for one in a database that is any
 * day another session was used. Its usage can't be later than its last activity, so it goes there.
 * Otherwise it would move to another month, and one host's month could hold it next to the other's.
 */
function datedRows(rows: UsageSyncRow[], lastActivity: string | undefined): UsageSyncRow[] {
	const last = new Date(lastActivity ?? NaN);
	if (rows.length !== 1 || Number.isNaN(last.getTime())) { return rows; }
	const lastDay = toLocalDayKey(last);
	return rows[0].day > lastDay ? [{ ...rows[0], day: lastDay }] : rows;
}

/** One row per day the session was used. */
export function buildSessionUsageRows(data: SyncableSession, repository: string | undefined, homeDir: string, withTitle: boolean): UsageSyncRow[] {
	const exactCost = data.copilotNanoAiu > 0 ? data.copilotNanoAiu * NANO_AIU_TO_DOLLARS : undefined;
	const session = syncSessionId(data.file, homeDir);
	// Drops local remotes and any credential in the URL.
	const identity = repositoryIdentity(repository);
	const total = data.actualTokens > 0 ? data.actualTokens : data.tokens;
	const useActual = total === data.actualTokens;
	const days = Object.entries(dailyRollupsFromCliData(data, exactCost));
	// The unrounded split, for counts so small that every day rounds to 0.
	const fractions = days.map(([day]) => (Object.hasOwn(data.dailyFractions, day) ? data.dailyFractions[day] : 0));
	const turns = apportion(Math.max(0, data.interactions), days.map(([, rollup]) => rollup.interactions), fractions);
	const tokens = apportion(total, days.map(([, rollup]) => (useActual ? rollup.actualTokens : rollup.tokens)), fractions);
	const models = dayModels(days.map(([, rollup]) => rollup), data.modelUsage, fractions);
	const rows = days
		.map(([day, rollup], i): UsageSyncRow => ({
			session,
			day,
			editor: syncEditor(data.editorSource),
			...(identity ? { repository: identity } : {}),
			interactions: turns[i],
			tokens: tokens[i],
			costUsd: dayCostUsd(rollup, models[i], data.editorSource),
			...(rollup.thinkingTokens > 0 ? { thinkingTokens: Math.round(rollup.thinkingTokens) } : {}),
			models: syncModels(models[i]),
		}))
		.filter(hasCounts);
	return withSessionDetails(datedRows(rows, data.syncDetails?.lastActivity), {
		title: withTitle ? syncTitle(data.syncDetails?.title) : undefined,
		lastActivity: data.syncDetails?.lastActivity,
		parent: syncParentSessionId(data.file, homeDir),
		...data.syncDetails?.activity,
	});
}
