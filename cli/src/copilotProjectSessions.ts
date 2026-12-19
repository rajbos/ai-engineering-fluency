/**
 * GitHub Copilot app Project sessions in the CLI's usage analysis.
 *
 * A Project coordinator session lives for weeks, so the CLI counts a Project session (the
 * coordinator or one of its children) per period from its per-day attribution instead of whole,
 * exactly like the extension (src/sessionWindowSlice.ts). Every other session keeps the existing
 * path in helpers.ts. Project data comes from ~/.copilot/data.db (src/copilotProjects.ts).
 */
import * as fs from 'fs';
import { CopilotAutomationRunsAccess, getCopilotAppDataDbPath } from '../../src/copilotAutomationRuns';
import { extractCopilotCliSessionId } from '../../src/copilotCliOtel';
import { MistralVibeDataAccess } from '../../src/mistralvibe';
import { extractVibeUnifiedSessionId, projectSessionIdFromFile } from '../../src/vibeProjects';
import { buildCopilotProjectInsights, countSessionCompactions, latestProjectChild, resolveLatestChildFiles, type AnalysedProjectSession } from '../../src/copilotProjectInsights';
import type { RecentSessionBucketItem } from '../../src/recentSessions';
import { sessionContributesToTotals, sessionCountsAsSession } from '../../src/sessionCounting';
import { canSliceSession, sessionDataForSlice, sliceSessionToWindow, type DayKeyWindow } from '../../src/sessionWindowSlice';
import { buildExactDailyRollups } from '../../src/exactDailyRollups';
import { computeSessionTotalTokens, scaleModelUsage } from '../../src/statsHelpers';
import { resolveSessionTaskAttribution } from '../../src/taskClassification';
import { mergeTaskCategoryCost } from '../../src/taskCategoryCost';
import { calculateEstimatedCost, NANO_AIU_TO_DOLLARS } from '../../src/tokenEstimation';
import type { CopilotProjectInsight, CopilotProjectMembership, CopilotProjectRecord, DailyRollupEntry, ModelPricing, SessionFileCache, SessionUsageAnalysis, TodaySessionSummary, UsageAnalysisPeriod } from '../../src/types';
import { mergeUsageAnalysis } from '../../src/usageAnalysis';
import type { SessionData } from './analysis';

/** Copilot app Projects from data.db plus Mistral Vibe desktop coordinators; empty when neither exists. */
export interface CopilotProjectSources {
	memberships: Map<string, CopilotProjectMembership>;
	records: CopilotProjectRecord[];
}

/** No Projects: for session sets without a Copilot CLI session, so data.db is not read at all. */
export async function emptyCopilotProjectSources(): Promise<CopilotProjectSources> {
	return { memberships: new Map(), records: [] };
}

/** Whether a session file is a Copilot CLI session (the only kind a Copilot app Project can hold). */
export function hasCopilotCliSessionId(file: string): boolean {
	return extractCopilotCliSessionId(file) !== null;
}

/** Whether a session file can belong to a project: a Copilot CLI or a Vibe unified-store session. */
export function hasProjectSessionId(file: string): boolean {
	return projectSessionIdFromFile(file) !== null;
}

/**
 * Projects for this session set: Copilot app Projects (only when a Copilot CLI session is present)
 * and Mistral Vibe desktop coordinators (only when a Vibe unified-store session is present).
 * A Copilot app membership wins over a Vibe one with the same id.
 */
export async function loadProjectSources(sessionFiles: readonly string[]): Promise<CopilotProjectSources> {
	const [copilot, vibe] = await Promise.all([
		sessionFiles.some(hasCopilotCliSessionId) ? loadCopilotProjectSources() : emptyCopilotProjectSources(),
		sessionFiles.some(f => extractVibeUnifiedSessionId(f) !== null) ? loadVibeProjectSources(sessionFiles) : emptyCopilotProjectSources(),
	]);
	const memberships = new Map(copilot.memberships);
	for (const [id, membership] of vibe.memberships) {
		if (!memberships.has(id)) { memberships.set(id, membership); }
	}
	return { memberships, records: [...copilot.records, ...vibe.records] };
}

/**
 * Mistral Vibe desktop coordinator sessions and the sessions they started (src/vibeProjects.ts).
 * `sessionFiles` are the discovered sessions, so Vibe homes inside running WSL distros count too.
 */
export async function loadVibeProjectSources(sessionFiles: readonly string[] = []): Promise<CopilotProjectSources> {
	try {
		return await new MistralVibeDataAccess().getProjectSources(sessionFiles);
	} catch {
		return { memberships: new Map(), records: [] };
	}
}

export async function loadCopilotProjectSources(): Promise<CopilotProjectSources> {
	const dbPath = getCopilotAppDataDbPath();
	if (!fs.existsSync(dbPath)) { return { memberships: new Map(), records: [] }; }
	const access = new CopilotAutomationRunsAccess(dbPath);
	try {
		const [memberships, records] = await Promise.all([access.getProjectMemberships(), access.getProjects()]);
		return { memberships, records };
	} catch {
		return { memberships: new Map(), records: [] };
	} finally {
		access.dispose();
	}
}

/** The Project a session file belongs to, or undefined (every non-project session). */
export function projectMembershipFor(file: string, memberships: ReadonlyMap<string, CopilotProjectMembership>): CopilotProjectMembership | undefined {
	if (memberships.size === 0) { return undefined; }
	const uuid = projectSessionIdFromFile(file);
	return uuid ? memberships.get(uuid) : undefined;
}

/**
 * Per-day rollups from the CLI parse, the attribution the extension's cache uses: by the session's
 * dated usage records when it has them (each day's tokens, models and exact cost from the calls
 * made that day, its turns from its `user.message` events), else by its `dailyFractions`.
 * `exactCostDollars` (the session's exact billing) is placed on the days when given.
 */
type CliDailyRollupInput = Pick<SessionData, 'dailyFractions' | 'tokens' | 'actualTokens' | 'thinkingTokens' | 'interactions' | 'modelUsage' | 'dailyInteractions' | 'dailyExactUsage' | 'dailyRollups' | 'dailyCompactions'>;

export interface CliDailyRollupResult {
	rollups: Record<string, DailyRollupEntry>;
	/** True when dated usage records supplied the rollups rather than proportional fallback. */
	dated: boolean;
}

export function dailyRollupsFromCliDataWithSource(
	data: CliDailyRollupInput,
	exactCostDollars?: number,
): CliDailyRollupResult {
	const result = dailyRollupsBySource(data, exactCostDollars);
	return { ...result, rollups: withDatedCompactions(result.rollups, data.dailyCompactions) };
}

/** Dated compactions go on their own day (a copy), so a period sums the ones inside it. */
function withDatedCompactions(
	rollups: Record<string, DailyRollupEntry>,
	dailyCompactions: Record<string, number> | undefined,
): Record<string, DailyRollupEntry> {
	const counted = Object.entries(dailyCompactions ?? {}).filter(([, count]) => count > 0);
	if (counted.length === 0) { return rollups; }
	const out = { ...rollups };
	for (const [dayKey, count] of counted) {
		const day = Object.hasOwn(out, dayKey) ? out[dayKey] : undefined;
		out[dayKey] = day
			? { ...day, compactions: count }
			: { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 0, modelUsage: {}, compactions: count };
	}
	return out;
}

function dailyRollupsBySource(data: CliDailyRollupInput, exactCostDollars: number | undefined): CliDailyRollupResult {
	if (data.dailyRollups && Object.keys(data.dailyRollups).length > 0) {
		const imported = data.dailyRollups;
		const hasExactCharges = Object.values(imported).some(day => day.copilotExactCostDollars !== undefined);
		if (exactCostDollars === undefined || hasExactCharges) {
			return { rollups: imported, dated: true };
		}
		// Older snapshots may have a session total but no per-day charges. Keep their dated
		// model maps and distribute only the missing exact-cost fields.
		const fallback = dailyRollupsFromFractions(data, exactCostDollars);
		const rollups: Record<string, DailyRollupEntry> = {};
		for (const [day, rollup] of Object.entries(imported)) {
			const exactCost = fallback[day]?.copilotExactCostDollars;
			rollups[day] = exactCost !== undefined ? { ...rollup, copilotExactCostDollars: exactCost } : rollup;
		}
		return { rollups, dated: true };
	}
	const exact = data.dailyExactUsage && buildExactDailyRollups({
		dailyUsage: data.dailyExactUsage,
		dailyInteractions: data.dailyInteractions ?? {},
		totals: {
			tokens: data.tokens,
			actualTokens: data.actualTokens,
			thinkingTokens: data.thinkingTokens,
			cacheReadTokens: Object.values(data.modelUsage).reduce((s, u) => s + (u.cachedReadTokens ?? 0), 0),
			modelUsage: data.modelUsage,
			exactCostDollars,
		},
	});
	return { rollups: exact || dailyRollupsFromFractions(data, exactCostDollars), dated: exact !== undefined };
}

export function dailyRollupsFromCliData(
	data: CliDailyRollupInput,
	exactCostDollars?: number,
): Record<string, DailyRollupEntry> {
	return dailyRollupsFromCliDataWithSource(data, exactCostDollars).rollups;
}

function dailyRollupsFromFractions(
	data: Pick<SessionData, 'dailyFractions' | 'tokens' | 'actualTokens' | 'thinkingTokens' | 'interactions' | 'modelUsage' | 'dailyInteractions'>,
	exactCostDollars: number | undefined,
): Record<string, DailyRollupEntry> {
	const interactions = Math.max(0, data.interactions);
	const dailyRollups: Record<string, DailyRollupEntry> = {};
	// With counted turns, a day that had turns but no tokens (a prompt answered after midnight) is kept.
	const days = new Set([...Object.keys(data.dailyFractions), ...Object.keys(data.dailyInteractions ?? {})]);
	for (const dayKey of days) {
		const fraction = Object.hasOwn(data.dailyFractions, dayKey) ? data.dailyFractions[dayKey] : 0;
		const turns = data.dailyInteractions && Object.hasOwn(data.dailyInteractions, dayKey) ? data.dailyInteractions[dayKey] : 0;
		if (!(fraction > 0) && !(turns > 0)) { continue; }
		dailyRollups[dayKey] = {
			tokens: Math.round(data.tokens * fraction),
			actualTokens: Math.round(data.actualTokens * fraction),
			thinkingTokens: Math.round(data.thinkingTokens * fraction),
			// Counted turns when the fractions are token shares (oversized logs), else the turn share.
			interactions: data.dailyInteractions
				? turns
				: Math.max(1, Math.round(Math.max(1, interactions) * fraction)),
			modelUsage: scaleModelUsage(data.modelUsage, fraction),
			...(exactCostDollars !== undefined ? { copilotExactCostDollars: exactCostDollars * fraction } : {}),
		};
	}
	return dailyRollups;
}

/** The CLI parse in the cache shape the shared slicing reads; exact cost placed on the days with the tokens. */
export function projectSessionCache(data: SessionData, analysis: SessionUsageAnalysis): SessionFileCache {
	const exact = data.copilotNanoAiu > 0 ? data.copilotNanoAiu * NANO_AIU_TO_DOLLARS : undefined;
	const dailyRollups = dailyRollupsFromCliData(data, exact);
	return {
		tokens: data.tokens,
		actualTokens: data.actualTokens,
		thinkingTokens: data.thinkingTokens,
		interactions: data.interactions,
		modelUsage: data.modelUsage,
		mtime: data.lastModified.getTime(),
		dailyRollups,
		usageAnalysis: analysis,
		...(exact !== undefined ? { copilotExactCostDollars: exact } : {}),
		...(data.subAgentCalls ? { subAgentCalls: data.subAgentCalls } : {}),
		...(data.compactionCount ? { compactionCount: data.compactionCount } : {}),
	};
}

/** The four period windows of `calculateUsageAnalysisStats`, as inclusive day-key ranges. */
export interface CliProjectPeriods {
	today: { period: UsageAnalysisPeriod; window: DayKeyWindow };
	last30Days: { period: UsageAnalysisPeriod; window: DayKeyWindow };
	month: { period: UsageAnalysisPeriod; window: DayKeyWindow };
	lastMonth: { period: UsageAnalysisPeriod; window: DayKeyWindow };
}

function sessionTotals(data: SessionFileCache): { input: number; output: number; cached: number } {
	let input = 0, output = 0, cached = 0;
	for (const usage of Object.values(data.modelUsage)) {
		input += usage.inputTokens;
		output += usage.outputTokens;
		cached += usage.cachedReadTokens ?? 0;
	}
	return { input, output, cached };
}

/** A Recent Sessions row for a Project session's activity inside `window`, or null when it had none there. */
export function projectSliceRow(
	file: string, cache: SessionFileCache, project: CopilotProjectMembership, window: DayKeyWindow,
	editor: string, lastActivity: string, modelPricing: { [key: string]: ModelPricing },
): TodaySessionSummary | null {
	const slice = sliceSessionToWindow(cache, window);
	// A window with only compaction-only days is no session row.
	if (!slice || slice.activeDays === 0) { return null; }
	const sliced = sessionDataForSlice(cache, slice);
	const { input, output, cached } = sessionTotals(sliced);
	const lifetime = sessionTotals(cache);
	return {
		title: null,
		filePath: file,
		interactions: sliced.interactions,
		toolCalls: sliced.usageAnalysis?.toolCalls.total ?? 0,
		inputTokens: input,
		outputTokens: output,
		thinkingTokens: sliced.thinkingTokens ?? 0,
		cachedTokens: cached,
		totalTokens: sliced.tokens,
		estimatedCost: sliced.copilotExactCostDollars ?? calculateEstimatedCost(sliced.modelUsage, modelPricing),
		editor,
		models: Object.keys(sliced.modelUsage),
		lastActivity,
		project,
		periodSlice: {
			activeDays: slice.activeDays,
			lifetimeActiveDays: slice.lifetimeActiveDays,
			lifetimeInteractions: cache.interactions,
			lifetimeTotalTokens: computeSessionTotalTokens(lifetime.input, lifetime.output, cache.thinkingTokens ?? 0),
			lifetimeCost: cache.copilotExactCostDollars ?? calculateEstimatedCost(cache.modelUsage, modelPricing),
		},
	};
}

/**
 * Merge one period's slice of a Project session into that period. Returns whether it counted as a
 * session there and whether it was a Delegation session (counted into `delegationSessions`, like the
 * regular path in helpers.ts does for the last 30 days, when `countDelegation` is set).
 */
function mergeProjectSlice(
	file: string, sliced: SessionFileCache, editor: string, period: UsageAnalysisPeriod,
	modelPricing: { [key: string]: ModelPricing }, countDelegation: boolean, countsAsSession: boolean,
): { counted: boolean; delegation: boolean } {
	const tokens = (sliced.actualTokens ?? 0) > 0 ? sliced.actualTokens! : sliced.tokens;
	// A slice may hold only the prompt (turns, no tokens) or only the answer (tokens, no turns).
	if (tokens <= 0 && sliced.interactions <= 0) { return { counted: false, delegation: false }; }
	const counted = countsAsSession;
	const analysis = sliced.usageAnalysis!;
	const attribution = resolveSessionTaskAttribution(analysis);
	mergeUsageAnalysis(period, analysis, editor);
	mergeTaskCategoryCost(period, {
		tokens, modelUsage: sliced.modelUsage,
		taskCategory: attribution.taskCategory, taskCategoryShares: attribution.taskCategoryShares,
		exactCostDollars: sliced.copilotExactCostDollars, sessionWeight: counted ? 1 : 0,
	}, modelPricing);
	if (counted) { period.sessions++; }
	const delegation = countDelegation && counted && attribution.taskCategory === 'Delegation';
	if (delegation) { period.delegationSessions = (period.delegationSessions ?? 0) + 1; }
	return { counted, delegation };
}

/**
 * Merge a Project session into each period with only that period's slice. Returns whether it
 * counted as a session in the last-30-days window (for the multi-agent candidates) and how many
 * Delegation sessions it added there (for the daily Agentic trend).
 */
export function mergeProjectSessionIntoPeriods(
	file: string, cache: SessionFileCache, editor: string, periods: CliProjectPeriods, modelPricing: { [key: string]: ModelPricing },
): { countedInLast30: boolean; delegations: number } {
	let countedInLast30 = false;
	let delegations = 0;
	// Eligibility is the whole session's (src/sessionCounting.ts), not each slice's.
	const wholeTokens = (cache.actualTokens ?? 0) > 0 ? cache.actualTokens! : cache.tokens;
	const whole = { tokens: wholeTokens, interactions: cache.interactions, file };
	if (!sessionContributesToTotals(whole)) { return { countedInLast30, delegations }; }
	const countsAsSession = sessionCountsAsSession(whole);
	for (const [key, { period, window }] of Object.entries(periods) as [keyof CliProjectPeriods, CliProjectPeriods[keyof CliProjectPeriods]][]) {
		const slice = sliceSessionToWindow(cache, window);
		if (!slice) { continue; }
		const last30 = key === 'last30Days';
		const merged = mergeProjectSlice(file, sessionDataForSlice(cache, slice), editor, period, modelPricing, last30, countsAsSession);
		if (last30 && merged.counted) { countedInLast30 = true; }
		if (merged.delegation) { delegations++; }
	}
	return { countedInLast30, delegations };
}

/** The state `calculateUsageAnalysisStats` shares with the Project-session path. */
export interface CliProjectStats {
	sources: CopilotProjectSources;
	/** Analysed Project sessions by UUID, for the "Copilot projects" insight. */
	sessionsById: Map<string, AnalysedProjectSession>;
	periods: CliProjectPeriods;
	todaySessions: TodaySessionSummary[];
	recentSessionItems: RecentSessionBucketItem<TodaySessionSummary>[];
	multiAgentRows: { sessionFile: string; dayKey: string }[];
	/** Day keys of Delegation sessions counted in the last 30 days (the daily Agentic trend). */
	delegationDayKeys: string[];
	/** Latest children last used before the analysis window (see `resolveLatestChildFiles`); set after reading. */
	childFiles?: Map<string, string>;
}

/** One parsed session as `calculateUsageAnalysisStats` holds it. */
export interface CliParsedSession {
	file: string;
	data: SessionData;
	analysis: SessionUsageAnalysis;
	/** The day the session's events end on. */
	dayKey: string;
	lastActivity: string;
	editor: string;
}

/** A coordinator row with its project's most recently active child; other rows unchanged. */
function withLatestChild(row: TodaySessionSummary | null, stats: Pick<CliProjectStats, 'sources' | 'sessionsById' | 'childFiles'>): TodaySessionSummary | null {
	if (!row || row.project?.role !== 'coordinator') { return row; }
	const record = stats.sources.records.find(r => r.sessionId === row.project!.projectSessionId);
	const latestChild = record ? latestProjectChild(record, { sessionsById: stats.sessionsById, childFiles: stats.childFiles }) : undefined;
	return latestChild ? { ...row, latestChild } : row;
}

/**
 * Today's coordinator rows were built while sessions were still being read: link their latest
 * child now that the session index is complete. Call once after every session was added.
 */
export async function attachProjectLatestChildren(stats: CliProjectStats): Promise<void> {
	stats.childFiles = await resolveLatestChildFiles(stats.sources.records, stats.sessionsById);
	for (let i = 0; i < stats.todaySessions.length; i++) {
		stats.todaySessions[i] = withLatestChild(stats.todaySessions[i], stats)!;
	}
}

/**
 * Count a project session (Copilot app Project or Vibe coordinator) per period (today's row, the Recent Sessions lookbacks and
 * the period stats each get only their own days). Returns false — and does nothing — for every
 * session that is not part of a Project, or that has no per-day attribution to slice.
 */
export function addProjectSessionToStats(session: CliParsedSession, stats: CliProjectStats, modelPricing: { [key: string]: ModelPricing }): boolean {
	const { file, data, analysis, dayKey, lastActivity, editor } = session;
	if (data.interactions <= 0) { return false; }
	const project = projectMembershipFor(file, stats.sources.memberships);
	if (!project) { return false; }
	const cache = projectSessionCache(data, analysis);
	if (!canSliceSession(cache)) { return false; }
	const uuid = projectSessionIdFromFile(file);
	if (uuid) { stats.sessionsById.set(uuid, { file, sessionData: cache }); }
	// Lookback rows are built after every session was read, so their latest child can link to it.
	const rowFor = (window: DayKeyWindow) => withLatestChild(projectSliceRow(file, cache, project, window, data.editorSource, lastActivity, modelPricing), stats);
	const todayRow = rowFor(stats.periods.today.window);
	if (todayRow) { stats.todaySessions.push(todayRow); }
	stats.recentSessionItems.push({
		activityKey: dayKey, interactions: data.interactions, value: todayRow ?? rowFor({ startKey: dayKey }) ?? rowFor({ startKey: '' })!,
		valueForWindow: startKey => { const row = rowFor({ startKey }); return row ? { value: row, interactions: row.interactions } : null; },
	});
	const merged = mergeProjectSessionIntoPeriods(file, cache, editor, stats.periods, modelPricing);
	if (merged.countedInLast30) { stats.multiAgentRows.push({ sessionFile: file, dayKey }); }
	for (let i = 0; i < merged.delegations; i++) { stats.delegationDayKeys.push(dayKey); }
	return true;
}

/** The "Copilot projects" insight rows, from data.db records and the analysed Project sessions. */
export function buildCliCopilotProjectInsights(
	sources: CopilotProjectSources, sessionsById: ReadonlyMap<string, AnalysedProjectSession>,
	modelPricing: { [key: string]: ModelPricing }, now: Date, childFiles?: ReadonlyMap<string, string>,
): CopilotProjectInsight[] {
	if (sources.records.length === 0) { return []; }
	return buildCopilotProjectInsights(sources.records, {
		sessionsById,
		childFiles,
		sessionCost: data => data.copilotExactCostDollars ?? calculateEstimatedCost(data.modelUsage, modelPricing),
		compactions: countSessionCompactions,
		now,
	});
}
