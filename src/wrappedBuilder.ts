/**
 * "Wrapped": a year-in-review story built from the session cache.
 *
 * One payload feeds the Wrapped webview: per period (calendar year, last 90 days, last 30
 * days) the totals, the day-by-day series the 3D skyline is drawn from, the rankings (models,
 * tools, editors, repositories, languages), the rhythm (weekday and hour of day), a usage
 * archetype and a first-month versus latest-month comparison.
 *
 * Two sources, deliberately kept apart:
 * - Token, model, editor, repository and lines-of-code figures come from the same per-day
 *   aggregation every other view uses ({@link addSessionToDailyStats}), so a Wrapped total
 *   matches the Chart view for the same days.
 * - Habit figures (tools, modes, autonomy, corrections, session length) come from each
 *   session's `usageAnalysis`, attributed to the session's last active day. Sessions whose log
 *   file is gone keep their tokens (usage history) but have no analysis, so
 *   {@link WrappedHabits.analyzedSessions} says how many sessions the habit figures cover.
 *
 * Editor-neutral: no `vscode` import; pricing and tool names are injected.
 */
import type { DailyTokenStats, LanguageUsage, ModelPricing, ModelUsage, SessionFileCache, SessionUsageAnalysis } from './types';
import { addLanguageUsage, addModelUsage, addSessionToDailyStats, preferActualTokens, sortedDailyStats } from './statsHelpers';
import { countDistinctSessions, sessionContributesToTotals, sessionCountsAsSession } from './sessionCounting';
import { agentSurfaceInteractions } from './surfaceProfile';
import { calculateEstimatedCost } from './tokenEstimation';
import { calculateEnvironmentalImpact } from './environmentalImpact';
import { addDaysUtc, getDayKeysInclusive, toLocalDayKey } from './utils/dayKeys';
import { isUnsafeObjectKey } from './utils/protoGuard';
import { lookupKnownToolName } from './utils/toolUtils';
import { getBundledModelDisplayName } from './modelDisplayNames';
import { getModelLookupCandidates } from './webview/shared/modelUtils';
import { getRepoDisplayName } from './workspaceHelpers';
import { WRAPPED_PERIOD_IDS } from './wrappedData';
import { getEditorProduct, getModelFamily, groupRepositories } from './wrappedGroups';
import type {
	WrappedArchetype, WrappedArchetypeId, WrappedChronotype, WrappedData, WrappedHabits, WrappedJourneyPoint, WrappedPeriodData,
	WrappedModelHighlights, WrappedMonth, WrappedPeriodId, WrappedRankedItem, WrappedRhythm, WrappedStreak, WrappedTotals,
} from './wrappedData';

export * from './wrappedData';

/** Rough size of a novel in tokens (about 90,000 words), for the scale comparison. */
export const TOKENS_PER_NOVEL = 120_000;
const RANKING_LIMIT = 5;
/** A month needs this many active days before the journey slide compares it. */
const JOURNEY_MIN_ACTIVE_DAYS = 3;
/** The closing stretch a rising model family is measured over, per period. */
const RISING_RECENT_DAYS: Record<WrappedPeriodId, number> = { year: 90, last90: 30, last30: 10 };
/** A family is rising when it holds at least this share of the closing stretch and gained at least this much. */
const RISING_MIN_SHARE = 0.05;
const RISING_MIN_GAIN = 0.05;
/** A family counts as "tried" below this share of the period's tokens, on at most this many days. */
const TRIED_MAX_SHARE = 0.05;
const TRIED_MAX_DAYS = 14;
/** Below this score no specific archetype is claimed and the balanced one is used. */
const ARCHETYPE_THRESHOLD = 0.4;

/** One session as the builder needs it: the cache entry plus what the host knows about the file. */
export interface WrappedSessionInput {
	editor: string;
	session: SessionFileCache;
	/** The session's file or virtual path; identifies sub-agent transcripts and de-duplicates multi-day sessions. */
	sessionFile?: string;
	/** Name of the scheduled automation this session is a run of, when the host knows it is one: a run is not a request the user typed. */
	automation?: string;
}

export interface WrappedBuildOptions {
	now: Date;
	modelPricing: { [model: string]: ModelPricing };
	toolNameMap: Record<string, string>;
	/** Local hour (0-23) of a timestamp; injectable so tests do not depend on the host time zone. */
	localHour?: (timestampMs: number) => number;
}

/** A session reduced to what the per-period habit figures read. */
interface HabitSession {
	lastDay: string;
	tokens: number;
	countsAsSession: boolean;
	firstInteractionMs: number;
	subAgentCalls: number;
	truncations: number;
	maxRequestInputTokens: number;
	/** Task category to share of the session, or empty when the session was never classified. */
	taskShares: Record<string, number>;
	analysis: SessionUsageAnalysis | undefined;
	/** The model families the session used. */
	modelFamilies: string[];
}

interface HabitAccumulator {
	sessions: number;
	analyzedSessions: number;
	toolCalls: number;
	tools: Record<string, number>;
	mcpCalls: number;
	mcpServers: Record<string, number>;
	skillCalls: number;
	ask: number;
	agentic: number;
	cli: number;
	customAgent: number;
	autonomous: number;
	autonomyTotal: number;
	userCorrections: number;
	contextReferences: number;
	subAgentCalls: number;
	longestSessionMs: number;
	biggestSessionTokens: number;
	skills: Record<string, number>;
	truncations: number;
	truncatedSessions: number;
	biggestRequestTokens: number;
	singleFileSessions: number;
	multiFileSessions: number;
	editedFiles: number;
	tasks: Record<string, number>;
}

const CONTEXT_REFERENCE_FIELDS = [
	'file', 'selection', 'implicitSelection', 'symbol', 'codebase', 'workspace', 'terminal', 'vscode',
	'terminalLastCommand', 'terminalSelection', 'clipboard', 'changes', 'outputPanel', 'problemsPanel', 'pullRequest',
] as const;

function safeDivide(numerator: number, denominator: number): number {
	return denominator > 0 ? numerator / denominator : 0;
}

/** The day keys a session was active on with each day's share of its tokens. */
export function dailyFractionsOf(input: WrappedSessionInput): Record<string, number> {
	const { session } = input;
	const fractions: Record<string, number> = {};
	const rollups = Object.entries(session.dailyRollups ?? {}).filter(([day]) => !isUnsafeObjectKey(day));
	const dayTokens = rollups.map(([day, rollup]): [string, number] => [day, preferActualTokens(rollup.actualTokens, rollup.tokens)]);
	const total = dayTokens.reduce((sum, [, tokens]) => sum + tokens, 0);
	if (total > 0) {
		for (const [day, tokens] of dayTokens) { fractions[day] = tokens / total; }
		return fractions;
	}
	// No per-day rollup: the whole session lands on its last activity day, as in aggregatePeriodStats().
	const lastMs = session.lastInteraction ? Date.parse(session.lastInteraction) : NaN;
	const last = new Date(Number.isNaN(lastMs) ? session.mtime : lastMs);
	if (!Number.isNaN(last.getTime())) { fractions[toLocalDayKey(last)] = 1; }
	return fractions;
}

/** Where a session lands in the review. */
export interface WrappedSessionPlacement {
	tokens: number;
	/** Each active day's share of the session's tokens. */
	dailyFractions: Record<string, number>;
	/** The day its habit figures and takeaways are attributed to. */
	lastDay: string;
	/** A session of its own, as opposed to a sub-agent transcript that only adds tokens. */
	countsAsSession: boolean;
}

/** Places a session in the review, or null when it adds nothing to the totals or has no day to land on. */
export function placeWrappedSession(input: WrappedSessionInput): WrappedSessionPlacement | null {
	const { session } = input;
	const tokens = preferActualTokens(session.actualTokens, session.tokens);
	const countable = { tokens, interactions: session.interactions, file: input.sessionFile };
	if (!sessionContributesToTotals(countable)) { return null; }
	const dailyFractions = dailyFractionsOf(input);
	const lastDay = Object.keys(dailyFractions).sort().at(-1);
	return lastDay ? { tokens, dailyFractions, lastDay, countsAsSession: sessionCountsAsSession(countable) } : null;
}

/** Folds every session into the per-day map and keeps the reduced form the habit figures need. */
function collectSessions(inputs: readonly WrappedSessionInput[]): { days: DailyTokenStats[]; habitSessions: HabitSession[] } {
	const dailyStatsMap = new Map<string, DailyTokenStats>();
	const habitSessions: HabitSession[] = [];
	for (const input of inputs) {
		const { session } = input;
		const placement = placeWrappedSession(input);
		if (!placement) { continue; }
		const { tokens, dailyFractions, lastDay, countsAsSession } = placement;
		addSessionToDailyStats(dailyStatsMap, {
			editorType: input.editor,
			repository: session.repository,
			tokens,
			interactions: session.interactions,
			modelUsage: session.modelUsage,
			dailyFractions,
			linesAdded: session.linesAdded,
			linesRemoved: session.linesRemoved,
			languageUsage: session.languageUsage,
			file: input.sessionFile,
		});
		habitSessions.push({
			lastDay,
			tokens,
			countsAsSession,
			firstInteractionMs: session.firstInteraction ? Date.parse(session.firstInteraction) : NaN,
			subAgentCalls: session.subAgentCalls ?? 0,
			truncations: session.truncationCount ?? 0,
			maxRequestInputTokens: session.maxRequestInputTokens ?? 0,
			taskShares: taskSharesOf(session),
			analysis: session.usageAnalysis,
			modelFamilies: sessionModelFamilies(session),
		});
	}
	return { days: sortedDailyStats(dailyStatsMap), habitSessions };
}

function sessionModelFamilies(session: SessionFileCache): string[] {
	const families = new Set<string>();
	for (const [model, usage] of Object.entries(session.modelUsage ?? {})) {
		if (isUnsafeObjectKey(model) || model === 'unknown' || !(usage.inputTokens + usage.outputTokens > 0)) { continue; }
		families.add(getModelFamily(model));
	}
	return [...families];
}

/** The session's task mix: its per-task shares, else its single category, else nothing (never a guessed default). */
function taskSharesOf(session: SessionFileCache): Record<string, number> {
	const shares: Record<string, number> = {};
	for (const [category, share] of Object.entries(session.taskCategoryShares ?? {})) {
		if (!isUnsafeObjectKey(category) && share > 0) { shares[category] = share; }
	}
	const total = Object.values(shares).reduce((sum, share) => sum + share, 0);
	if (total > 0) {
		for (const category of Object.keys(shares)) { shares[category] /= total; }
		return shares;
	}
	return session.taskCategory && !isUnsafeObjectKey(session.taskCategory) ? { [session.taskCategory]: 1 } : {};
}

function addCounts(target: Record<string, number>, source: Record<string, number> | undefined): void {
	for (const [key, count] of Object.entries(source ?? {})) {
		if (isUnsafeObjectKey(key) || !(count > 0)) { continue; }
		target[key] = (target[key] ?? 0) + count;
	}
}

function makeHabitAccumulator(): HabitAccumulator {
	return {
		sessions: 0, analyzedSessions: 0, toolCalls: 0, tools: {}, mcpCalls: 0, mcpServers: {}, skillCalls: 0,
		ask: 0, agentic: 0, cli: 0, customAgent: 0, autonomous: 0, autonomyTotal: 0, userCorrections: 0,
		contextReferences: 0, subAgentCalls: 0, longestSessionMs: 0, biggestSessionTokens: 0,
		skills: {}, truncations: 0, truncatedSessions: 0, biggestRequestTokens: 0,
		singleFileSessions: 0, multiFileSessions: 0, editedFiles: 0, tasks: {},
	};
}

/**
 * Adds a session's prompts per mode. Agentic is every agent surface: the agent, plan and custom
 * agent modes, terminal CLIs, and the surfaces counted apart from `cli` (`cliApp` for the Copilot
 * app, `claudeDesktop`, `claudeVsCode`); those are separate buckets, not subsets of `cli`.
 * `acc.cli` stays terminal-only, since it is what makes a Terminal Native: a desktop app or an
 * IDE is not a terminal.
 */
function addModes(acc: HabitAccumulator, modes: SessionUsageAnalysis['modeUsage'] | undefined): void {
	if (!modes) { return; }
	const customAgent = modes.customAgent ?? 0;
	acc.ask += modes.ask ?? 0;
	acc.cli += modes.cli ?? 0;
	acc.customAgent += customAgent;
	acc.agentic += (modes.agent ?? 0) + (modes.plan ?? 0) + customAgent + agentSurfaceInteractions(modes);
}

function addAutonomy(acc: HabitAccumulator, autonomy: SessionUsageAnalysis['autonomyUsage']): void {
	if (!autonomy) { return; }
	acc.autonomous += autonomy.autonomous;
	acc.autonomyTotal += autonomy.autonomous + autonomy.supervised + autonomy.plan + autonomy.other;
}

function addToolUse(acc: HabitAccumulator, analysis: SessionUsageAnalysis): void {
	acc.toolCalls += analysis.toolCalls?.total ?? 0;
	addCounts(acc.tools, analysis.toolCalls?.byTool);
	acc.mcpCalls += analysis.mcpTools?.total ?? 0;
	addCounts(acc.mcpServers, analysis.mcpTools?.byServer);
	acc.skillCalls += analysis.skillCalls?.total ?? 0;
	addCounts(acc.skills, analysis.skillCalls?.byName);
}

function addAnalysis(acc: HabitAccumulator, analysis: SessionUsageAnalysis): void {
	acc.analyzedSessions += 1;
	addToolUse(acc, analysis);
	addModes(acc, analysis.modeUsage);
	addAutonomy(acc, analysis.autonomyUsage);
	acc.userCorrections += analysis.correctionCounts?.userCorrections ?? 0;
	const refs = analysis.contextReferences;
	if (refs) { for (const field of CONTEXT_REFERENCE_FIELDS) { acc.contextReferences += refs[field] ?? 0; } }
	acc.longestSessionMs = Math.max(acc.longestSessionMs, analysis.sessionDuration?.activeDurationMs ?? 0);
	const edits = analysis.editScope;
	if (edits) {
		acc.singleFileSessions += edits.singleFileEdits ?? 0;
		acc.multiFileSessions += edits.multiFileEdits ?? 0;
		acc.editedFiles += edits.totalEditedFiles ?? 0;
	}
}

function accumulateHabits(sessions: readonly HabitSession[]): HabitAccumulator {
	const acc = makeHabitAccumulator();
	for (const session of sessions) {
		if (session.countsAsSession) { acc.sessions += 1; }
		acc.subAgentCalls += session.subAgentCalls;
		acc.biggestSessionTokens = Math.max(acc.biggestSessionTokens, session.tokens);
		acc.truncations += session.truncations;
		if (session.truncations > 0) { acc.truncatedSessions += 1; }
		acc.biggestRequestTokens = Math.max(acc.biggestRequestTokens, session.maxRequestInputTokens);
		for (const [category, share] of Object.entries(session.taskShares)) {
			acc.tasks[category] = (acc.tasks[category] ?? 0) + session.tokens * share;
		}
		if (session.analysis) { addAnalysis(acc, session.analysis); }
	}
	return acc;
}

/** The top entries of a count map, largest first; ties break on the name so the order is stable. */
function rank(counts: Record<string, number>, displayName: (key: string) => string, limit = RANKING_LIMIT): WrappedRankedItem[] {
	const merged = new Map<string, number>();
	for (const [key, value] of Object.entries(counts)) {
		if (!(value > 0)) { continue; }
		const name = displayName(key);
		merged.set(name, (merged.get(name) ?? 0) + value);
	}
	const total = [...merged.values()].reduce((sum, value) => sum + value, 0);
	return [...merged.entries()]
		.sort(([nameA, a], [nameB, b]) => b - a || nameA.localeCompare(nameB))
		.slice(0, limit)
		.map(([name, value]) => ({ name, value, share: safeDivide(value, total) }));
}

function toHabits(acc: HabitAccumulator, toolNameMap: Record<string, string>): WrappedHabits {
	return {
		analyzedSessions: acc.analyzedSessions,
		toolCalls: acc.toolCalls,
		distinctTools: Object.keys(acc.tools).length,
		tools: rank(acc.tools, id => lookupKnownToolName(id, toolNameMap) ?? id),
		mcpCalls: acc.mcpCalls,
		mcpServers: rank(acc.mcpServers, name => name, 3),
		skillCalls: acc.skillCalls,
		askInteractions: acc.ask,
		agenticInteractions: acc.agentic,
		autonomousShare: acc.autonomyTotal > 0 ? acc.autonomous / acc.autonomyTotal : null,
		userCorrections: acc.userCorrections,
		contextReferences: acc.contextReferences,
		subAgentCalls: acc.subAgentCalls,
		longestSessionMs: acc.longestSessionMs,
		biggestSessionTokens: acc.biggestSessionTokens,
		skills: rank(acc.skills, name => name),
		truncations: acc.truncations,
		truncatedSessions: acc.truncatedSessions,
		biggestRequestTokens: acc.biggestRequestTokens,
		editScope: { singleFileSessions: acc.singleFileSessions, multiFileSessions: acc.multiFileSessions, editedFiles: acc.editedFiles },
	};
}

/**
 * Picks the usage archetype: the highest-scoring specific pattern, or the balanced
 * "pair programmer" when none is pronounced. Scores are 0-1 shares, so the rule is readable:
 * mostly ask mode, mostly terminal agents, mostly autonomous, heavy on MCP/skills/custom
 * agents, or heavy on explicit context references.
 */
export function pickArchetype(acc: Pick<HabitAccumulator, 'ask' | 'agentic' | 'cli' | 'customAgent' | 'autonomous' | 'autonomyTotal' | 'mcpCalls' | 'toolCalls' | 'skillCalls' | 'contextReferences' | 'subAgentCalls' | 'sessions' | 'analyzedSessions'>): WrappedArchetype {
	const interactions = acc.ask + acc.agentic;
	const autonomousShare = acc.autonomyTotal > 0 ? acc.autonomous / acc.autonomyTotal : null;
	const scores: Array<[WrappedArchetypeId, number]> = [
		['delegator', Math.min(1, (autonomousShare ?? 0) * 0.8 + Math.min(1, safeDivide(acc.subAgentCalls, acc.sessions)) * 0.4)],
		['toolsmith', Math.min(1, safeDivide(acc.mcpCalls, acc.toolCalls + acc.mcpCalls) * 2 + safeDivide(acc.customAgent + acc.skillCalls, interactions))],
		['contextCurator', Math.min(1, safeDivide(acc.contextReferences, interactions))],
		['terminalNative', safeDivide(acc.cli, interactions) * 0.75],
		['conversationalist', safeDivide(acc.ask, interactions) * 0.75],
	];
	let best: [WrappedArchetypeId, number] = ['pairProgrammer', ARCHETYPE_THRESHOLD];
	for (const candidate of scores) {
		if (candidate[1] > best[1]) { best = candidate; }
	}
	return {
		id: best[0],
		agenticShare: safeDivide(acc.agentic, interactions),
		autonomousShare,
		toolCallsPerSession: safeDivide(acc.toolCalls + acc.mcpCalls, acc.analyzedSessions),
	};
}

/** Monday-first weekday index (0-6) of a `YYYY-MM-DD` key. */
function weekdayIndex(dayKey: string): number {
	return (new Date(`${dayKey}T00:00:00.000Z`).getUTCDay() + 6) % 7;
}

function indexOfMax(values: readonly number[]): number {
	let best = -1;
	for (let i = 0; i < values.length; i++) {
		if (values[i] > 0 && (best === -1 || values[i] > values[best])) { best = i; }
	}
	return best;
}

function chronotypeOf(peakHour: number): WrappedChronotype | null {
	if (peakHour < 0) { return null; }
	if (peakHour >= 5 && peakHour < 9) { return 'earlyBird'; }
	if (peakHour >= 9 && peakHour < 18) { return 'daytime'; }
	if (peakHour >= 18 && peakHour < 22) { return 'evening'; }
	return 'nightOwl';
}

function buildRhythm(days: readonly DailyTokenStats[], sessions: readonly HabitSession[], localHour: (ms: number) => number): WrappedRhythm {
	const weekdayTokens = new Array<number>(7).fill(0);
	for (const day of days) { weekdayTokens[weekdayIndex(day.date)] += day.tokens; }
	const hourSessions = new Array<number>(24).fill(0);
	for (const session of sessions) {
		if (!session.countsAsSession || Number.isNaN(session.firstInteractionMs)) { continue; }
		const hour = localHour(session.firstInteractionMs);
		if (hour >= 0 && hour < 24) { hourSessions[hour] += 1; }
	}
	const peakHour = indexOfMax(hourSessions);
	return { weekdayTokens, topWeekday: indexOfMax(weekdayTokens), hourSessions, peakHour, chronotype: chronotypeOf(peakHour) };
}

/** Longest run of consecutive calendar days with activity; the latest run wins a tie. */
function longestStreak(activeDayKeys: readonly string[]): WrappedStreak | null {
	let best: WrappedStreak | null = null;
	let runStart = '';
	let previous = '';
	let runLength = 0;
	for (const day of activeDayKeys) {
		if (previous && addDaysUtc(previous, 1) === day) {
			runLength += 1;
		} else {
			runStart = day;
			runLength = 1;
		}
		previous = day;
		if (!best || runLength >= best.days) { best = { days: runLength, start: runStart, end: day }; }
	}
	return best;
}

interface MergedDays {
	tokens: number;
	interactions: number;
	modelUsage: ModelUsage;
	editors: Record<string, number>;
	editorModelUsage: Record<string, ModelUsage>;
	repositories: Record<string, number>;
	languages: LanguageUsage;
	linesAdded: number;
	linesRemoved: number;
}

function mergeDays(days: readonly DailyTokenStats[]): MergedDays {
	const merged: MergedDays = { tokens: 0, interactions: 0, modelUsage: {}, editors: {}, editorModelUsage: {}, repositories: {}, languages: {}, linesAdded: 0, linesRemoved: 0 };
	for (const day of days) {
		merged.tokens += day.tokens;
		merged.interactions += day.interactions;
		addModelUsage(merged.modelUsage, day.modelUsage);
		addCounts(merged.editors, Object.fromEntries(Object.entries(day.editorUsage).map(([name, usage]) => [name, usage.tokens])));
		for (const [editor, usage] of Object.entries(day.editorModelUsage ?? {})) {
			if (isUnsafeObjectKey(editor)) { continue; }
			if (!Object.hasOwn(merged.editorModelUsage, editor)) { merged.editorModelUsage[editor] = {}; }
			addModelUsage(merged.editorModelUsage[editor], usage);
		}
		addCounts(merged.repositories, Object.fromEntries(Object.entries(day.repositoryUsage).map(([name, usage]) => [name, usage.tokens])));
		if (day.languageUsage) { addLanguageUsage(merged.languages, day.languageUsage); }
		merged.linesAdded += day.linesAdded ?? 0;
		merged.linesRemoved += day.linesRemoved ?? 0;
	}
	return merged;
}

function buildTotals(merged: MergedDays, days: readonly DailyTokenStats[], pricing: WrappedBuildOptions['modelPricing']): WrappedTotals {
	const impact = calculateEnvironmentalImpact(merged.modelUsage, merged.tokens, pricing);
	let inputTokens = 0;
	let cachedReadTokens = 0;
	let unpricedTokens = 0;
	for (const [model, usage] of Object.entries(merged.modelUsage)) {
		inputTokens += usage.inputTokens;
		cachedReadTokens += usage.cachedReadTokens ?? 0;
		// A model with no price entry costs 0 here, so the estimate would silently leave it out:
		// measure how much that is instead of hiding it.
		const tokens = usage.inputTokens + usage.outputTokens;
		if (tokens > 0 && calculateEstimatedCost({ [model]: usage }, pricing) === 0) { unpricedTokens += tokens; }
	}
	return {
		tokens: merged.tokens,
		sessions: countDistinctSessions(days),
		interactions: merged.interactions,
		activeDays: days.length,
		costUsd: calculateEstimatedCost(merged.modelUsage, pricing),
		co2Grams: impact.co2,
		waterLiters: impact.waterUsage,
		treesEquivalent: impact.treesEquivalent,
		linesAdded: merged.linesAdded,
		linesRemoved: merged.linesRemoved,
		novels: merged.tokens / TOKENS_PER_NOVEL,
		cacheReadShare: Math.min(1, safeDivide(cachedReadTokens, inputTokens)),
		unpricedShare: Math.min(1, safeDivide(unpricedTokens, merged.tokens)),
	};
}

/** Copilot's synthetic routers: public names without a pricing entry of their own. */
const ROUTER_MODELS = new Set(['auto', 'hydrafusion']);

/**
 * Display and family names that come only from models without a pricing entry. Those are often
 * custom deployments or private endpoints, named by their owners after projects or teams, so the
 * shareable card and video leave them out (see videoPlan.ts). A name a listed model also produces
 * stays public.
 */
function unlistedModelNames(models: Record<string, number>, pricing: { [model: string]: ModelPricing }): string[] {
	const isListed = (model: string): boolean =>
		ROUTER_MODELS.has(model) || getModelLookupCandidates(model).some(candidate => Object.prototype.hasOwnProperty.call(pricing, candidate));
	const listed = new Set<string>();
	const unlisted = new Set<string>();
	for (const model of Object.keys(models)) {
		const target = isListed(model) ? listed : unlisted;
		target.add(getBundledModelDisplayName(model));
		target.add(getModelFamily(model));
	}
	return [...unlisted].filter(name => !listed.has(name)).sort();
}

function modelTokens(modelUsage: ModelUsage): Record<string, number> {
	const tokens: Record<string, number> = {};
	for (const [model, usage] of Object.entries(modelUsage)) {
		if (isUnsafeObjectKey(model) || model === 'unknown') { continue; }
		tokens[model] = usage.inputTokens + usage.outputTokens;
	}
	return tokens;
}

/** Sums keyed counts into coarser groups, e.g. editors into products. */
function groupCounts(counts: Record<string, number>, groupOf: (key: string) => string): Record<string, number> {
	const grouped: Record<string, number> = {};
	for (const [key, value] of Object.entries(counts)) {
		const group = groupOf(key);
		grouped[group] = (grouped[group] ?? 0) + value;
	}
	return grouped;
}

/**
 * Estimated cost per product and per editor at the vendors' API list prices, the same rates
 * as {@link WrappedTotals.costUsd}, so the parts add up to that total. Copilot surfaces are
 * priced at API rates too: the point is what the usage would cost without the subscription.
 */
function buildSpend(merged: MergedDays, pricing: WrappedBuildOptions['modelPricing']): NonNullable<WrappedPeriodData['spend']> {
	const editorCosts: Record<string, number> = {};
	for (const [editor, usage] of Object.entries(merged.editorModelUsage)) {
		editorCosts[editor] = calculateEstimatedCost(usage, pricing);
	}
	return {
		products: rank(groupCounts(editorCosts, getEditorProduct), name => name),
		editors: rank(editorCosts, name => name),
	};
}

function languageLines(languages: LanguageUsage): Record<string, number> {
	const lines: Record<string, number> = {};
	for (const [extension, usage] of Object.entries(languages)) {
		if (!isUnsafeObjectKey(extension)) { lines[extension] = usage.linesAdded + usage.linesRemoved; }
	}
	return lines;
}

function journeyPoint(month: string, days: readonly DailyTokenStats[], sessions: readonly HabitSession[]): WrappedJourneyPoint {
	const acc = accumulateHabits(sessions.filter(session => session.lastDay.startsWith(month)));
	return {
		month,
		tokensPerActiveDay: safeDivide(days.reduce((sum, day) => sum + day.tokens, 0), days.length),
		agenticShare: safeDivide(acc.agentic, acc.ask + acc.agentic),
		toolCallsPerSession: safeDivide(acc.toolCalls + acc.mcpCalls, acc.analyzedSessions),
	};
}

/** The first and the latest month with enough activity to compare, or null when there are not two. */
function buildJourney(days: readonly DailyTokenStats[], sessions: readonly HabitSession[]): WrappedPeriodData['journey'] {
	const byMonth = new Map<string, DailyTokenStats[]>();
	for (const day of days) {
		const month = day.date.slice(0, 7);
		const list = byMonth.get(month);
		if (list) { list.push(day); } else { byMonth.set(month, [day]); }
	}
	const months = [...byMonth.entries()].filter(([, monthDays]) => monthDays.length >= JOURNEY_MIN_ACTIVE_DAYS).sort(([a], [b]) => a.localeCompare(b));
	if (months.length < 2) { return null; }
	const [firstMonth, firstDays] = months[0];
	const [lastMonth, lastDays] = months[months.length - 1];
	return { first: journeyPoint(firstMonth, firstDays, sessions), last: journeyPoint(lastMonth, lastDays, sessions) };
}

/** Routers pick a model for the user, so they are not a model anyone "tried" or took up. */
const ROUTER_FAMILIES = new Set(['auto', 'hydrafusion'].map(getModelFamily));

/** Tokens per model family for a set of days. */
function familyTokensOf(days: readonly DailyTokenStats[]): Record<string, number> {
	const tokens: Record<string, number> = {};
	for (const day of days) {
		for (const [model, value] of Object.entries(modelTokens(day.modelUsage))) {
			const family = getModelFamily(model);
			tokens[family] = (tokens[family] ?? 0) + value;
		}
	}
	return tokens;
}

function sumValues(counts: Record<string, number>): number {
	return Object.values(counts).reduce((sum, value) => sum + value, 0);
}

/**
 * The family whose share of tokens grew most in the period's closing stretch compared with
 * the time before it. Needs usage on both sides of the split, so a period that only started
 * recently has nothing to compare and gets none.
 */
export function findRisingModel(days: readonly DailyTokenStats[], window: { id: WrappedPeriodId; endDay: string }): WrappedModelHighlights['rising'] {
	const recentDays = RISING_RECENT_DAYS[window.id];
	const splitDay = addDaysUtc(window.endDay, -(recentDays - 1));
	const earlier = familyTokensOf(days.filter(day => day.date < splitDay));
	const recent = familyTokensOf(days.filter(day => day.date >= splitDay));
	const earlierTotal = sumValues(earlier);
	const recentTotal = sumValues(recent);
	if (earlierTotal <= 0 || recentTotal <= 0) { return null; }
	let best: WrappedModelHighlights['rising'] = null;
	for (const [name, value] of Object.entries(recent)) {
		if (ROUTER_FAMILIES.has(name)) { continue; }
		const recentShare = value / recentTotal;
		const earlierShare = (earlier[name] ?? 0) / earlierTotal;
		const gain = recentShare - earlierShare;
		if (recentShare < RISING_MIN_SHARE || gain < RISING_MIN_GAIN) { continue; }
		const bestGain = best ? best.recentShare - best.earlierShare : -1;
		if (gain > bestGain || (gain === bestGain && best && name < best.name)) { best = { name, earlierShare, recentShare, recentDays }; }
	}
	return best;
}

/** The sorted days each model family was used on. */
function familyActiveDays(days: readonly DailyTokenStats[]): Map<string, string[]> {
	const active = new Map<string, Set<string>>();
	for (const day of days) {
		for (const model of Object.keys(modelTokens(day.modelUsage))) {
			const family = getModelFamily(model);
			const set = active.get(family) ?? new Set<string>();
			set.add(day.date);
			active.set(family, set);
		}
	}
	return new Map([...active.entries()].map(([family, set]) => [family, [...set].sort()]));
}

function familySessionCounts(sessions: readonly HabitSessionFamilies[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const session of sessions) {
		for (const family of session.modelFamilies) { counts[family] = (counts[family] ?? 0) + 1; }
	}
	return counts;
}

/** More sessions first, then more days, then by name, so the pick is stable. */
function compareTried(a: NonNullable<WrappedModelHighlights['tried']>, b: NonNullable<WrappedModelHighlights['tried']>): number {
	return b.sessions - a.sessions || b.days - a.days || a.name.localeCompare(b.name);
}

/**
 * A family the user dipped into: a small share of the period, on a handful of days, in at
 * least one session. Of those the one with the most sessions (then days) is the story.
 */
export function findTriedModel(days: readonly DailyTokenStats[], sessions: readonly HabitSessionFamilies[], exclude: readonly string[]): WrappedModelHighlights['tried'] {
	const tokens = familyTokensOf(days);
	const total = sumValues(tokens);
	if (total <= 0) { return null; }
	const activeDays = familyActiveDays(days);
	const sessionCounts = familySessionCounts(sessions);
	const candidates: Array<NonNullable<WrappedModelHighlights['tried']>> = [];
	for (const [name, value] of Object.entries(tokens)) {
		const dates = activeDays.get(name) ?? [];
		const sessionCount = sessionCounts[name] ?? 0;
		const small = value / total < TRIED_MAX_SHARE && dates.length > 0 && dates.length <= TRIED_MAX_DAYS;
		if (!small || sessionCount === 0 || ROUTER_FAMILIES.has(name) || exclude.includes(name)) { continue; }
		candidates.push({ name, sessions: sessionCount, days: dates.length, firstDay: dates[0], lastDay: dates[dates.length - 1] });
	}
	return candidates.sort(compareTried)[0] ?? null;
}

type HabitSessionFamilies = Pick<HabitSession, 'modelFamilies'>;

/** Every calendar month from the window's first day to its last, with that month's totals. */
export function buildMonths(days: readonly DailyTokenStats[], startDay: string, endDay: string): WrappedMonth[] {
	const months: WrappedMonth[] = [];
	for (let month = startDay.slice(0, 7); month <= endDay.slice(0, 7); month = nextMonth(month)) {
		const inMonth = days.filter(day => day.date.startsWith(month));
		months.push({
			month,
			tokens: inMonth.reduce((sum, day) => sum + day.tokens, 0),
			sessions: countDistinctSessions(inMonth),
			activeDays: inMonth.length,
		});
	}
	return months;
}

function nextMonth(month: string): string {
	const [year, index] = month.split('-').map(Number);
	return index === 12 ? `${year + 1}-01` : `${year}-${String(index + 1).padStart(2, '0')}`;
}

interface PeriodWindow {
	id: WrappedPeriodId;
	startDay: string;
	endDay: string;
	year?: number;
}

/**
 * The windows Wrapped reports. `year` is the calendar year of `now`, except in January, when
 * the year that just ended is the one worth reviewing.
 */
export function wrappedPeriodWindows(now: Date): PeriodWindow[] {
	const today = toLocalDayKey(now);
	const reviewLastYear = now.getMonth() === 0;
	const year = reviewLastYear ? now.getFullYear() - 1 : now.getFullYear();
	return [
		{ id: 'year', year, startDay: `${year}-01-01`, endDay: reviewLastYear ? `${year}-12-31` : today },
		{ id: 'last90', startDay: addDaysUtc(today, -89), endDay: today },
		{ id: 'last30', startDay: addDaysUtc(today, -29), endDay: today },
	];
}

function buildPeriod(window: PeriodWindow, allDays: readonly DailyTokenStats[], allSessions: readonly HabitSession[], options: WrappedBuildOptions): WrappedPeriodData {
	const inWindow = (day: string): boolean => day >= window.startDay && day <= window.endDay;
	const days = allDays.filter(day => inWindow(day.date) && day.tokens > 0);
	const sessions = allSessions.filter(session => inWindow(session.lastDay));
	const merged = mergeDays(days);
	const tokensByDay = new Map(days.map(day => [day.date, day.tokens]));
	const peak = days.reduce<DailyTokenStats | undefined>((best, day) => (!best || day.tokens > best.tokens ? day : best), undefined);
	const habitAcc = accumulateHabits(sessions);
	const models = modelTokens(merged.modelUsage);
	const modelFamilies = rank(models, getModelFamily);
	const rising = findRisingModel(days, window);
	const rawRepositories = { ...merged.repositories };
	delete rawRepositories.Unknown;
	const repositories = groupRepositories(rawRepositories, getRepoDisplayName);
	return {
		id: window.id,
		...(window.year !== undefined ? { year: window.year } : {}),
		startDay: window.startDay,
		endDay: window.endDay,
		totals: buildTotals(merged, days, options.modelPricing),
		dailyTokens: getDayKeysInclusive(window.startDay, window.endDay).map(day => tokensByDay.get(day) ?? 0),
		peakDay: peak ? { date: peak.date, tokens: peak.tokens } : null,
		streak: longestStreak(days.map(day => day.date)),
		rhythm: buildRhythm(days, sessions, options.localHour ?? (ms => new Date(ms).getHours())),
		models: rank(models, getBundledModelDisplayName),
		// Two spellings of one model are one entry in `models`, so they count once here too.
		modelCount: new Set(Object.keys(models).map(getBundledModelDisplayName)).size,
		modelFamilies,
		modelFamilyCount: new Set(Object.keys(models).map(getModelFamily)).size,
		unlistedModelNames: unlistedModelNames(models, options.modelPricing),
		// The top family is the headline already; a "tried" one is by definition a small share.
		modelHighlights: { rising, tried: findTriedModel(days, sessions, [modelFamilies[0]?.name ?? '', rising?.name ?? '']) },
		editors: rank(merged.editors, name => name),
		products: rank(groupCounts(merged.editors, getEditorProduct), name => name),
		spend: buildSpend(merged, options.modelPricing),
		repositories: rank(repositories, name => name),
		repositoryCount: Object.keys(repositories).length,
		languages: rank(languageLines(merged.languages), extension => extension),
		habits: toHabits(habitAcc, options.toolNameMap),
		archetype: pickArchetype(habitAcc),
		tasks: rank(habitAcc.tasks, name => name),
		journey: buildJourney(days, sessions),
		months: buildMonths(days, window.startDay, window.endDay),
	};
}

/** Builds the whole Wrapped payload. The default period is the longest one that has any activity. */
export function buildWrappedData(inputs: readonly WrappedSessionInput[], options: WrappedBuildOptions): WrappedData {
	const { days, habitSessions } = collectSessions(inputs);
	const periods = {} as Record<WrappedPeriodId, WrappedPeriodData>;
	for (const window of wrappedPeriodWindows(options.now)) {
		periods[window.id] = buildPeriod(window, days, habitSessions, options);
	}
	const defaultPeriod = WRAPPED_PERIOD_IDS.find(id => periods[id].totals.tokens > 0) ?? 'year';
	return { generatedAt: options.now.toISOString(), defaultPeriod, periods };
}
