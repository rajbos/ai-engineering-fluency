/**
 * Model Efficiency analysis module (issue #1649).
 *
 * Computes per-model efficiency metrics — one-shot rate, retry rate,
 * self-correction rate, cost per call, cost per edit, output tokens per call,
 * cache hit rate — from structured per-turn tool-call data, inspired by
 * codeburn's model efficiency report.
 *
 * Definitions (heuristics, documented so they stay comparable across editors):
 * - "call"            = one user-request turn. One agentic turn may span multiple
 *                       underlying API requests; the user turn is the closest unit
 *                       available consistently across all supported editors.
 * - "edit turn"       = a turn containing at least one file-edit tool call.
 * - "retry"           = a repeat edit call to a file whose *immediately preceding*
 *                       tool call was an edit to the same file (a failed edit
 *                       retried right away, e.g. old-string mismatch).
 * - "self-correction" = a repeat edit to a file already edited earlier in the same
 *                       turn, with other tool calls in between (the model ran
 *                       something, saw a problem, and went back to fix its edit).
 * - "one-shot"        = an edit turn with no retries and no self-corrections.
 *
 * This module is intentionally pure (no VS Code API, no filesystem access) so it
 * can be unit-tested with mocked data and reused by the CLI and the webview.
 */
import type { DailyModelEfficiency, DailyModelEfficiencyEntry, DailyTokenStats, ModelEfficiencyCounters, ModelEfficiencyUsage, ModelPricing, ModelSessionRecord, ModelUsage, SessionFileCache, SessionUsageAnalysis } from './types';
import { activeSessionDays, addModelUsage, dayModelUsageOf, daysWithTokensOrTurns } from './statsHelpers';
import { calculateEstimatedCost } from './tokenEstimation';
import { isUnsafeObjectKey, ownEntry } from './utils/protoGuard';
import { createLatencyHistogram, latencyPercentileMs, mergeLatencyHistogram, recordLatencyMs } from './latencyHistogram';

// ---------------------------------------------------------------------------
// Edit-tool detection
// ---------------------------------------------------------------------------

/**
 * Known file-edit tool names across all supported editors, lowercased.
 * Covers Copilot Chat/CLI, Claude Code, Cline, Gemini CLI, OpenCode, Crush,
 * Codex CLI, Kiro, and Windsurf. Read-only and terminal tools are deliberately
 * excluded — only tools that write file content count as edits.
 */
const EDIT_TOOL_NAMES = new Set([
	// Copilot CLI / OpenCode / Crush
	'edit', 'create', 'write', 'patch', 'multiedit',
	// Mistral Vibe
	'search_replace', 'searchreplace',
	// Claude Code (lowercased)
	'notebookedit',
	// Copilot Chat / VS Code
	'editfiles', 'edit_files', 'edit_file', 'apply_patch', 'applypatch',
	'create_file', 'createfile', 'write_file', 'writefile',
	'insert_edit_into_file', 'insertedit', 'replace_string_in_file', 'replacestring',
	'edit_notebook_file', 'editnotebook', 'str_replace_editor', 'str_replace',
	'copilot_editfiles', 'copilot_editfile', 'copilot_writefile', 'copilot_applypatch',
	'copilot_createfile', 'copilot_insertedit', 'copilot_replacestring', 'copilot_editnotebook',
	// Cline
	'write_to_file', 'replace_in_file', 'apply_diff',
	// Gemini CLI
	'replace',
	// Kiro
	'fswrite', 'fsappend', 'strreplace',
	// Windsurf
	'windsurf_file_edit', 'windsurf_file_create',
]);

/** Returns true when the (raw) tool name is a known file-edit tool. */
export function isEditToolName(toolName: string): boolean {
	return EDIT_TOOL_NAMES.has(toolName.toLowerCase());
}

/** Argument keys that carry the target file path across the supported editors. */
const FILE_PATH_ARG_KEYS = [
	'file_path', 'filePath', 'path', 'absolute_path', 'absolutePath',
	'target_file', 'targetFile', 'file', 'filename', 'fileName', 'notebook_path',
];

/**
 * Extract the target file path from a tool call's JSON-serialized arguments.
 * Returns null when the arguments are missing, unparsable, or carry no
 * recognizable path key.
 */
export function extractEditFilePath(argumentsJson: string | undefined): string | null {
	if (!argumentsJson) { return null; }
	let args: unknown;
	try { args = JSON.parse(argumentsJson); } catch { return null; }
	if (!args || typeof args !== 'object') { return null; }
	const obj = args as Record<string, unknown>;
	for (const key of FILE_PATH_ARG_KEYS) {
		const value = obj[key];
		if (typeof value === 'string' && value) { return value; }
	}
	// VS Code-style uri objects: { uri: { path: '/...' } } or { uri: { fsPath: '...' } }
	const uri = obj.uri;
	if (uri && typeof uri === 'object') {
		const uriObj = uri as Record<string, unknown>;
		if (typeof uriObj.fsPath === 'string' && uriObj.fsPath) { return uriObj.fsPath; }
		if (typeof uriObj.path === 'string' && uriObj.path) { return uriObj.path; }
	}
	return null;
}

// ---------------------------------------------------------------------------
// Counter computation from turn data
// ---------------------------------------------------------------------------

/**
 * Minimal structural view of a chat turn needed for efficiency analysis.
 * `ChatTurn` from types.ts satisfies this shape.
 *
 * The optional message/timestamp/isError fields are not used by the efficiency
 * counters themselves — they are populated where the format provides them so
 * the same turn list can be fed to correctionDetection.detectCorrectionMoments.
 */
export interface EfficiencyTurn {
	model: string | null;
	toolCalls: { toolName: string; arguments?: string; result?: string; isError?: boolean }[];
	/** Raw user message text (correction detection only). */
	userMessage?: string;
	/** Raw assistant response text (correction detection only). */
	assistantResponse?: string;
	/** Turn timestamp: correction detection, and the start of the turn-latency window. */
	timestamp?: string | null;
	/** ISO time of the turn's last assistant/tool event; with `timestamp` it bounds the turn-latency window. */
	endTimestamp?: string | null;
	/** Reported (not estimated) token usage; only `completionTokens` is read, for output tokens/second. */
	actualUsage?: { completionTokens?: number };
}

/**
 * Wall-clock span of a turn in ms, or null when either end is missing, unparsable
 * or inverted. Sources without per-turn end times (Mistral Vibe) therefore yield
 * no latency rather than a made-up one.
 */
export function turnDurationMs(turn: Pick<EfficiencyTurn, 'timestamp' | 'endTimestamp'>): number | null {
	if (!turn.timestamp || !turn.endTimestamp) { return null; }
	const start = Date.parse(turn.timestamp);
	const end = Date.parse(turn.endTimestamp);
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) { return null; }
	return end - start;
}

/**
 * Sum of the merged turn windows in ms (idle gaps between turns excluded), or 0
 * when no turn has a usable window. Gives sources without Copilot Chat's
 * `timings.totalElapsed` an `activeDurationMs` from the same windows the latency
 * histogram uses.
 */
export function activeDurationFromTurns(turns: Pick<EfficiencyTurn, 'timestamp' | 'endTimestamp'>[]): number {
	const windows: { start: number; end: number }[] = [];
	for (const turn of turns) {
		const duration = turnDurationMs(turn);
		if (duration !== null) {
			const start = Date.parse(turn.timestamp!);
			windows.push({ start, end: start + duration });
		}
	}
	if (windows.length === 0) { return 0; }
	windows.sort((a, b) => a.start - b.start);
	let total = 0;
	let curStart = windows[0].start;
	let curEnd = windows[0].end;
	for (const { start, end } of windows.slice(1)) {
		if (start <= curEnd) { curEnd = Math.max(curEnd, end); }
		else { total += curEnd - curStart; curStart = start; curEnd = end; }
	}
	return total + (curEnd - curStart);
}

/**
 * Wall-clock span of the turns that have a measurable duration: the first turn's start to the
 * last turn's END (so the last request's elapsed time is included). 0 when no turn is timed.
 * Always >= {@link activeDurationFromTurns} of the same turns.
 */
export function wallClockDurationFromTurns(turns: Pick<EfficiencyTurn, 'timestamp' | 'endTimestamp'>[]): number {
	let first = Infinity;
	let last = -Infinity;
	for (const turn of turns) {
		const duration = turnDurationMs(turn);
		if (duration === null) { continue; }
		const start = Date.parse(turn.timestamp!);
		first = Math.min(first, start);
		last = Math.max(last, start + duration);
	}
	return last > first ? last - first : 0;
}

/** Folds `src`'s turn-latency fields into `target`; a source without any leaves `target` untouched. */
export function mergeTurnLatency(
	target: Pick<ModelEfficiencyCounters, 'turnLatency' | 'timedOutputTokens' | 'timedOutputMs'>,
	src: Pick<ModelEfficiencyCounters, 'turnLatency' | 'timedOutputTokens' | 'timedOutputMs'>,
): void {
	if (src.turnLatency && src.turnLatency.count > 0) {
		mergeLatencyHistogram(target.turnLatency ??= createLatencyHistogram(), src.turnLatency);
	}
	if (src.timedOutputMs && src.timedOutputMs > 0) {
		target.timedOutputTokens = (target.timedOutputTokens ?? 0) + (src.timedOutputTokens ?? 0);
		target.timedOutputMs = (target.timedOutputMs ?? 0) + src.timedOutputMs;
	}
}

function recordTurnLatency(counters: ModelEfficiencyCounters, turn: EfficiencyTurn): void {
	const duration = turnDurationMs(turn);
	if (duration === null) { return; }
	recordLatencyMs(counters.turnLatency ??= createLatencyHistogram(), duration);
	const outputTokens = turn.actualUsage?.completionTokens ?? 0;
	if (outputTokens > 0 && duration > 0) {
		counters.timedOutputTokens = (counters.timedOutputTokens ?? 0) + outputTokens;
		counters.timedOutputMs = (counters.timedOutputMs ?? 0) + duration;
	}
}

export function createEmptyModelEfficiencyCounters(): ModelEfficiencyCounters {
	return {
		calls: 0, toolCalls: 0, editTurns: 0, oneShotEditTurns: 0, retries: 0, selfCorrections: 0,
		editToolCalls: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0,
	};
}

/** Own counters for `model`; `undefined` for an untrusted gadget key such as `__proto__` (see protoGuard.ts). */
function ensureCounters(eff: ModelEfficiencyUsage, model: string): ModelEfficiencyCounters | undefined {
	return ownEntry(eff, model, createEmptyModelEfficiencyCounters);
}

/** Analyze one turn's ordered tool calls and fold the results into the model's counters. */
function analyzeTurnToolCalls(toolCalls: { toolName: string; arguments?: string }[], counters: ModelEfficiencyCounters): void {
	let editCalls = 0;
	let retries = 0;
	let selfCorrections = 0;
	counters.toolCalls = (counters.toolCalls ?? 0) + toolCalls.length;
	const editedFiles = new Set<string>();
	// File edited by the immediately preceding tool call, or null when the
	// preceding call was not an edit (or there is no preceding call).
	let lastEditFile: string | null = null;
	let unknownPathCounter = 0;

	for (const call of toolCalls) {
		if (!isEditToolName(call.toolName)) {
			lastEditFile = null;
			continue;
		}
		editCalls++;
		// Edits without an extractable path get a unique placeholder so they never
		// produce false retry/self-correction positives.
		const file = extractEditFilePath(call.arguments) ?? `\u0000unknown-${unknownPathCounter++}`;
		if (editedFiles.has(file)) {
			if (lastEditFile === file) { retries++; } else { selfCorrections++; }
		}
		editedFiles.add(file);
		lastEditFile = file;
	}

	counters.editToolCalls += editCalls;
	if (editCalls > 0) {
		counters.editTurns++;
		counters.retries += retries;
		addRetryShare(counters, { retryEditTurns: Math.min(retries, 1), retryTrackedEditTurns: 1 });
		counters.selfCorrections += selfCorrections;
		if (retries === 0 && selfCorrections === 0) { counters.oneShotEditTurns++; }
	}
}

/**
 * Compute per-model efficiency counters from a session's chat turns.
 * Turns without a model are attributed to 'unknown'.
 * Token/cost fields are left at zero — fold them in with applyModelUsageToEfficiency.
 */
export function computeEfficiencyFromTurns(turns: EfficiencyTurn[]): ModelEfficiencyUsage {
	const eff: ModelEfficiencyUsage = {};
	for (const turn of turns) {
		const model = turn.model || 'unknown';
		const counters = ensureCounters(eff, model);
		if (!counters) { continue; }
		counters.calls++;
		analyzeTurnToolCalls(turn.toolCalls ?? [], counters);
		recordTurnLatency(counters, turn);
	}
	return eff;
}

// ---------------------------------------------------------------------------
// Copilot Chat JSON request support
// ---------------------------------------------------------------------------

/**
 * Minimal structural view of a Copilot Chat JSON session request.
 * `SessionRequestRaw` satisfies this shape. Edits appear as response items of
 * kind 'textEditGroup' (with the edited file's uri); tool invocations appear as
 * kind 'toolInvocationSerialized'/'prepareToolInvocation'.
 */
export interface EfficiencyJsonRequest {
	response?: { kind?: string; uri?: { path?: string; fsPath?: string } }[] | unknown[];
}

/**
 * Convert a Copilot Chat JSON request's response items into the tool-call
 * sequence shape used by computeEfficiencyFromTurns. textEditGroup items become
 * edit calls; other tool invocations become generic calls (so an intervening
 * test run still distinguishes self-correction from an immediate retry).
 */
export function jsonRequestToToolCalls(request: EfficiencyJsonRequest): { toolName: string; arguments?: string }[] {
	const toolCalls: { toolName: string; arguments?: string }[] = [];
	if (!request.response || !Array.isArray(request.response)) { return toolCalls; }
	for (const item of request.response as { kind?: string; uri?: { path?: string; fsPath?: string } }[]) {
		if (!item || typeof item !== 'object') { continue; }
		if (item.kind === 'textEditGroup') {
			const path = item.uri?.fsPath || item.uri?.path;
			toolCalls.push({ toolName: 'edit', arguments: path ? JSON.stringify({ path }) : undefined });
		} else if (item.kind === 'toolInvocationSerialized' || item.kind === 'prepareToolInvocation') {
			toolCalls.push({ toolName: 'toolInvocation' });
		}
	}
	return toolCalls;
}

// ---------------------------------------------------------------------------
// Merging and token/cost enrichment
// ---------------------------------------------------------------------------

type RetryShareFields = Pick<ModelEfficiencyCounters, 'retryEditTurns' | 'retryTrackedEditTurns'>;

/** Folds `src`'s retry-share counters into `target`; a source from before they existed adds nothing, so it stays a gap. */
export function addRetryShare(target: RetryShareFields, src: RetryShareFields): void {
	if (src.retryTrackedEditTurns === undefined) { return; }
	target.retryEditTurns = (target.retryEditTurns ?? 0) + (src.retryEditTurns ?? 0);
	target.retryTrackedEditTurns = (target.retryTrackedEditTurns ?? 0) + src.retryTrackedEditTurns;
}

/**
 * Share (0..1) of edit turns with at least one retry. Null when no edit turn carries the
 * counter or fewer than `minTurns` do — data from older versions is a gap, never 0.
 */
export function retryShareOf(c: RetryShareFields, minTurns = 1): number | null {
	const tracked = c.retryTrackedEditTurns ?? 0;
	return tracked >= Math.max(1, minTurns) ? (c.retryEditTurns ?? 0) / tracked : null;
}

/** Sum source counters into target (used when merging sessions into a period). */
export function mergeModelEfficiency(target: ModelEfficiencyUsage, source: ModelEfficiencyUsage | undefined): void {
	if (!source) { return; }
	for (const [model, counters] of Object.entries(source)) {
		const t = ensureCounters(target, model);
		if (!t) { continue; }
		t.calls += counters.calls;
		t.toolCalls = (t.toolCalls ?? 0) + (counters.toolCalls ?? 0);
		t.editTurns += counters.editTurns;
		t.oneShotEditTurns += counters.oneShotEditTurns;
		t.retries += counters.retries;
		addRetryShare(t, counters);
		t.selfCorrections += counters.selfCorrections;
		t.editToolCalls += counters.editToolCalls;
		t.inputTokens += counters.inputTokens;
		t.outputTokens += counters.outputTokens;
		t.cachedReadTokens += counters.cachedReadTokens;
		mergeTokenOnly(t, counters);
		t.cost += counters.cost;
		addExactCost(t, counters.exactCost, counters.exactCostSessions);
		mergeTurnLatency(t, counters);
	}
}

type TokenOnlyFields = Pick<ModelEfficiencyCounters, 'tokenOnlyInputTokens' | 'tokenOnlyOutputTokens' | 'tokenOnlyCachedReadTokens'>;

/** Adds token-only figures to a counter set, leaving the fields absent when there is nothing to add. */
function mergeTokenOnly(target: TokenOnlyFields, source: TokenOnlyFields): void {
	if (source.tokenOnlyInputTokens) { target.tokenOnlyInputTokens = (target.tokenOnlyInputTokens ?? 0) + source.tokenOnlyInputTokens; }
	if (source.tokenOnlyOutputTokens) { target.tokenOnlyOutputTokens = (target.tokenOnlyOutputTokens ?? 0) + source.tokenOnlyOutputTokens; }
	if (source.tokenOnlyCachedReadTokens) { target.tokenOnlyCachedReadTokens = (target.tokenOnlyCachedReadTokens ?? 0) + source.tokenOnlyCachedReadTokens; }
}

/** Books `usage` as token-only on `counters` when the session had no turns for `model`. */
function markTokenOnly(counters: TokenOnlyFields, model: string, usage: ModelUsage[string], sessionEfficiency: ModelEfficiencyUsage | undefined): void {
	if (!isTokenOnlyModel(model, sessionEfficiency)) { return; }
	mergeTokenOnly(counters, {
		tokenOnlyInputTokens: usage.inputTokens || 0,
		tokenOnlyOutputTokens: usage.outputTokens || 0,
		tokenOnlyCachedReadTokens: usage.cachedReadTokens || 0,
	});
}

/** Token totals of the sessions that also booked turns on this model: the basis of every per-turn ratio. */
export function turnTokenBasis(c: Pick<ModelEfficiencyCounters, 'inputTokens' | 'outputTokens' | 'cachedReadTokens'> & TokenOnlyFields): { input: number; output: number; cachedRead: number } {
	return {
		input: c.inputTokens - (c.tokenOnlyInputTokens ?? 0),
		output: c.outputTokens - (c.tokenOnlyOutputTokens ?? 0),
		cachedRead: c.cachedReadTokens - (c.tokenOnlyCachedReadTokens ?? 0),
	};
}

/**
 * True when a session booked tokens on `model` but its turn counters (`sessionEfficiency`)
 * have no turns for it. Sessions with no turn counters at all are not token-only: no model
 * got turns, so nothing is mismatched.
 */
export function isTokenOnlyModel(model: string, sessionEfficiency: ModelEfficiencyUsage | undefined): boolean {
	if (!sessionEfficiency || Object.keys(sessionEfficiency).length === 0) { return false; }
	return !((sessionEfficiency[model]?.calls ?? 0) > 0);
}

/** Adds exact-billing figures to a counter set, leaving the fields absent when there is nothing to add. */
function addExactCost(target: ModelEfficiencyCounters, exactCost: number | undefined, exactCostSessions: number | undefined): void {
	if (exactCost === undefined && exactCostSessions === undefined) { return; }
	target.exactCost = (target.exactCost ?? 0) + (exactCost ?? 0);
	target.exactCostSessions = (target.exactCostSessions ?? 0) + (exactCostSessions ?? 0);
}

/**
 * Fold one session's per-model token usage (and its estimated provider cost)
 * into the efficiency aggregate. Creates entries for models that produced no
 * turn counters (their rate metrics render as "—" but cache hit rate and token
 * totals still work).
 */
export function applyModelUsageToEfficiency(
	eff: ModelEfficiencyUsage,
	modelUsage: ModelUsage | undefined,
	modelPricing: { [key: string]: ModelPricing } = {},
	sessionEfficiency?: ModelEfficiencyUsage
): void {
	if (!modelUsage) { return; }
	for (const [model, usage] of Object.entries(modelUsage)) {
		const counters = ensureCounters(eff, model);
		if (!counters) { continue; }
		counters.inputTokens += usage.inputTokens || 0;
		counters.outputTokens += usage.outputTokens || 0;
		counters.cachedReadTokens += usage.cachedReadTokens || 0;
		markTokenOnly(counters, model, usage, sessionEfficiency);
		counters.cost += calculateEstimatedCost({ [model]: usage }, modelPricing);
	}
}

// ---------------------------------------------------------------------------
// Daily (time-sliceable) per-model efficiency
// ---------------------------------------------------------------------------

export function createEmptyDailyModelEfficiencyEntry(): DailyModelEfficiencyEntry {
	return {
		...createEmptyModelEfficiencyCounters(),
		sessions: 0, sessionShare: 0, activeDurationMs: 0, durationSessionShare: 0,
		linesAdded: 0, linesRemoved: 0, applies: 0, codeBlocks: 0,
	};
}

/**
 * The day entry for `model`, created on demand.
 *
 * Returns null for a prototype-polluting key: model ids come from parsed
 * session logs, and `target['__proto__']` is truthy, so an unguarded lookup
 * would hand back `Object.prototype` and the counter writes that follow would
 * land on it. `statsHelpers` guards the same pattern — see protoGuard.ts.
 */
function ensureDailyEntry(target: DailyModelEfficiency, model: string): DailyModelEfficiencyEntry | null {
	if (isUnsafeObjectKey(model)) { return null; }
	// Own-property check: a model id such as "toString" must not resolve to an inherited member.
	if (!Object.hasOwn(target, model) || !target[model]) { target[model] = createEmptyDailyModelEfficiencyEntry(); }
	return target[model];
}

/**
 * Session-level signals that are not measured per model and therefore have to be
 * attributed to the session's models by token share.
 */
export interface SessionEfficiencyAttribution {
	/** Per-model token usage for the whole session — the source of the split weights. */
	modelUsage?: ModelUsage;
	/**
	 * The session's token usage as recorded, keyed by the real models that served it,
	 * before a routed session was folded onto its router (see {@link attributeRoutedModelUsage}).
	 * The router has no price of its own, so its session-record cost is the sum of these
	 * real models at their own rates. Absent when `modelUsage` was never re-keyed.
	 */
	unroutedModelUsage?: ModelUsage;
	/** Per-model turn counters for the session (already exact per model, never split). */
	modelEfficiency?: ModelEfficiencyUsage;
	/** Net active session duration in ms (excluding idle gaps), if derivable. */
	activeDurationMs?: number;
	linesAdded?: number;
	linesRemoved?: number;
	applies?: number;
	codeBlocks?: number;
	/** Exact Copilot billing for the whole session in USD; split across models by token share. */
	exactCostDollars?: number;
}

/**
 * Token-share weights for a session's models, normalized to sum to 1.
 *
 * Weights come from `modelUsage` (input + output tokens). When a session carries
 * no token breakdown, the per-model token counters are tried next, and finally
 * the session is split equally across the models that produced turn counters.
 * Returns an empty map when the session names no model at all.
 */
export function computeModelTokenShares(input: SessionEfficiencyAttribution): Map<string, number> {
	const weights = new Map<string, number>();
	let total = 0;
	const add = (model: string, w: number): void => {
		if (w <= 0) { return; }
		weights.set(model, (weights.get(model) ?? 0) + w);
		total += w;
	};

	for (const [model, usage] of Object.entries(input.modelUsage ?? {})) {
		add(model, (usage.inputTokens || 0) + (usage.outputTokens || 0));
	}
	if (total === 0) {
		for (const [model, c] of Object.entries(input.modelEfficiency ?? {})) {
			add(model, c.inputTokens + c.outputTokens);
		}
	}
	if (total === 0) {
		const models = new Set([...Object.keys(input.modelUsage ?? {}), ...Object.keys(input.modelEfficiency ?? {})]);
		for (const model of models) { add(model, 1); }
	}
	if (total === 0) { return new Map(); }

	for (const [model, w] of weights) { weights.set(model, w / total); }
	return weights;
}


/**
 * Synthetic model ids the Copilot CLI offers in its model picker. Neither is a
 * model: each turn is routed to one or more real models, and the CLI's
 * `session.shutdown` metrics are keyed by the models that actually ran — while
 * the session's turn counters are keyed by the id the user picked.
 */
export const SYNTHETIC_ROUTER_MODELS: ReadonlySet<string> = new Set(['hydrafusion', 'auto']);

/**
 * The synthetic router a session ran under, when its token usage is keyed by
 * the real models that served the router's turns.
 *
 * Without this the router shows up in the Efficiency view's model comparison
 * with edit turns but zero sessions, tokens and cost, while the real models
 * absorb its tokens and cost without the matching edit turns — distorting
 * both sides. Returns `undefined` when the session was not routed, or when its
 * usage is already keyed by the router (VS Code Chat and Kiro CLI record Auto
 * that way), or when turns ran under *both* routers: the shutdown metrics
 * cannot be partitioned between them, so neither is re-keyed rather than
 * crediting one router with the other's tokens.
 */
export function findRoutedSessionModel(
	modelUsage: ModelUsage | undefined,
	modelEfficiency: ModelEfficiencyUsage | undefined,
): string | undefined {
	let router: string | undefined;
	for (const model of Object.keys(modelEfficiency ?? {})) {
		if (!SYNTHETIC_ROUTER_MODELS.has(model) || modelUsage?.[model]) { continue; }
		if (router !== undefined) { return undefined; }
		router = model;
	}
	return router;
}

/**
 * The key a usage entry lands on for efficiency attribution: the router when
 * the session was routed and this model only served the router's turns, else
 * the model itself. A model that also ran turns under its own name (picked
 * directly for part of the session) keeps its own usage.
 */
function efficiencyModelKey(model: string, router: string | undefined, modelEfficiency: ModelEfficiencyUsage | undefined): string {
	return router && !modelEfficiency?.[model] ? router : model;
}

/**
 * Re-keys a routed session's token usage onto the router id so the router can
 * be compared as a model in its own right. Returns `modelUsage` unchanged when
 * the session was not routed. Pure: never mutates its input.
 *
 * Token fields are merged through the shared `addModelUsage` helper, so a new
 * `ModelUsage` field is picked up here automatically. Per-session usage marks
 * each model with `sessions` 0 or 1; the folded router entry keeps that
 * meaning (one session, not one per real model) rather than the helper's sum.
 */
export function attributeRoutedModelUsage(
	modelUsage: ModelUsage | undefined,
	modelEfficiency: ModelEfficiencyUsage | undefined,
): ModelUsage | undefined {
	const router = findRoutedSessionModel(modelUsage, modelEfficiency);
	if (!router || !modelUsage) { return modelUsage; }
	const result: ModelUsage = {};
	let routerSessions = 0;
	for (const [model, usage] of Object.entries(modelUsage)) {
		const key = efficiencyModelKey(model, router, modelEfficiency);
		addModelUsage(result, { [key]: usage });
		if (key === router) { routerSessions = Math.max(routerSessions, usage.sessions || 0); }
	}
	if (result[router]) { result[router].sessions = routerSessions; }
	return result;
}

/**
 * Folds one day's per-model token usage (and its estimated provider cost) into a
 * daily efficiency aggregate, incrementing the per-model session count.
 *
 * Call this once per session *per day* it was active, so token and cost totals
 * line up with the day's other token series.
 *
 * `modelEfficiency` is the session's turn counters. When they show the session
 * ran under a synthetic router (see {@link findRoutedSessionModel}), the usage
 * of the real models that served it lands on the router's entry instead — priced
 * at each real model's own rate, since the router has no price of its own.
 */
const tokensOf = (u: ModelUsage[string] | undefined): number => (u?.inputTokens || 0) + (u?.outputTokens || 0);

/**
 * Each model's share of a session's exact cost on one day: its share of that day's tokens; on a day
 * with exact cost and no tokens, its share of `costShareUsage` (the session's own usage); else even.
 */
function exactCostShares(modelUsage: ModelUsage, costShareUsage: ModelUsage | undefined): (model: string) => number {
	const models = Object.keys(modelUsage);
	const dayTotal = models.reduce((sum, m) => sum + tokensOf(modelUsage[m]), 0);
	if (dayTotal > 0) { return (model) => tokensOf(modelUsage[model]) / dayTotal; }
	const sessionTokens = (m: string) => tokensOf(costShareUsage && Object.hasOwn(costShareUsage, m) ? costShareUsage[m] : undefined);
	const sessionTotal = models.reduce((sum, m) => sum + sessionTokens(m), 0);
	if (sessionTotal > 0) { return (model) => sessionTokens(model) / sessionTotal; }
	return () => 1 / models.length;
}

export function accumulateDailyModelTokens(
	target: DailyModelEfficiency,
	modelUsage: ModelUsage | undefined,
	modelPricing: { [key: string]: ModelPricing } = {},
	modelEfficiency?: ModelEfficiencyUsage,
	exactCostDollars?: number,
	costShareUsage?: ModelUsage,
): void {
	if (!modelUsage) { return; }
	const router = findRoutedSessionModel(modelUsage, modelEfficiency);
	const counted = new Set<string>();
	const costShare = exactCostShares(modelUsage, costShareUsage);
	for (const [model, usage] of Object.entries(modelUsage)) {
		const key = efficiencyModelKey(model, router, modelEfficiency);
		const entry = ensureDailyEntry(target, key);
		if (!entry) { continue; }
		entry.inputTokens += usage.inputTokens || 0;
		entry.outputTokens += usage.outputTokens || 0;
		entry.cachedReadTokens += usage.cachedReadTokens || 0;
		markTokenOnly(entry, key, usage, modelEfficiency);
		entry.cost += calculateEstimatedCost({ [model]: usage }, modelPricing);
		if (exactCostDollars !== undefined) {
			// Exact billing is per session, not per model: split it by token share, which is
			// also how the router row collects the shares of the real models behind it.
			addExactCost(entry, exactCostDollars * costShare(model), 0);
		}
		// One session, however many real models the router spread it over.
		if (!counted.has(key)) {
			entry.sessions += 1;
			if (exactCostDollars !== undefined) { entry.exactCostSessions = (entry.exactCostSessions ?? 0) + 1; }
			counted.add(key);
		}
	}
}

/**
 * Folds one session's behavioural signals into a daily efficiency aggregate:
 * per-model turn counters are added exactly, while session-level duration, LOC
 * and apply counts are split across models by token share.
 *
 * Unlike {@link accumulateDailyModelTokens}, this must be called *once per
 * session* (on the day of its last activity), because the underlying counters
 * describe the whole session and cannot be attributed to individual days.
 */
export function accumulateDailyModelCounters(
	target: DailyModelEfficiency,
	input: SessionEfficiencyAttribution,
	pricing: { [model: string]: ModelPricing } = {},
): void {
	const shares = computeModelTokenShares(input);
	if (shares.size === 0) { return; }

	for (const [model, counters] of Object.entries(input.modelEfficiency ?? {})) {
		const entry = ensureDailyEntry(target, model);
		if (!entry) { continue; }
		addTurnCounters(entry, counters);
	}

	const hasDuration = (input.activeDurationMs ?? 0) > 0;
	const hasLoc = sessionMeasuredLines(input);
	for (const [model, share] of shares) {
		const entry = ensureDailyEntry(target, model);
		if (!entry) { continue; }
		entry.sessionShare += share;
		if (hasDuration) {
			entry.activeDurationMs += input.activeDurationMs! * share;
			entry.durationSessionShare += share;
		}
		if (hasLoc) { addMeasuredLoc(entry, model, share, input, pricing); }
		entry.applies += (input.applies ?? 0) * share;
		entry.codeBlocks += (input.codeBlocks ?? 0) * share;
		pushSessionRecord(entry, buildModelSessionRecord(model, share, shares.size > 1, hasDuration, input, pricing));
	}
}

/**
 * True when the session's adapter detected edits, so its lines (possibly 0) are a measurement.
 * An undefined `linesAdded`/`linesRemoved` means "not measured" and must never be summed as 0.
 */
export function sessionMeasuredLines(input: Pick<SessionEfficiencyAttribution, 'linesAdded' | 'linesRemoved'>): boolean {
	return input.linesAdded !== undefined || input.linesRemoved !== undefined;
}

/** Folds a measured session's lines — and the cost of exactly that session — into a day entry. */
function addMeasuredLoc(entry: DailyModelEfficiencyEntry, model: string, share: number, input: SessionEfficiencyAttribution, pricing: { [model: string]: ModelPricing }): void {
	entry.linesAdded += (input.linesAdded ?? 0) * share;
	entry.linesRemoved += (input.linesRemoved ?? 0) * share;
	entry.locSessionShare = (entry.locSessionShare ?? 0) + share;
	entry.locCost = (entry.locCost ?? 0) + sessionRecordEstimatedCost(model, input, pricing);
	if (input.exactCostDollars !== undefined) { entry.locExactCost = (entry.locExactCost ?? 0) + input.exactCostDollars * share; }
}

/** Adds a session's exact per-model turn counters to a day entry. */
function addTurnCounters(entry: DailyModelEfficiencyEntry, counters: ModelEfficiencyCounters): void {
	entry.calls += counters.calls;
	entry.toolCalls = (entry.toolCalls ?? 0) + (counters.toolCalls ?? 0);
	entry.editTurns += counters.editTurns;
	entry.oneShotEditTurns += counters.oneShotEditTurns;
	entry.retries += counters.retries;
	addRetryShare(entry, counters);
	entry.selfCorrections += counters.selfCorrections;
	entry.editToolCalls += counters.editToolCalls;
	mergeTurnLatency(entry, counters);
}

function pushSessionRecord(entry: DailyModelEfficiencyEntry, record: ModelSessionRecord): void {
	(entry.sessionRecords ??= []).push(record);
}

/** The latency fields a session record copies from its model's counters (cloned, so records never alias them). */
function sessionRecordLatency(c: ModelEfficiencyCounters): Pick<ModelSessionRecord, 'turnLatency' | 'timedOutputTokens' | 'timedOutputMs'> {
	const out: Pick<ModelSessionRecord, 'turnLatency' | 'timedOutputTokens' | 'timedOutputMs'> = {};
	if (c.turnLatency && c.turnLatency.count > 0) { out.turnLatency = { ...c.turnLatency, buckets: [...c.turnLatency.buckets] }; }
	if (c.timedOutputMs) { out.timedOutputTokens = c.timedOutputTokens ?? 0; out.timedOutputMs = c.timedOutputMs; }
	return out;
}

/**
 * The estimated provider cost of `model`'s part of one session.
 *
 * A routed session's usage arrives folded onto the router id (`hydrafusion`, `auto`),
 * which has no price entry: pricing that folded entry directly gives $0, so the
 * Efficiency view's head-to-head (which reads session records whenever a filter is
 * on) showed a router as free. Each real model that served the router is priced at
 * its own rate instead, the way {@link accumulateDailyModelTokens} prices the day row.
 */
function sessionRecordEstimatedCost(
	model: string,
	input: SessionEfficiencyAttribution,
	pricing: { [model: string]: ModelPricing },
): number {
	const source = input.unroutedModelUsage ?? input.modelUsage;
	if (!source) { return 0; }
	const router = findRoutedSessionModel(source, input.modelEfficiency);
	let cost = 0;
	for (const [m, usage] of Object.entries(source)) {
		if (efficiencyModelKey(m, router, input.modelEfficiency) === model) {
			cost += calculateEstimatedCost({ [m]: usage }, pricing);
		}
	}
	return cost;
}

/** The record's `loc`, present only when the session measured lines (0 is measured, absent is not). */
function sessionRecordLoc(input: SessionEfficiencyAttribution, share: number): { loc?: number } {
	return sessionMeasuredLines(input) ? { loc: ((input.linesAdded ?? 0) + (input.linesRemoved ?? 0)) * share } : {};
}

/** The retry-share fields a session record copies; absent when the counters predate them, so the share stays a gap. */
function sessionRecordRetryShare(c: ModelEfficiencyCounters): RetryShareFields {
	return c.retryTrackedEditTurns === undefined ? {} : { retryEditTurns: c.retryEditTurns ?? 0, retryTrackedEditTurns: c.retryTrackedEditTurns };
}

/** One session's whole-session footprint for `model`; see {@link ModelSessionRecord}. */
function buildModelSessionRecord(
	model: string,
	share: number,
	mixed: boolean,
	hasDuration: boolean,
	input: SessionEfficiencyAttribution,
	pricing: { [model: string]: ModelPricing },
): ModelSessionRecord {
	const usage = input.modelUsage?.[model];
	const c = input.modelEfficiency?.[model] ?? createEmptyModelEfficiencyCounters();
	const scaled = (value: number | undefined): number => (value ?? 0) * share;
	return {
		mixed,
		share,
		inputTokens: usage?.inputTokens || 0,
		outputTokens: usage?.outputTokens || 0,
		cachedReadTokens: usage?.cachedReadTokens || 0,
		...(isTokenOnlyModel(model, input.modelEfficiency) ? { tokenOnly: true } : {}),
		cost: sessionRecordEstimatedCost(model, input, pricing),
		...(input.exactCostDollars !== undefined ? { exactCost: scaled(input.exactCostDollars) } : {}),
		calls: c.calls,
		editTurns: c.editTurns,
		oneShotEditTurns: c.oneShotEditTurns,
		retries: c.retries,
		...sessionRecordRetryShare(c),
		selfCorrections: c.selfCorrections,
		...sessionRecordLoc(input, share),
		activeDurationMs: hasDuration ? scaled(input.activeDurationMs) : 0,
		applies: scaled(input.applies),
		codeBlocks: scaled(input.codeBlocks),
		...sessionRecordLatency(c),
	};
}

/**
 * Maps a parsed session cache entry onto the attribution input shape, preferring
 * the session's own LOC totals and falling back to its edit-scope analysis.
 */
/** The session fields {@link buildSessionEfficiencyAttribution} reads; a `SessionFileCache` satisfies it. */
export type SessionEfficiencySource = Pick<SessionFileCache, 'modelUsage' | 'linesAdded' | 'linesRemoved' | 'copilotExactCostDollars'> & {
	usageAnalysis?: Partial<Pick<SessionUsageAnalysis, 'modelEfficiency' | 'sessionDuration' | 'editScope' | 'applyUsage'>>;
};

export function buildSessionEfficiencyAttribution(sessionData: SessionEfficiencySource): SessionEfficiencyAttribution {
	const analysis = sessionData.usageAnalysis;
	return {
		// Routed sessions are re-keyed so the router's token share lands on the
		// same entry as its turn counters (see findRoutedSessionModel).
		modelUsage: attributeRoutedModelUsage(sessionData.modelUsage, analysis?.modelEfficiency),
		unroutedModelUsage: sessionData.modelUsage,
		modelEfficiency: analysis?.modelEfficiency,
		activeDurationMs: analysis?.sessionDuration?.activeDurationMs,
		linesAdded: sessionData.linesAdded ?? analysis?.editScope?.linesAdded,
		linesRemoved: sessionData.linesRemoved ?? analysis?.editScope?.linesRemoved,
		applies: analysis?.applyUsage?.totalApplies,
		codeBlocks: analysis?.applyUsage?.totalCodeBlocks,
		exactCostDollars: sessionData.copilotExactCostDollars,
	};
}

/** Sums `src` into `target` — used when rolling days up into weeks/months. */export function mergeDailyModelEfficiency(target: DailyModelEfficiency, src: DailyModelEfficiency | undefined): void {
	if (!src) { return; }
	for (const [model, s] of Object.entries(src)) {
		const t = ensureDailyEntry(target, model);
		if (!t) { continue; }
		t.calls += s.calls;
		t.toolCalls = (t.toolCalls ?? 0) + (s.toolCalls ?? 0);
		t.editTurns += s.editTurns;
		t.oneShotEditTurns += s.oneShotEditTurns;
		t.retries += s.retries;
		addRetryShare(t, s);
		t.selfCorrections += s.selfCorrections;
		t.editToolCalls += s.editToolCalls;
		t.inputTokens += s.inputTokens;
		t.outputTokens += s.outputTokens;
		t.cachedReadTokens += s.cachedReadTokens;
		mergeTokenOnly(t, s);
		t.cost += s.cost;
		addExactCost(t, s.exactCost, s.exactCostSessions);
		t.sessions += s.sessions;
		t.sessionShare += s.sessionShare;
		t.activeDurationMs += s.activeDurationMs;
		t.durationSessionShare += s.durationSessionShare;
		t.linesAdded += s.linesAdded;
		t.linesRemoved += s.linesRemoved;
		if (s.locSessionShare !== undefined) { t.locSessionShare = (t.locSessionShare ?? 0) + s.locSessionShare; }
		if (s.locCost !== undefined) { t.locCost = (t.locCost ?? 0) + s.locCost; }
		if (s.locExactCost !== undefined) { t.locExactCost = (t.locExactCost ?? 0) + s.locExactCost; }
		t.applies += s.applies;
		t.codeBlocks += s.codeBlocks;
		mergeTurnLatency(t, s);
		if (s.sessionRecords?.length) { (t.sessionRecords ??= []).push(...s.sessionRecords); }
	}
}

// ---------------------------------------------------------------------------
// Derived display metrics
// ---------------------------------------------------------------------------

/** Derived per-model rates for display. Null means the denominator was zero (render as "—"). */
export interface ModelEfficiencyRates {
	/** Share of edit turns completed without retries or self-corrections (0..1). */
	oneShotRate: number | null;
	/** Average retries per edit turn: a ratio that can exceed 1, never a share. Label it "Retries per edit turn". */
	retryRate: number | null;
	/** Share (0..1) of edit turns with at least one retry ("Edit retry share"); null when no edit turn carries the counter. */
	retryShare: number | null;
	/** Average self-corrections per edit turn. */
	selfCorrectionRate: number | null;
	/** Average estimated cost per user-request turn (USD). */
	costPerCall: number | null;
	/** Average estimated cost per edit turn (USD). */
	costPerEdit: number | null;
	/** Average output tokens per user-request turn. */
	outputTokensPerCall: number | null;
	/** Average tool invocations per user-request turn. */
	toolCallsPerCall: number | null;
	/** Cache-read share of input tokens (0..1). */
	cacheHitRate: number | null;
	/** Median end-to-end turn duration in seconds (histogram p50, accurate to a bucket); null when no turn was timed. */
	medianTurnSeconds: number | null;
	/** Output tokens per second over the timed turns that reported output tokens; null when none did. */
	outputTokensPerSecond: number | null;
	/**
	 * Input tokens per turn that were not served from the prompt cache
	 * (`inputTokens − cachedReadTokens`, excluding token-only sessions). When the source never
	 * reports cache reads ({@link cacheReadsReported} false) this equals the raw
	 * input and is an upper bound.
	 */
	freshInputTokensPerCall: number | null;
	/** Input tokens per turn served from the prompt cache. */
	cachedInputTokensPerCall: number | null;
	/** True when `cachedReadTokens > inputTokens`; the cache rates are then null instead of clamped. */
	cacheContractViolated: boolean;
	/** True when any cache read was reported; false means the fresh figure cannot be trusted as fresh. */
	cacheReadsReported: boolean;
}

/** Output tokens per second from a counter's timed-turn totals; null without a usable denominator. */
export function outputTokensPerSecond(c: Pick<ModelEfficiencyCounters, 'timedOutputTokens' | 'timedOutputMs'>): number | null {
	return c.timedOutputMs && c.timedOutputMs > 0 && (c.timedOutputTokens ?? 0) > 0
		? c.timedOutputTokens! / (c.timedOutputMs / 1000)
		: null;
}

/** Median turn duration in seconds from a counter's histogram; null when empty. */
export function medianTurnSeconds(c: Pick<ModelEfficiencyCounters, 'turnLatency'>): number | null {
	const ms = c.turnLatency ? latencyPercentileMs(c.turnLatency, 0.5) : null;
	return ms === null ? null : ms / 1000;
}

/**
 * True when the counters break the cache contract (`cachedReadTokens <= inputTokens`; see
 * `ModelUsage` in types.ts). Reported, never clamped: a violation means an adapter booked
 * input without its cache reads, so the cache figures derived from it cannot be trusted.
 */
export function cacheContractViolated(c: Pick<ModelEfficiencyCounters, 'cachedReadTokens' | 'inputTokens'>): boolean {
	return c.cachedReadTokens > c.inputTokens;
}

export function deriveModelEfficiencyRates(c: ModelEfficiencyCounters): ModelEfficiencyRates {
	const cacheContractBroken = cacheContractViolated(c);
	// Per-turn ratios use only the tokens of sessions that also booked turns on this model.
	const turn = turnTokenBasis(c);
	const turnInput = turn.input;
	const turnOutput = turn.output;
	const cachedTokens = Math.min(turn.cachedRead, turnInput);
	return {
		cacheContractViolated: cacheContractBroken,
		oneShotRate: c.editTurns > 0 ? c.oneShotEditTurns / c.editTurns : null,
		retryRate: c.editTurns > 0 ? c.retries / c.editTurns : null,
		retryShare: retryShareOf(c),
		selfCorrectionRate: c.editTurns > 0 ? c.selfCorrections / c.editTurns : null,
		costPerCall: c.calls > 0 ? c.cost / c.calls : null,
		costPerEdit: c.editTurns > 0 ? c.cost / c.editTurns : null,
		outputTokensPerCall: c.calls > 0 ? Math.max(0, turnOutput) / c.calls : null,
		toolCallsPerCall: c.calls > 0 ? (c.toolCalls ?? 0) / c.calls : null,
		cacheHitRate: c.inputTokens > 0 && !cacheContractBroken ? c.cachedReadTokens / c.inputTokens : null,
		medianTurnSeconds: medianTurnSeconds(c),
		outputTokensPerSecond: outputTokensPerSecond(c),
		freshInputTokensPerCall: c.calls > 0 && !cacheContractBroken ? Math.max(0, turnInput - cachedTokens) / c.calls : null,
		cachedInputTokensPerCall: c.calls > 0 && !cacheContractBroken ? cachedTokens / c.calls : null,
		cacheReadsReported: c.cachedReadTokens > 0,
	};
}

// ---------------------------------------------------------------------------
// Low-usage filter helpers
// ---------------------------------------------------------------------------

/**
 * Returns the Q1 (25th-percentile) turn count from the usage data as the
 * low-usage cut-off threshold, or null when there are fewer than 4 models
 * (not enough data to define a meaningful outlier boundary).
 *
 * Models with `calls <= threshold` are considered low-usage and can be hidden
 * by the "Exclude low-usage models" filter in the efficiency panel.
 */
export function computeEfficiencyLowUsageThreshold(usage: ModelEfficiencyUsage): number | null {
	const calls = Object.values(usage).map(c => c.calls).sort((a, b) => a - b);
	if (calls.length < 4) { return null; }
	return calls[Math.floor((calls.length - 1) * 0.25)];
}

/**
 * Detects a natural "long tail" cutoff in per-model local usage and returns the names of the
 * models that fall after it, so the UI can collapse them into an "Other models" group.
 *
 * Ranks models by call count (descending) and finds the steepest proportional drop between two
 * consecutive models. Everything at or after that drop is treated as the tail, but only when the
 * drop is a genuine cliff (usage falls to less than half) and at least two models remain in the
 * tail — otherwise usage tapers off gradually and no grouping is applied (empty set returned).
 */
export function computeLongTailModels(usage: ModelEfficiencyUsage): Set<string> {
	const ranked = Object.entries(usage)
		.map(([model, counters]) => ({ model, calls: counters.calls }))
		.sort((a, b) => b.calls - a.calls);
	let cutoffIndex = -1;
	let smallestRatio = 1;
	for (let i = 1; i < ranked.length; i++) {
		const previousCalls = ranked[i - 1].calls;
		if (previousCalls <= 0) { continue; }
		const ratio = ranked[i].calls / previousCalls;
		if (ratio < smallestRatio) {
			smallestRatio = ratio;
			cutoffIndex = i;
		}
	}
	const tailLength = cutoffIndex === -1 ? 0 : ranked.length - cutoffIndex;
	if (cutoffIndex === -1 || smallestRatio >= 0.5 || tailLength < 2) { return new Set(); }
	return new Set(ranked.slice(cutoffIndex).map(entry => entry.model));
}

// ---------------------------------------------------------------------------
// Day + per-editor accumulation (kept paired by construction)
// ---------------------------------------------------------------------------

/**
 * The per-editor slice of a day's model-efficiency counters, created on demand.
 *
 * Every session belongs to exactly one editor, so merging all slices of a day
 * reproduces that day's `modelEfficiency` exactly. The Efficiency view's editor
 * filter depends on that invariant holding, which is why the two writes below
 * live in one function rather than at each call site: a caller cannot update
 * the day total and forget the editor slice.
 */
function getOrCreateEditorSlice(entry: DailyTokenStats, editor: string): DailyModelEfficiency {
	if (!entry.modelEfficiency) { entry.modelEfficiency = {}; }
	if (!entry.editorModelEfficiency) { entry.editorModelEfficiency = {}; }
	if (!Object.hasOwn(entry.editorModelEfficiency, editor) || !entry.editorModelEfficiency[editor]) { entry.editorModelEfficiency[editor] = {}; }
	return entry.editorModelEfficiency[editor];
}

/**
 * Folds a session's token/cost usage into both the day total and the editor
 * slice. See {@link getOrCreateEditorSlice} for why these are not separate calls.
 * `modelEfficiency` is the session's turn counters, used to re-key routed
 * sessions (see {@link accumulateDailyModelTokens}).
 */
export function accumulateDayAndEditorModelTokens(
	entry: DailyTokenStats,
	editor: string,
	modelUsage: ModelUsage,
	pricing: { [model: string]: ModelPricing },
	modelEfficiency?: ModelEfficiencyUsage,
	exactCostDollars?: number,
	costShareUsage?: ModelUsage,
): void {
	const slice = getOrCreateEditorSlice(entry, editor);
	accumulateDailyModelTokens(entry.modelEfficiency!, modelUsage, pricing, modelEfficiency, exactCostDollars, costShareUsage);
	accumulateDailyModelTokens(slice, modelUsage, pricing, modelEfficiency, exactCostDollars, costShareUsage);
}

/**
 * Folds a session's per-model turn counters (and its token-share-attributed
 * duration, LOC and apply counts) into both the day total and the editor slice.
 */
export function accumulateDayAndEditorModelCounters(
	entry: DailyTokenStats,
	editor: string,
	input: SessionEfficiencyAttribution,
	pricing: { [model: string]: ModelPricing } = {},
): void {
	const slice = getOrCreateEditorSlice(entry, editor);
	accumulateDailyModelCounters(entry.modelEfficiency!, input, pricing);
	accumulateDailyModelCounters(slice, input, pricing);
}

/**
 * Days with exact cost and no tokens (billing recorded on a day whose calls carried none): their
 * cost still lands on that day, on the session's models by their token share, with no tokens.
 */
function addBilledOnlyDays(
	dailyStatsMap: Map<string, DailyTokenStats>,
	session: SessionEfficiencySource & { editorType: string; dailyExactCostDollars?: Record<string, number> },
	tokenDays: Set<string>,
	pricing: { [model: string]: ModelPricing },
	modelEfficiency: ModelEfficiencyUsage | undefined,
): void {
	// One call with every model at zero tokens: the session is counted once per row (models routed
	// onto one router row included), and the cost is split by the session's own token shares.
	const none: ModelUsage = {};
	for (const model of Object.keys(session.modelUsage)) {
		if (!isUnsafeObjectKey(model)) { none[model] = { inputTokens: 0, outputTokens: 0, sessions: 0 }; }
	}
	if (Object.keys(none).length === 0) { return; }
	for (const [dayKey, cost] of Object.entries(session.dailyExactCostDollars ?? {})) {
		if (!(cost > 0) || tokenDays.has(dayKey) || !dailyStatsMap.has(dayKey)) { continue; }
		accumulateDayAndEditorModelTokens(dailyStatsMap.get(dayKey)!, session.editorType, none, pricing, modelEfficiency, cost, session.modelUsage);
	}
}

/** A day's exact cost: its own when the session keeps per-day cost, else the session's times the day's share. */
function dayExactCost(session: { copilotExactCostDollars?: number; dailyExactCostDollars?: Record<string, number> }, dayKey: string, fraction: number): number | undefined {
	if (session.copilotExactCostDollars === undefined) { return undefined; }
	if (session.dailyExactCostDollars) { return Object.hasOwn(session.dailyExactCostDollars, dayKey) ? session.dailyExactCostDollars[dayKey] : 0; }
	return session.copilotExactCostDollars * fraction;
}

/**
 * Folds one session's model-efficiency data into day-keyed stats, for hosts without a
 * `SessionFileCache` (the CLI, and the desktop app through it). Mirrors the extension's
 * daily walk: token/cost usage is split across the session's days by `dailyFractions` (or taken
 * from `dailyModelUsage` / `dailyExactCostDollars` when the session keeps them),
 * and the session-level counters (turns, duration, LOC, applies) land on its last active
 * day. Call it after `addSessionToDailyStats()` for the same session, which creates the
 * day entries.
 */
export function addSessionEfficiencyToDailyStats(
	dailyStatsMap: Map<string, DailyTokenStats>,
	session: SessionEfficiencySource & {
		editorType: string;
		dailyFractions: Record<string, number>;
		/** Each day's own model usage and exact cost (sessions placed by their usage records); else both are split by `dailyFractions`. */
		dailyModelUsage?: Record<string, ModelUsage>;
		dailyExactCostDollars?: Record<string, number>;
		/** Counted turns per day; a later day with turns and no tokens is still the session's last active day. */
		dailyInteractions?: Record<string, number>;
	},
	pricing: { [model: string]: ModelPricing },
): void {
	const modelEfficiency = session.usageAnalysis?.modelEfficiency;
	if (!modelEfficiency && Object.keys(session.modelUsage).length === 0) { return; }
	// Only this session's own active days: one created by another session must not receive
	// this session's counters (see activeSessionDays).
	const activeDays = activeSessionDays(session.dailyFractions).filter(([k]) => dailyStatsMap.has(k));
	for (const [dayKey, fraction] of activeDays) {
		accumulateDayAndEditorModelTokens(dailyStatsMap.get(dayKey)!, session.editorType, dayModelUsageOf(session.modelUsage, session.dailyModelUsage, dayKey, fraction), pricing, modelEfficiency, dayExactCost(session, dayKey, fraction));
	}
	addBilledOnlyDays(dailyStatsMap, session, new Set(activeDays.map(([k]) => k)), pricing, modelEfficiency);
	// Session-level counters land on the session's last active day (the same day addSessionToDailyStats
	// gives its lines of code), only among the days it has an entry on.
	const lastDay = daysWithTokensOrTurns(activeDays, session.dailyInteractions, session.dailyModelUsage).filter(([k]) => dailyStatsMap.has(k)).at(-1)?.[0];
	if (lastDay) {
		accumulateDayAndEditorModelCounters(dailyStatsMap.get(lastDay)!, session.editorType, buildSessionEfficiencyAttribution(session), pricing);
	}
}
