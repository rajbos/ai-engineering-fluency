/**
 * GitHub Copilot app Project sessions in the CLI's usage analysis.
 *
 * A Project coordinator session lives for weeks, so the CLI counts a Project session (the
 * coordinator or one of its children) per period from its per-day attribution instead of whole,
 * exactly like the extension (src/sessionWindowSlice.ts). Every other session keeps the existing
 * path in helpers.ts. Project data comes from ~/.copilot/data.db (src/copilotProjects.ts) and, for
 * Claude Code, from the Claude desktop app's session metadata: a session that started side sessions
 * is a project coordinator (src/claudeCodeProjects.ts).
 */
import * as fs from 'fs';
import { CopilotAutomationRunsAccess, getCopilotAppDataDbPath } from '../../src/copilotAutomationRuns';
import { extractClaudeCodeSessionId, loadClaudeCodeProjects, projectSessionUuid, resolveClaudeLatestChildFiles } from '../../src/claudeCodeProjects';
import { extractCopilotCliSessionId } from '../../src/copilotCliOtel';
import { MistralVibeDataAccess } from '../../src/mistralvibe';
import { extractVibeUnifiedSessionId } from '../../src/vibeProjects';
import { buildCopilotProjectInsights, countSessionCompactions, latestProjectChild, resolveLatestChildFiles, type AnalysedProjectSession } from '../../src/copilotProjectInsights';
import type { RecentSessionBucketItem } from '../../src/recentSessions';
import { canSliceSession, sessionDataForSlice, sliceCountsInPeriod, sliceSessionToWindow, type DayKeyWindow } from '../../src/sessionWindowSlice';
import { buildExactDailyRollups } from '../../src/exactDailyRollups';
import { dailyChargesCoverSession, dailyRollupsCoverSession, reconcileDailyRollups } from '../../src/extensionSessionCache';
import { isUnsafeObjectKey } from '../../src/utils/protoGuard';
import { computeSessionTotalTokens, scaleModelUsage } from '../../src/statsHelpers';
import { resolveSessionTaskAttribution } from '../../src/taskClassification';
import { mergeTaskCategoryCost } from '../../src/taskCategoryCost';
import { calculateEstimatedCost, NANO_AIU_TO_DOLLARS } from '../../src/tokenEstimation';
import type { CopilotProjectInsight, CopilotProjectMembership, CopilotProjectRecord, DailyRollupEntry, ModelPricing, ModelUsage, SessionFileCache, SessionUsageAnalysis, TodaySessionSummary, UsageAnalysisPeriod } from '../../src/types';
import { mergeUsageAnalysis } from '../../src/usageAnalysis';
import { accumulateToolCallsByEditor } from '../../src/toolCallsByEditor';
import type { SessionData } from './analysis';

/** Copilot app Projects from data.db plus Mistral Vibe desktop coordinators; empty when neither exists. */
export interface CopilotProjectSources {
	/** Copilot app and Claude Code memberships, by session UUID. */
	memberships: Map<string, CopilotProjectMembership>;
	/** Copilot app Projects (the "Copilot projects" insight). */
	records: CopilotProjectRecord[];
	/** Claude Code projects, only for the coordinator rows' Latest-child link. */
	claudeRecords?: CopilotProjectRecord[];
	/** Claude Code child transcripts by UUID (see `ClaudeCodeProjects.childFiles`). */
	claudeChildFiles?: Map<string, string>;
}

/** No Projects: for session sets without a Copilot CLI session, so data.db is not read at all. */
export async function emptyCopilotProjectSources(): Promise<CopilotProjectSources> {
	return { memberships: new Map(), records: [] };
}

/** Whether a session file is a Copilot CLI session (the only kind a Copilot app Project can hold). */
export function hasCopilotCliSessionId(file: string): boolean {
	return extractCopilotCliSessionId(file) !== null;
}

/** The project session id of a file: a Copilot CLI, Claude Code or Vibe unified-store session UUID. */
function projectSessionId(file: string): string | null {
	return projectSessionUuid(file) ?? extractVibeUnifiedSessionId(file);
}

/** Whether a session file can belong to a project: a Copilot CLI, Claude Code or Vibe unified-store session. */
export function hasProjectSessionId(file: string): boolean {
	return projectSessionId(file) !== null;
}

/** Whether a session file is a top-level Claude Code transcript (the only kind a Claude Code project can hold). */
export function hasClaudeCodeSessionId(file: string): boolean {
	return extractClaudeCodeSessionId(file) !== null;
}

/**
 * Project sources for a set of session files: data.db only when a Copilot CLI session is in the
 * set, the Claude desktop app's session metadata only when a Claude Code transcript is, and the
 * Mistral Vibe desktop coordinators only when a Vibe unified-store session is.
 */
export async function loadProjectSourcesFor(
	files: readonly string[],
	loaders: { copilot?: () => Promise<CopilotProjectSources>; claude?: typeof loadClaudeCodeProjects; vibe?: typeof loadVibeProjectSources } = {},
): Promise<CopilotProjectSources> {
	const [copilotOnly, claude, vibe] = await Promise.all([
		files.some(hasCopilotCliSessionId) ? (loaders.copilot ?? loadCopilotProjectSources)() : emptyCopilotProjectSources(),
		files.some(hasClaudeCodeSessionId) ? (loaders.claude ?? loadClaudeCodeProjects)() : Promise.resolve(null),
		files.some(f => extractVibeUnifiedSessionId(f) !== null) ? (loaders.vibe ?? loadVibeProjectSources)(files) : emptyCopilotProjectSources(),
	]);
	// Vibe records sit with the Copilot ones (same shape, `source: 'mistralvibe'`); a Copilot app
	// membership wins over a Vibe one with the same id.
	const copilot: CopilotProjectSources = {
		memberships: new Map([...vibe.memberships, ...copilotOnly.memberships]),
		records: [...copilotOnly.records, ...vibe.records],
	};
	if (!claude || claude.memberships.size === 0) { return copilot; }
	return {
		// UUIDs of the two tools never collide; a Copilot membership wins if they did.
		memberships: new Map([...claude.memberships, ...copilot.memberships]),
		records: copilot.records,
		claudeRecords: claude.records,
		claudeChildFiles: claude.childFiles,
	};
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
	const uuid = projectSessionId(file);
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
	// Imported rollups stand in for the session only when they cover it (the import checks this too).
	if (data.dailyRollups && Object.keys(data.dailyRollups).length > 0
		&& dailyRollupsCoverSession(data.dailyRollups, { tokens: data.tokens, actualTokens: data.actualTokens })) {
		const hasExactCharges = Object.values(data.dailyRollups).some(day => day.copilotExactCostDollars !== undefined);
		const chargesTrusted = exactCostDollars === undefined || (hasExactCharges && dailyChargesCoverSession(data.dailyRollups, exactCostDollars));
		// Coverage allows up to 1% missing: scale the rollups to the session's totals, so daily and
		// period figures add up to the session's tokens and exact cost.
		const imported = reconcileDailyRollups(data.dailyRollups, {
			tokens: data.tokens, actualTokens: data.actualTokens,
			...(chargesTrusted && exactCostDollars !== undefined ? { exactCostDollars } : {}),
		});
		if (chargesTrusted) {
			return { rollups: imported, dated: true };
		}
		// Older snapshots may have a session total but no per-day charges, and charges that miss part of
		// it are not trusted. Keep their dated model maps and spread the exact cost by token share.
		const fallback = dailyRollupsFromFractions(data, exactCostDollars);
		const rollups: Record<string, DailyRollupEntry> = {};
		for (const [day, rollup] of Object.entries(imported)) {
			const withoutCharge: DailyRollupEntry = { ...rollup };
			delete withoutCharge.copilotExactCostDollars;
			const exactCost = fallback[day]?.copilotExactCostDollars;
			rollups[day] = exactCost !== undefined ? { ...withoutCharge, copilotExactCostDollars: exactCost } : withoutCharge;
		}
		return { rollups, dated: true };
	}
	const exact = exactDailyRollupsFromCliData(data, exactCostDollars);
	return { rollups: exact ?? dailyRollupsFromFractions(data, exactCostDollars), dated: exact !== undefined };
}

export function dailyRollupsFromCliData(
	data: CliDailyRollupInput,
	exactCostDollars?: number,
): Record<string, DailyRollupEntry> {
	return dailyRollupsFromCliDataWithSource(data, exactCostDollars).rollups;
}

/** The session's per-day rollups from its usage records, or undefined when it has none that place its total. */
export function exactDailyRollupsFromCliData(
	data: Pick<SessionData, 'tokens' | 'actualTokens' | 'thinkingTokens' | 'interactions' | 'modelUsage' | 'dailyInteractions' | 'dailyExactUsage'>,
	exactCostDollars?: number,
): Record<string, DailyRollupEntry> | undefined {
	return data.dailyExactUsage && buildExactDailyRollups({
		dailyUsage: data.dailyExactUsage,
		dailyInteractions: data.dailyInteractions ?? {},
		interactions: data.interactions,
		totals: {
			tokens: data.tokens,
			actualTokens: data.actualTokens,
			thinkingTokens: data.thinkingTokens,
			cacheReadTokens: Object.values(data.modelUsage).reduce((s, u) => s + (u.cachedReadTokens ?? 0), 0),
			modelUsage: data.modelUsage,
			exactCostDollars,
		},
	});
}

/**
 * Each day's own model usage and exact cost for the shared daily aggregators, when the session was
 * placed by its usage records or imported with the extension's dated rollups; empty otherwise (they
 * then split the session by `dailyFractions`).
 */
export function exactDailyBreakdown(data: SessionData): { dailyModelUsage?: Record<string, ModelUsage>; dailyExactCostDollars?: Record<string, number> } {
	const { rollups, dated } = dailyRollupsFromCliDataWithSource(data, data.copilotNanoAiu > 0 ? data.copilotNanoAiu * NANO_AIU_TO_DOLLARS : undefined);
	if (!dated) { return {}; }
	const days = Object.entries(rollups);
	return {
		dailyModelUsage: Object.fromEntries(days.map(([day, r]) => [day, r.modelUsage])),
		...(data.copilotNanoAiu > 0 ? { dailyExactCostDollars: Object.fromEntries(days.map(([day, r]) => [day, r.copilotExactCostDollars ?? 0])) } : {}),
	};
}

/**
 * Each day's own model usage, for a session with a dated split: imported extension rollups that
 * cover it, or exact daily usage that places its total (Copilot CLI usage records, Claude Code
 * assistant events); undefined otherwise, so callers scale by day share.
 */
export function exactDailyModelUsage(data: CliDailyRollupInput): Record<string, ModelUsage> | undefined {
	const { rollups, dated } = dailyRollupsFromCliDataWithSource(data);
	return dated ? Object.fromEntries(Object.entries(rollups).map(([day, r]) => [day, r.modelUsage])) : undefined;
}

function dailyRollupsFromFractions(
	data: Pick<SessionData, 'dailyFractions' | 'tokens' | 'actualTokens' | 'thinkingTokens' | 'interactions' | 'modelUsage' | 'dailyInteractions'>,
	exactCostDollars: number | undefined,
): Record<string, DailyRollupEntry> {
	const interactions = Math.max(0, data.interactions);
	const turns = data.dailyInteractions;
	const dailyRollups: Record<string, DailyRollupEntry> = {};
	for (const [dayKey, fraction] of fallbackRollupDays(data.dailyFractions, turns)) {
		dailyRollups[dayKey] = {
			tokens: Math.round(data.tokens * fraction),
			actualTokens: Math.round(data.actualTokens * fraction),
			thinkingTokens: Math.round(data.thinkingTokens * fraction),
			// Counted turns when the fractions are token shares, else the turn share.
			interactions: turns
				? (Object.hasOwn(turns, dayKey) ? turns[dayKey] : 0)
				: Math.max(1, Math.round(Math.max(1, interactions) * fraction)),
			modelUsage: fraction > 0 ? scaleModelUsage(data.modelUsage, fraction) : {},
			...(exactCostDollars !== undefined ? { copilotExactCostDollars: exactCostDollars * fraction } : {}),
		};
	}
	return dailyRollups;
}

/**
 * The days a fraction-based rollup covers: those with a token share, plus — when turns are counted
 * per day — those with turns and no tokens, at a share of 0, so a project slice still counts their
 * turns and activity (as the shared daily stats do).
 */
function fallbackRollupDays(dailyFractions: Record<string, number>, dailyInteractions: Record<string, number> | undefined): Array<[string, number]> {
	const days = new Map(Object.entries(dailyFractions).filter(([day, fraction]) => fraction > 0 && !isUnsafeObjectKey(day)));
	for (const [day, n] of Object.entries(dailyInteractions ?? {})) {
		if (n > 0 && !isUnsafeObjectKey(day) && !days.has(day)) { days.set(day, 0); }
	}
	return [...days].sort(([a], [b]) => a.localeCompare(b));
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
	modelPricing: { [key: string]: ModelPricing }, countDelegation: boolean, lifetime: SessionFileCache,
	toolCallsByEditor?: Map<string, Map<string, number>>,
): { counted: boolean; delegation: boolean } {
	const tokens = (sliced.actualTokens ?? 0) > 0 ? sliced.actualTokens! : sliced.tokens;
	const eligibility = sliceCountsInPeriod(sliced, lifetime, file);
	if (!eligibility.contributes) { return { counted: false, delegation: false }; }
	const counted = eligibility.counts;
	const analysis = sliced.usageAnalysis!;
	const attribution = resolveSessionTaskAttribution(analysis);
	mergeUsageAnalysis(period, analysis, editor);
	if (countDelegation && toolCallsByEditor) {
		accumulateToolCallsByEditor(toolCallsByEditor, analysis, editor);
	}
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
	toolCallsByEditor?: Map<string, Map<string, number>>,
): { countedInLast30: boolean; delegations: number } {
	let countedInLast30 = false;
	let delegations = 0;
	for (const [key, { period, window }] of Object.entries(periods) as [keyof CliProjectPeriods, CliProjectPeriods[keyof CliProjectPeriods]][]) {
		const slice = sliceSessionToWindow(cache, window);
		if (!slice) { continue; }
		const last30 = key === 'last30Days';
		const merged = mergeProjectSlice(file, sessionDataForSlice(cache, slice), editor, period, modelPricing, last30, cache, toolCallsByEditor);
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
	/** Optional per-tool/editor accumulator filled from the same last-30-days Project slices. */
	toolCallsByEditor?: Map<string, Map<string, number>>;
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
	const id = row.project.projectSessionId;
	const record = stats.sources.records.find(r => r.sessionId === id) ?? stats.sources.claudeRecords?.find(r => r.sessionId === id);
	const latestChild = record ? latestProjectChild(record, { sessionsById: stats.sessionsById, childFiles: stats.childFiles }) : undefined;
	return latestChild ? { ...row, latestChild } : row;
}

/**
 * Today's coordinator rows were built while sessions were still being read: link their latest
 * child now that the session index is complete. Call once after every session was added.
 */
export async function attachProjectLatestChildren(stats: Pick<CliProjectStats, 'sources' | 'sessionsById' | 'todaySessions' | 'childFiles'>): Promise<void> {
	const [copilotChildFiles, claudeChildFiles] = await Promise.all([
		resolveLatestChildFiles(stats.sources.records, stats.sessionsById),
		resolveClaudeLatestChildFiles({ records: stats.sources.claudeRecords ?? [], childFiles: stats.sources.claudeChildFiles ?? new Map() }, stats.sessionsById),
	]);
	stats.childFiles = new Map([...claudeChildFiles, ...copilotChildFiles]);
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
	const uuid = projectSessionId(file);
	if (uuid) { stats.sessionsById.set(uuid, { file, sessionData: cache }); }
	// Lookback rows are built after every session was read, so their latest child can link to it.
	const rowFor = (window: DayKeyWindow) => withLatestChild(projectSliceRow(file, cache, project, window, data.editorSource, lastActivity, modelPricing), stats);
	const todayRow = rowFor(stats.periods.today.window);
	if (todayRow) { stats.todaySessions.push(todayRow); }
	stats.recentSessionItems.push({
		activityKey: dayKey, interactions: data.interactions, value: todayRow ?? rowFor({ startKey: dayKey }) ?? rowFor({ startKey: '' })!,
		valueForWindow: startKey => { const row = rowFor({ startKey }); return row ? { value: row, interactions: row.interactions } : null; },
	});
	const merged = mergeProjectSessionIntoPeriods(file, cache, editor, stats.periods, modelPricing, stats.toolCallsByEditor);
	if (merged.countedInLast30) { stats.multiAgentRows.push({ sessionFile: file, dayKey }); }
	for (let i = 0; i < merged.delegations; i++) { stats.delegationDayKeys.push(dayKey); }
	return true;
}

/**
 * The Recent Sessions row of a project session for a look-back starting at `startKey`: only that
 * window's slice, registered in `sessionsById` for the latest-child links. Undefined for a session
 * that is not a project session (or keeps no per-day attribution), null when the project session
 * had no activity in the window. Used by `calculateRecentSessionSummaries` (the desktop app's
 * longer look-backs), so those rows match the buckets `addProjectSessionToStats` builds.
 */
export function projectLookbackRow(
	session: Pick<CliParsedSession, 'file' | 'data' | 'analysis' | 'lastActivity'>, startKey: string,
	sources: CopilotProjectSources, sessionsById: Map<string, AnalysedProjectSession>, modelPricing: { [key: string]: ModelPricing },
): TodaySessionSummary | null | undefined {
	const project = projectMembershipFor(session.file, sources.memberships);
	if (!project) { return undefined; }
	const cache = projectSessionCache(session.data, session.analysis);
	if (!canSliceSession(cache)) { return undefined; }
	const uuid = projectSessionId(session.file);
	if (uuid) { sessionsById.set(uuid, { file: session.file, sessionData: cache }); }
	return projectSliceRow(session.file, cache, project, { startKey }, session.data.editorSource, session.lastActivity, modelPricing);
}

/** Coordinator rows linked to their newest child, once every session of the look-back was read. */
export async function linkProjectLatestChildren(rows: TodaySessionSummary[], sources: CopilotProjectSources, sessionsById: Map<string, AnalysedProjectSession>): Promise<TodaySessionSummary[]> {
	if (!rows.some(r => r.project?.role === 'coordinator')) { return rows; }
	const stats: Pick<CliProjectStats, 'sources' | 'sessionsById' | 'todaySessions' | 'childFiles'> = { sources, sessionsById, todaySessions: rows };
	await attachProjectLatestChildren(stats);
	return stats.todaySessions;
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
