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
 * Like the habit figures, a takeaway reads whole sessions, each attributed to the period of its
 * last active day. Whatever it holds against the period is measured over the same sessions.
 *
 * Asynchronous on purpose: a year of sessions is thousands of prompts to cluster, and a host
 * such as the VS Code extension host handles every click on the thread this runs on. The work
 * hands the thread back between its parts and, inside the clustering, every few milliseconds.
 *
 * Editor-neutral: no `vscode` import; pricing and tool names are injected.
 */
import type { ModelPricing, ModelUsage, SessionFileCache } from './types';
import { EXTENDED_CACHE_TTL_MS, type CacheBreak, type CacheBreakageResult } from './cacheBreakage';
import { buildRepeatedTaskReportInSlices } from './repeatedTasks';
import { agentSurfaceInteractions, hasExplicitContextAffordance } from './surfaceProfile';
import { calculateEstimatedCost } from './tokenEstimation';
import { addKeyedCount, isUnsafeObjectKey } from './utils/protoGuard';
import { lookupKnownToolName } from './utils/toolUtils';
import { getRepoDisplayName } from './workspaceHelpers';
import { placeWrappedSession, type WrappedSessionInput } from './wrappedBuilder';
import { getModelFamily, groupRepositories } from './wrappedGroups';
import type {
	WrappedAskOnlyTakeaway, WrappedCacheExpiryTakeaway, WrappedCorrectionsTakeaway, WrappedData, WrappedEditModel, WrappedEditReworkTakeaway,
	WrappedPeriodId, WrappedRepeatedPromptsTakeaway, WrappedTakeaway, WrappedToolFailuresTakeaway,
} from './wrappedData';

/** Takeaways a period shows: "a few", so each one gets a slide of its own. */
export const MAX_TAKEAWAYS = 3;
/** An applicable takeaway never scores below this share of its weight. */
const MIN_STRENGTH = 0.2;

/** Returns to a session after its cache expired, and tokens written again, before it is worth a slide. */
export const CACHE_MIN_BREAKS = 5;
export const CACHE_MIN_TOKENS = 1_000_000;
/** The extra cost is as strong as it gets at this share of what the same sessions cost. */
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
	modelPricing: { [model: string]: ModelPricing };
	toolNameMap: Record<string, string>;
	/**
	 * Hands the thread back to the host between pieces of work. The default waits for the next
	 * turn of the event loop; a test passes its own to see, or to skip, the hand-overs.
	 */
	pause?: () => Promise<void>;
}

type Pricing = TakeawayOptions['modelPricing'];

function nextTurn(): Promise<void> {
	return new Promise(resolve => { setImmediate(resolve); });
}

function share(part: number, whole: number): number {
	return whole > 0 ? part / whole : 0;
}

/** Leeway when a share is held against a threshold: 0.70 - 0.55 is 0.1499999999999999 in floating point. */
const SHARE_EPSILON = 1e-9;

/** Whether a share reaches a threshold, a hair of floating-point error aside. */
function reaches(value: number, threshold: number): boolean {
	return value >= threshold - SHARE_EPSILON;
}

/** `weight` scaled by how far `value` is towards `saturation`, never below {@link MIN_STRENGTH} of it. */
function score(weight: number, value: number, saturation: number): number {
	return weight * Math.max(MIN_STRENGTH, Math.min(1, share(value, saturation)));
}

// ── Sessions that went cold ──────────────────────────────────────────────────

/**
 * What writing `tokens` to the cache cost over reading them from it, at the model's list price,
 * with `oneHourShare` of them written under the one-hour lifetime and the rest under the
 * five-minute one. 0 for a model without a price.
 */
function rewriteCostUsd(model: string, tokens: number, oneHourShare: number, pricing: Pricing): number {
	if (!(tokens > 0) || isUnsafeObjectKey(model)) { return 0; }
	const written: ModelUsage[string] = { inputTokens: tokens, outputTokens: 0, cacheCreationTokens: tokens, cacheCreation1hTokens: tokens * oneHourShare, sessions: 1 };
	const read: ModelUsage[string] = { inputTokens: tokens, outputTokens: 0, cachedReadTokens: tokens, sessions: 1 };
	return Math.max(0, calculateEstimatedCost({ [model]: written }, pricing) - calculateEstimatedCost({ [model]: read }, pricing));
}

/**
 * The share of a break's re-written tokens priced at the one-hour rate: the share of the turn's
 * cache writes that went there. A turn can write under both lifetimes, so "this turn used the
 * one-hour cache" does not mean all of it did. A break recorded before the split was kept is
 * priced at the cheaper five-minute rate throughout, which can understate the cost but never
 * overstates it.
 */
function oneHourShareOf(cacheBreak: CacheBreak): number {
	if (cacheBreak.ttlMs < EXTENDED_CACHE_TTL_MS) { return 0; }
	return Math.max(0, Math.min(1, cacheBreak.oneHourWriteShare ?? 0));
}

/** The model a session sent most of its input to. */
function dominantModel(session: SessionFileCache): string | undefined {
	let best: string | undefined;
	let bestTokens = 0;
	for (const [model, usage] of Object.entries(session.modelUsage ?? {})) {
		if (isUnsafeObjectKey(model) || !(usage.inputTokens > bestTokens)) { continue; }
		best = model;
		bestTokens = usage.inputTokens;
	}
	return best;
}

/**
 * What a session's expired-cache re-writes cost over cache reads. The break list a session
 * keeps is capped (the first breaks of any cause), its counts are not. Tokens the list no
 * longer holds are priced like the listed expiries when there are any, and otherwise at the
 * five-minute rate of the model the session used most.
 */
function expiryCostUsd(session: SessionFileCache, breakage: CacheBreakageResult, countedTokens: number, pricing: Pricing): number {
	const listed = (breakage.breaks ?? []).filter(cacheBreak => cacheBreak.cause === 'ttl-expiry');
	const listedTokens = listed.reduce((sum, cacheBreak) => sum + cacheBreak.tokensRewritten, 0);
	const listedCost = listed.reduce((sum, cacheBreak) => sum + rewriteCostUsd(cacheBreak.model, cacheBreak.tokensRewritten, oneHourShareOf(cacheBreak), pricing), 0);
	const unlistedTokens = countedTokens - listedTokens;
	if (!(unlistedTokens > 0)) { return listedCost; }
	if (listedTokens > 0) { return listedCost * (countedTokens / listedTokens); }
	const model = dominantModel(session);
	return model ? rewriteCostUsd(model, unlistedTokens, 0, pricing) : 0;
}

/** What the sessions cost, whole: the basis a cost taken from whole sessions is held against. */
function spendUsd(sessions: readonly TakeawaySession[], pricing: Pricing): number {
	return sessions.reduce((sum, { session }) => sum + calculateEstimatedCost(session.modelUsage ?? {}, pricing), 0);
}

/** Sessions continued after the cache lifetime had passed. */
function cacheExpiryTakeaway(own: readonly TakeawaySession[], periodSpendUsd: number, pricing: Pricing): WrappedCacheExpiryTakeaway | null {
	let breaks = 0;
	let sessionCount = 0;
	let tokensRewritten = 0;
	let extraCostUsd = 0;
	for (const { session } of own) {
		const breakage = session.usageAnalysis?.cacheBreakage;
		const expired = breakage?.counts?.['ttl-expiry'];
		if (!breakage || !expired || !(expired.breaks > 0)) { continue; }
		breaks += expired.breaks;
		sessionCount += 1;
		tokensRewritten += expired.tokensRewritten;
		extraCostUsd += expiryCostUsd(session, breakage, expired.tokensRewritten, pricing);
	}
	if (breaks < CACHE_MIN_BREAKS || tokensRewritten < CACHE_MIN_TOKENS) { return null; }
	return {
		id: 'cacheExpiry', breaks, sessions: sessionCount, tokensRewritten, extraCostUsd,
		score: score(CACHE_WEIGHT, share(extraCostUsd, periodSpendUsd), CACHE_COST_SHARE_SATURATION),
	};
}

// ── Corrections ──────────────────────────────────────────────────────────────

/** The repository most corrections happened in, when one holds enough of them to be worth naming. */
function topCorrectedRepository(byRepository: Record<string, number>, corrections: number): WrappedCorrectionsTakeaway['topRepository'] {
	const grouped = groupRepositories(byRepository, getRepoDisplayName);
	const [name, count] = Object.entries(grouped).sort(([nameA, a], [nameB, b]) => b - a || nameA.localeCompare(nameB))[0] ?? ['', 0];
	const topShare = share(count, corrections);
	return name && name !== 'Unknown' && reaches(topShare, TOP_REPOSITORY_MIN_SHARE) ? { name, share: topShare } : null;
}

function correctionsTakeaway(own: readonly TakeawaySession[]): WrappedCorrectionsTakeaway | null {
	let corrections = 0;
	let corrected = 0;
	let escalated = 0;
	const byRepository: Record<string, number> = {};
	for (const { session } of own) {
		const counts = session.usageAnalysis?.correctionCounts;
		const userCorrections = counts?.userCorrections ?? 0;
		if (!(userCorrections > 0)) { continue; }
		corrections += userCorrections;
		corrected += 1;
		escalated += counts?.escalatedUserCorrections ?? 0;
		if (session.repository) { addKeyedCount(byRepository, session.repository, userCorrections); }
	}
	if (corrections < CORRECTIONS_MIN) { return null; }
	return {
		id: 'corrections', corrections, sessions: corrected, escalated,
		topRepository: topCorrectedRepository(byRepository, corrections),
		score: score(CORRECTIONS_WEIGHT, share(corrected, own.length), CORRECTED_SESSION_SHARE_SATURATION),
	};
}

// ── Requests typed again ─────────────────────────────────────────────────────

/**
 * Requests the user typed again and again. Runs of a scheduled automation are left out by the
 * repeated-task report: those are already automated, not typed. So are sessions another session
 * started (an orchestrator's brief, a subagent's task).
 *
 * A request is dated by when its session started, which is when it was typed. The session's
 * last activity would call a request "recurring" when its sessions merely started together and
 * were picked up again on different days.
 */
async function repeatedPromptsTakeaway(own: readonly TakeawaySession[], pause: () => Promise<void>): Promise<WrappedRepeatedPromptsTakeaway | null> {
	const report = await buildRepeatedTaskReportInSlices(own.map(({ session, editor, sessionFile, automation }, index) => ({
		// The file orders the clustering, so the same sessions always cluster the same way.
		file: sessionFile ?? `session-${index}`,
		firstUserPrompt: session.usageAnalysis?.firstUserPrompt,
		spawnedPromptKeys: session.usageAnalysis?.spawnedSessionPromptKeys,
		lastInteraction: session.firstInteraction ?? session.lastInteraction,
		mtime: session.mtime,
		repository: session.repository,
		editor,
		copilotAutomation: automation,
	})), pause);
	const repeated = (report?.clusters ?? []).filter(cluster => cluster.sessionCount >= REPEATED_MIN_REQUEST_SESSIONS);
	const sessionCount = repeated.reduce((sum, cluster) => sum + cluster.sessionCount, 0);
	if (sessionCount < REPEATED_MIN_SESSIONS) { return null; }
	return {
		id: 'repeatedPrompts', sessions: sessionCount, requests: repeated.length,
		recurring: repeated.filter(cluster => cluster.recurrence).length,
		score: score(REPEATED_WEIGHT, share(sessionCount, own.length), REPEATED_SESSION_SHARE_SATURATION),
	};
}

// ── Edits that took a second pass ────────────────────────────────────────────

interface EditCounts { editTurns: number; oneShot: number }

/** The best and the worst family by one-shot share, when two have enough edit turns and are clearly apart. */
function editModelGap(byFamily: Record<string, EditCounts>, editTurns: number): { best: WrappedEditModel | null; worst: WrappedEditModel | null } {
	const ranked = Object.entries(byFamily)
		.filter(([, counts]) => counts.editTurns >= EDIT_MODEL_MIN_TURNS && reaches(share(counts.editTurns, editTurns), EDIT_MODEL_MIN_TURN_SHARE))
		.map(([name, counts]): WrappedEditModel => ({ name, oneShotShare: share(counts.oneShot, counts.editTurns) }))
		.sort((a, b) => b.oneShotShare - a.oneShotShare || a.name.localeCompare(b.name));
	const best = ranked[0];
	const worst = ranked[ranked.length - 1];
	return best && worst && reaches(best.oneShotShare - worst.oneShotShare, EDIT_MODEL_MIN_GAP) ? { best, worst } : { best: null, worst: null };
}

function editReworkTakeaway(own: readonly TakeawaySession[]): WrappedEditReworkTakeaway | null {
	const byFamily: Record<string, EditCounts> = {};
	let editTurns = 0;
	let oneShot = 0;
	for (const { session } of own) {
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
	const reworkedShare = share(editTurns - Math.min(oneShot, editTurns), editTurns);
	if (editTurns < EDIT_MIN_TURNS || !reaches(reworkedShare, EDIT_MIN_REWORKED_SHARE)) { return null; }
	return {
		id: 'editRework', editTurns, reworkedShare, ...editModelGap(byFamily, editTurns),
		score: score(EDIT_WEIGHT, reworkedShare, EDIT_REWORKED_SHARE_SATURATION),
	};
}

// ── A tool that keeps failing ────────────────────────────────────────────────

/** Adds per-tool counts to `target` under each tool's display name. */
function addToolCounts(target: Record<string, number>, counts: Record<string, number> | undefined, displayName: (tool: string) => string): void {
	for (const [tool, count] of Object.entries(counts ?? {})) {
		if (count > 0) { addKeyedCount(target, displayName(tool), count); }
	}
}

/**
 * The tool that failed most among those that fail often. Harnesses spell the same tool
 * differently (`edit`, `Edit`), so calls are merged on the display name first.
 */
function toolFailuresTakeaway(own: readonly TakeawaySession[], toolNameMap: Record<string, string>): WrappedToolFailuresTakeaway | null {
	const calls: Record<string, number> = {};
	const failures: Record<string, number> = {};
	const displayName = (tool: string): string => lookupKnownToolName(tool, toolNameMap) ?? tool;
	for (const { session } of own) {
		const toolCalls = session.usageAnalysis?.toolCalls;
		addToolCounts(calls, toolCalls?.completedByTool, displayName);
		addToolCounts(failures, toolCalls?.failuresByTool, displayName);
	}
	const [worst] = Object.entries(failures)
		// Own entries only: a tool named `toString` must not read an inherited member as its call count.
		.map(([tool, failed]) => ({ tool, failed, calls: Object.hasOwn(calls, tool) ? calls[tool] : 0 }))
		.map(entry => ({ ...entry, failureShare: share(Math.min(entry.failed, entry.calls), entry.calls) }))
		.filter(entry => entry.calls >= TOOL_MIN_CALLS && reaches(entry.failureShare, TOOL_MIN_FAILURE_SHARE))
		// Most failed calls first; the name settles a tie, so the pick is stable.
		.sort((a, b) => b.failed - a.failed || a.tool.localeCompare(b.tool));
	return worst ? { id: 'toolFailures', ...worst, score: score(TOOL_WEIGHT, worst.failureShare, TOOL_FAILURE_SHARE_SATURATION) } : null;
}

// ── Mostly asking ────────────────────────────────────────────────────────────

/** Editors besides the VS Code family whose logs name the chat mode of each request. */
const OTHER_MODE_RECORDING_EDITORS = new Set(['JetBrains', 'Eclipse']);

/**
 * Whether an editor's logs say, per request, that a prompt was in ask mode. The others book
 * every prompt as `ask` for want of a mode (Visual Studio, Continue, Claude Desktop Cowork),
 * which says nothing about how the user worked.
 */
export function recordsAskMode(editor: string): boolean {
	return hasExplicitContextAffordance(editor) || OTHER_MODE_RECORDING_EDITORS.has(editor.trim());
}

/**
 * Prompts in ask mode against prompts in any agent mode. Ask prompts count only where the
 * editor records the mode; agent prompts count everywhere, including the desktop-app and IDE
 * surfaces of the CLI agents, which the logs keep apart from `cli`.
 */
function askOnlyTakeaway(own: readonly TakeawaySession[]): WrappedAskOnlyTakeaway | null {
	let ask = 0;
	let agentic = 0;
	for (const { session, editor } of own) {
		const modes = session.usageAnalysis?.modeUsage;
		if (!modes) { continue; }
		if (recordsAskMode(editor)) { ask += modes.ask ?? 0; }
		agentic += (modes.agent ?? 0) + (modes.plan ?? 0) + (modes.customAgent ?? 0) + agentSurfaceInteractions(modes);
	}
	const interactions = ask + agentic;
	const agenticShare = share(agentic, interactions);
	if (interactions < ASK_MIN_INTERACTIONS || reaches(agenticShare, ASK_MAX_AGENTIC_SHARE)) { return null; }
	return { id: 'askOnly', askShare: 1 - agenticShare, interactions, score: score(ASK_WEIGHT, ASK_MAX_AGENTIC_SHARE - agenticShare, ASK_MAX_AGENTIC_SHARE) };
}

// ── Selection ────────────────────────────────────────────────────────────────

/**
 * Every takeaway that applies to the sessions, strongest first.
 *
 * Only sessions with a usage analysis are read. A session whose log file is gone keeps its
 * tokens in the totals but has no analysis: nothing can be found in it, so counting it among
 * the sessions a share is taken of would score a pattern as if the missing logs were free of it.
 *
 * Sub-agent transcripts are left out of the patterns: what they record follows from the session
 * that started them, and every share of sessions here is a share of the user's own. They do
 * count in what the sessions cost.
 */
export async function rankWrappedTakeaways(sessions: readonly TakeawaySession[], options: TakeawayOptions): Promise<WrappedTakeaway[]> {
	const analysed = sessions.filter(({ session }) => session.usageAnalysis !== undefined);
	const own = analysed.filter(session => session.countsAsSession);
	if (own.length === 0) { return []; }
	const pause = options.pause ?? nextTurn;
	const candidates: Array<WrappedTakeaway | null> = [];
	candidates.push(cacheExpiryTakeaway(own, spendUsd(analysed, options.modelPricing), options.modelPricing));
	await pause();
	candidates.push(correctionsTakeaway(own));
	candidates.push(await repeatedPromptsTakeaway(own, pause));
	await pause();
	candidates.push(editReworkTakeaway(own));
	await pause();
	candidates.push(toolFailuresTakeaway(own, options.toolNameMap));
	candidates.push(askOnlyTakeaway(own));
	return candidates
		.filter((takeaway): takeaway is WrappedTakeaway => takeaway !== null)
		// A stable sort: equal scores keep the order above.
		.sort((a, b) => b.score - a.score);
}

/** The takeaways one period shows: the {@link MAX_TAKEAWAYS} strongest. */
export async function buildWrappedTakeaways(sessions: readonly TakeawaySession[], options: TakeawayOptions): Promise<WrappedTakeaway[]> {
	return (await rankWrappedTakeaways(sessions, options)).slice(0, MAX_TAKEAWAYS);
}

export interface AddTakeawaysOptions extends TakeawayOptions {
	/** Told when the takeaways of a period could not be worked out; that period gets none. */
	onError?: (error: unknown) => void;
}

/** The period the dashboards a takeaway links to cover: they show recent sessions, not the year. */
const RECENT_PERIOD: WrappedPeriodId = 'last30';

/**
 * Adds the takeaways to every period of a Wrapped payload, from the same sessions the payload
 * was built from. A session belongs to the periods its last active day falls in, as its habit
 * figures do.
 *
 * Each takeaway is marked `recent` when the last 30 days show the pattern too. Its dashboard
 * covers recent sessions only, and some of those hide the tab or section altogether when they
 * have nothing to show, so only a recent takeaway has somewhere to send the user.
 *
 * A period whose takeaways cannot be worked out gets none: they are an addition to the story,
 * and a session log in a shape nobody expected must cost the user those slides, not the review.
 */
export async function addWrappedTakeaways(data: WrappedData, inputs: readonly WrappedSessionInput[], options: AddTakeawaysOptions): Promise<WrappedData> {
	const placed: Array<{ lastDay: string; session: TakeawaySession }> = [];
	for (const input of inputs) {
		const placement = placeWrappedSession(input);
		if (placement) { placed.push({ lastDay: placement.lastDay, session: { ...input, countsAsSession: placement.countsAsSession } }); }
	}
	await (options.pause ?? nextTurn)();
	const ranked = new Map<WrappedPeriodId, WrappedTakeaway[]>();
	for (const period of Object.values(data.periods)) {
		const sessions = placed.filter(({ lastDay }) => lastDay >= period.startDay && lastDay <= period.endDay).map(({ session }) => session);
		try {
			ranked.set(period.id, await rankWrappedTakeaways(sessions, options));
		} catch (error) {
			options.onError?.(error);
		}
	}
	const recent = new Set((ranked.get(RECENT_PERIOD) ?? []).map(takeaway => takeaway.id));
	for (const period of Object.values(data.periods)) {
		period.takeaways = (ranked.get(period.id) ?? []).slice(0, MAX_TAKEAWAYS).map(takeaway => ({ ...takeaway, recent: recent.has(takeaway.id) }));
	}
	return data;
}
