/**
 * "What to do differently": the few things a period's sessions suggest changing, for the closing
 * slides of Wrapped.
 *
 * Every takeaway is a pattern the session logs record as it happened (a prompt cache that
 * expired, a correction the user typed, a request made before, an edit redone, a tool call that
 * failed, a prompt in ask mode). None of them judges the work itself. A takeaway needs a minimum
 * of evidence before it applies, and gets a score from 0 to 1: its weight (how sure the pattern
 * is worth acting on) times how far the period is past the point where it starts to matter. A
 * period shows the {@link MAX_TAKEAWAYS} highest.
 *
 * Editor-neutral: no `vscode` import; pricing and tool names are injected.
 */
import type { ModelPricing, ModelUsage, SessionFileCache } from './types';
import { EXTENDED_CACHE_TTL_MS, type CacheBreak } from './cacheBreakage';
import { buildRepeatedTaskReport } from './repeatedTasks';
import { calculateEstimatedCost } from './tokenEstimation';
import { addKeyedCount, isUnsafeObjectKey } from './utils/protoGuard';
import { lookupKnownToolName } from './utils/toolUtils';
import { getRepoDisplayName } from './workspaceHelpers';
import { getModelFamily, groupRepositories } from './wrappedGroups';
import type {
	WrappedAskOnlyTakeaway, WrappedCacheExpiryTakeaway, WrappedCorrectionsTakeaway, WrappedEditModel, WrappedEditReworkTakeaway,
	WrappedRepeatedPromptsTakeaway, WrappedTakeaway, WrappedToolFailuresTakeaway,
} from './wrappedData';

/** Takeaways a period shows: "a few", so each one gets a slide of its own. */
export const MAX_TAKEAWAYS = 3;
/** An applicable takeaway never scores below this share of its weight. */
const MIN_STRENGTH = 0.2;

/** Returns to a session after its cache expired, and tokens written again, before it is worth a slide. */
export const CACHE_MIN_BREAKS = 5;
export const CACHE_MIN_TOKENS = 1_000_000;
/** The extra cost is as strong as it gets at this share of the period's estimated spend. */
const CACHE_COST_SHARE_SATURATION = 0.05;
const CACHE_WEIGHT = 1;

export const CORRECTIONS_MIN = 5;
/** Share of sessions with a correction at which the takeaway is as strong as it gets. */
const CORRECTED_SESSION_SHARE_SATURATION = 0.15;
/** A repository is named when at least this share of the corrections happened in it. */
export const TOP_REPOSITORY_MIN_SHARE = 0.3;
const CORRECTIONS_WEIGHT = 0.9;

/** A request counts as repeated from this many sessions, and the takeaway needs this many such sessions. */
export const REPEATED_MIN_REQUEST_SESSIONS = 3;
export const REPEATED_MIN_SESSIONS = 6;
const REPEATED_SESSION_SHARE_SATURATION = 0.2;
const REPEATED_WEIGHT = 0.8;

export const EDIT_MIN_TURNS = 30;
/** Share of edit turns with a retry or self-correction from which the takeaway applies, and where it peaks. */
export const EDIT_MIN_REWORKED_SHARE = 0.25;
const EDIT_REWORKED_SHARE_SATURATION = 0.5;
/**
 * A model family is compared from this many edit turns and this share of all of them (a model
 * tried for an afternoon says little about the year), and two are named when the gap between
 * them is at least this wide.
 */
export const EDIT_MODEL_MIN_TURNS = 50;
export const EDIT_MODEL_MIN_TURN_SHARE = 0.05;
export const EDIT_MODEL_MIN_GAP = 0.15;
const EDIT_WEIGHT = 0.7;

export const TOOL_MIN_CALLS = 30;
export const TOOL_MIN_FAILURE_SHARE = 0.15;
const TOOL_FAILURE_SHARE_SATURATION = 0.4;
const TOOL_WEIGHT = 0.6;

export const ASK_MIN_INTERACTIONS = 30;
/** Below this share of prompts in agent modes the user is "mostly asking". */
export const ASK_MAX_AGENTIC_SHARE = 0.15;
const ASK_WEIGHT = 0.75;

/** One session as the takeaways read it. */
export interface TakeawaySession {
	editor: string;
	session: SessionFileCache;
	sessionFile?: string;
	/** Name of the scheduled automation this session is a run of, when the host knows it is one. */
	automation?: string;
	/** A session of its own, as opposed to a sub-agent transcript that only adds tokens. */
	countsAsSession: boolean;
}

export interface TakeawayOptions {
	now: Date;
	modelPricing: { [model: string]: ModelPricing };
	toolNameMap: Record<string, string>;
	/** The period's estimated spend, to hold a cost against. */
	periodCostUsd: number;
}

function share(part: number, whole: number): number {
	return whole > 0 ? part / whole : 0;
}

/** `weight` scaled by how far `value` is towards `saturation`, never below {@link MIN_STRENGTH} of it. */
function score(weight: number, value: number, saturation: number): number {
	return weight * Math.max(MIN_STRENGTH, Math.min(1, share(value, saturation)));
}

/** What writing these tokens to the cache cost over reading them from it, at the model's list price. */
function rewriteCostUsd(cacheBreak: CacheBreak, pricing: TakeawayOptions['modelPricing']): number {
	const tokens = cacheBreak.tokensRewritten;
	if (!(tokens > 0) || isUnsafeObjectKey(cacheBreak.model)) { return 0; }
	const written: ModelUsage[string] = {
		inputTokens: tokens, outputTokens: 0, cacheCreationTokens: tokens, sessions: 1,
		...(cacheBreak.ttlMs >= EXTENDED_CACHE_TTL_MS ? { cacheCreation1hTokens: tokens } : {}),
	};
	const read: ModelUsage[string] = { inputTokens: tokens, outputTokens: 0, cachedReadTokens: tokens, sessions: 1 };
	return Math.max(0, calculateEstimatedCost({ [cacheBreak.model]: written }, pricing) - calculateEstimatedCost({ [cacheBreak.model]: read }, pricing));
}

/**
 * Sessions continued after the cache lifetime had passed. The break list a session keeps is
 * capped, its counts are not: the cost of the listed breaks is scaled up to the counted tokens.
 */
function cacheExpiryTakeaway(sessions: readonly TakeawaySession[], options: TakeawayOptions): WrappedCacheExpiryTakeaway | null {
	let breaks = 0;
	let sessionCount = 0;
	let tokensRewritten = 0;
	let extraCostUsd = 0;
	for (const { session } of sessions) {
		const breakage = session.usageAnalysis?.cacheBreakage;
		const expired = breakage?.counts?.['ttl-expiry'];
		if (!breakage || !expired || !(expired.breaks > 0)) { continue; }
		breaks += expired.breaks;
		sessionCount += 1;
		tokensRewritten += expired.tokensRewritten;
		const listed = (breakage.breaks ?? []).filter(cacheBreak => cacheBreak.cause === 'ttl-expiry');
		const listedTokens = listed.reduce((sum, cacheBreak) => sum + cacheBreak.tokensRewritten, 0);
		const listedCost = listed.reduce((sum, cacheBreak) => sum + rewriteCostUsd(cacheBreak, options.modelPricing), 0);
		extraCostUsd += listedCost * Math.max(1, share(expired.tokensRewritten, listedTokens));
	}
	if (breaks < CACHE_MIN_BREAKS || tokensRewritten < CACHE_MIN_TOKENS) { return null; }
	return {
		id: 'cacheExpiry', breaks, sessions: sessionCount, tokensRewritten, extraCostUsd,
		score: score(CACHE_WEIGHT, share(extraCostUsd, options.periodCostUsd), CACHE_COST_SHARE_SATURATION),
	};
}

/** The repository most corrections happened in, when one holds enough of them to be worth naming. */
function topCorrectedRepository(byRepository: Record<string, number>, corrections: number): WrappedCorrectionsTakeaway['topRepository'] {
	const grouped = groupRepositories(byRepository, getRepoDisplayName);
	const [name, count] = Object.entries(grouped).sort(([nameA, a], [nameB, b]) => b - a || nameA.localeCompare(nameB))[0] ?? ['', 0];
	const topShare = share(count, corrections);
	return name && name !== 'Unknown' && topShare >= TOP_REPOSITORY_MIN_SHARE ? { name, share: topShare } : null;
}

function correctionsTakeaway(sessions: readonly TakeawaySession[]): WrappedCorrectionsTakeaway | null {
	let corrections = 0;
	let corrected = 0;
	let escalated = 0;
	const byRepository: Record<string, number> = {};
	for (const { session } of sessions) {
		const counts = session.usageAnalysis?.correctionCounts;
		const own = counts?.userCorrections ?? 0;
		if (!(own > 0)) { continue; }
		corrections += own;
		corrected += 1;
		escalated += counts?.escalatedUserCorrections ?? 0;
		if (session.repository) { addKeyedCount(byRepository, session.repository, own); }
	}
	if (corrections < CORRECTIONS_MIN) { return null; }
	return {
		id: 'corrections', corrections, sessions: corrected, escalated,
		topRepository: topCorrectedRepository(byRepository, corrections),
		score: score(CORRECTIONS_WEIGHT, share(corrected, sessions.length), CORRECTED_SESSION_SHARE_SATURATION),
	};
}

/**
 * Requests the user typed again and again. Runs of a scheduled automation are left out by
 * {@link buildRepeatedTaskReport}: those are already automated, not typed.
 */
function repeatedPromptsTakeaway(sessions: readonly TakeawaySession[], options: TakeawayOptions): WrappedRepeatedPromptsTakeaway | null {
	const report = buildRepeatedTaskReport(sessions.map(({ session, editor, sessionFile, automation }, index) => ({
		// The file orders the clustering, so the same sessions always cluster the same way.
		file: sessionFile ?? `session-${index}`,
		firstUserPrompt: session.usageAnalysis?.firstUserPrompt,
		lastInteraction: session.lastInteraction,
		mtime: session.mtime,
		repository: session.repository,
		editor,
		copilotAutomation: automation,
	})), { now: options.now });
	const repeated = (report?.clusters ?? []).filter(cluster => cluster.sessionCount >= REPEATED_MIN_REQUEST_SESSIONS);
	const sessionCount = repeated.reduce((sum, cluster) => sum + cluster.sessionCount, 0);
	if (sessionCount < REPEATED_MIN_SESSIONS) { return null; }
	return {
		id: 'repeatedPrompts', sessions: sessionCount, requests: repeated.length,
		recurring: repeated.filter(cluster => cluster.recurrence).length,
		score: score(REPEATED_WEIGHT, share(sessionCount, sessions.length), REPEATED_SESSION_SHARE_SATURATION),
	};
}

interface EditCounts { editTurns: number; oneShot: number }

/** The best and the worst family by one-shot share, when two have enough edit turns and are clearly apart. */
function editModelGap(byFamily: Record<string, EditCounts>, editTurns: number): { best: WrappedEditModel | null; worst: WrappedEditModel | null } {
	const ranked = Object.entries(byFamily)
		.filter(([, counts]) => counts.editTurns >= EDIT_MODEL_MIN_TURNS && share(counts.editTurns, editTurns) >= EDIT_MODEL_MIN_TURN_SHARE)
		.map(([name, counts]): WrappedEditModel => ({ name, oneShotShare: share(counts.oneShot, counts.editTurns) }))
		.sort((a, b) => b.oneShotShare - a.oneShotShare || a.name.localeCompare(b.name));
	const best = ranked[0];
	const worst = ranked[ranked.length - 1];
	return best && worst && best.oneShotShare - worst.oneShotShare >= EDIT_MODEL_MIN_GAP ? { best, worst } : { best: null, worst: null };
}

function editReworkTakeaway(sessions: readonly TakeawaySession[]): WrappedEditReworkTakeaway | null {
	const byFamily: Record<string, EditCounts> = {};
	let editTurns = 0;
	let oneShot = 0;
	for (const { session } of sessions) {
		for (const [model, counters] of Object.entries(session.usageAnalysis?.modelEfficiency ?? {})) {
			if (isUnsafeObjectKey(model) || !(counters.editTurns > 0)) { continue; }
			editTurns += counters.editTurns;
			oneShot += counters.oneShotEditTurns ?? 0;
			// Turns whose model the log did not name count towards the share, but are no model to compare.
			if (model === 'unknown') { continue; }
			const family = getModelFamily(model);
			if (isUnsafeObjectKey(family)) { continue; }
			byFamily[family] ??= { editTurns: 0, oneShot: 0 };
			byFamily[family].editTurns += counters.editTurns;
			byFamily[family].oneShot += counters.oneShotEditTurns ?? 0;
		}
	}
	const reworkedShare = 1 - share(Math.min(oneShot, editTurns), editTurns);
	if (editTurns < EDIT_MIN_TURNS || reworkedShare < EDIT_MIN_REWORKED_SHARE) { return null; }
	return {
		id: 'editRework', editTurns, reworkedShare, ...editModelGap(byFamily, editTurns),
		score: score(EDIT_WEIGHT, reworkedShare, EDIT_REWORKED_SHARE_SATURATION),
	};
}

/**
 * The tool that failed most among those that fail often. Harnesses spell the same tool
 * differently (`edit`, `Edit`), so calls are merged on the display name first.
 */
function toolFailuresTakeaway(sessions: readonly TakeawaySession[], options: TakeawayOptions): WrappedToolFailuresTakeaway | null {
	const calls: Record<string, number> = {};
	const failures: Record<string, number> = {};
	const displayName = (tool: string): string => lookupKnownToolName(tool, options.toolNameMap) ?? tool;
	for (const { session } of sessions) {
		const toolCalls = session.usageAnalysis?.toolCalls;
		addToolCounts(calls, toolCalls?.completedByTool, displayName);
		addToolCounts(failures, toolCalls?.failuresByTool, displayName);
	}
	const [worst] = Object.entries(failures)
		// Own entries only: a tool named `toString` must not read an inherited member as its call count.
		.map(([tool, failed]) => ({ tool, failed, calls: Object.hasOwn(calls, tool) ? calls[tool] : 0 }))
		.map(entry => ({ ...entry, failureShare: share(Math.min(entry.failed, entry.calls), entry.calls) }))
		.filter(entry => entry.calls >= TOOL_MIN_CALLS && entry.failureShare >= TOOL_MIN_FAILURE_SHARE)
		// Most failed calls first; the name settles a tie, so the pick is stable.
		.sort((a, b) => b.failed - a.failed || a.tool.localeCompare(b.tool));
	return worst ? { id: 'toolFailures', ...worst, score: score(TOOL_WEIGHT, worst.failureShare, TOOL_FAILURE_SHARE_SATURATION) } : null;
}

/** Adds per-tool counts to `target` under each tool's display name. */
function addToolCounts(target: Record<string, number>, counts: Record<string, number> | undefined, displayName: (tool: string) => string): void {
	for (const [tool, count] of Object.entries(counts ?? {})) {
		if (count > 0) { addKeyedCount(target, displayName(tool), count); }
	}
}

/**
 * Prompts in ask mode against prompts in any agent mode. The desktop-app and IDE surfaces of the
 * CLI agents are counted apart from `cli` in the logs, so they are added here: leaving them out
 * would call someone who works in Claude Desktop all day "mostly asking".
 */
function askOnlyTakeaway(sessions: readonly TakeawaySession[]): WrappedAskOnlyTakeaway | null {
	let ask = 0;
	let agentic = 0;
	for (const { session } of sessions) {
		const modes = session.usageAnalysis?.modeUsage;
		if (!modes) { continue; }
		ask += modes.ask ?? 0;
		agentic += (modes.agent ?? 0) + (modes.plan ?? 0) + (modes.customAgent ?? 0) + (modes.cli ?? 0)
			+ (modes.cliApp ?? 0) + (modes.claudeDesktop ?? 0) + (modes.claudeVsCode ?? 0);
	}
	const interactions = ask + agentic;
	const agenticShare = share(agentic, interactions);
	if (interactions < ASK_MIN_INTERACTIONS || agenticShare >= ASK_MAX_AGENTIC_SHARE) { return null; }
	return { id: 'askOnly', askShare: 1 - agenticShare, interactions, score: score(ASK_WEIGHT, ASK_MAX_AGENTIC_SHARE - agenticShare, ASK_MAX_AGENTIC_SHARE) };
}

/**
 * Every takeaway that applies to the sessions, strongest first. Sub-agent transcripts are left
 * out: what they record follows from the session that started them, and every share here is a
 * share of the user's own sessions.
 */
export function rankWrappedTakeaways(sessions: readonly TakeawaySession[], options: TakeawayOptions): WrappedTakeaway[] {
	const own = sessions.filter(session => session.countsAsSession);
	if (own.length === 0) { return []; }
	const candidates: Array<WrappedTakeaway | null> = [
		cacheExpiryTakeaway(own, options),
		correctionsTakeaway(own),
		repeatedPromptsTakeaway(own, options),
		editReworkTakeaway(own),
		toolFailuresTakeaway(own, options),
		askOnlyTakeaway(own),
	];
	return candidates
		.filter((takeaway): takeaway is WrappedTakeaway => takeaway !== null)
		// A stable sort: equal scores keep the order above.
		.sort((a, b) => b.score - a.score);
}

/** The takeaways one period shows: the {@link MAX_TAKEAWAYS} strongest. */
export function buildWrappedTakeaways(sessions: readonly TakeawaySession[], options: TakeawayOptions): WrappedTakeaway[] {
	return rankWrappedTakeaways(sessions, options).slice(0, MAX_TAKEAWAYS);
}
