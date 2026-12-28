/**
 * Usage analysis functions for session data processing.
 * Analysis and aggregation functions extracted from CopilotTokenTracker.
 */
import { analyzeHydraFusionSession, toHydraFusionRollup, isCopilotFusionAutoSession, resolveCopilotRouterModel } from './hydrafusion';
export { mergeUsageAnalysis, mergeModelEfficiencyTokens, mergeSessionSpend } from './usageAnalysisMerge';
import { MAX_PROMPT_LENGTH, stripInjectedContext } from './repeatedTasks';
import * as fs from 'fs';
import * as path from 'path';
import type { SessionUsageAnalysis, ToolCallUsage, ModeUsage, ContextReferenceUsage, McpToolUsage, ModelPricing, LatencyHistogram } from './types';
import { recordAutonomy } from './autonomy';
import { advanceCliAgentState, createCliAgentState, readVsCodeModeId, recordVsCodeRequestAgents, type CliAgentState } from './agentUsage';
import { classifySessionTurns, createEmptyTaskClassificationResult, type TaskTurnSignal, TASK_CATEGORIES } from './taskClassification';
import { activeDurationFromTurns, wallClockDurationFromTurns, computeEfficiencyFromTurns, jsonRequestToToolCalls, type EfficiencyTurn } from './modelEfficiency';
import { detectCorrectionAnalysis } from './correctionDetection';
import { applyDelta, isJsonlContent, getModelFromRequest, estimateTokensFromText, createEmptyContextRefs, buildReasoningEffortTimeline, extractResponseItemText } from './tokenEstimation';

/**
 * Store the session's first user prompt (truncated) for repeated-task detection. Host-injected
 * context is removed before truncating, so a long `<system-reminder>` cannot push out the text
 * the user (or an orchestrating session's brief) actually wrote.
 */
function _setFirstUserPrompt(analysis: SessionUsageAnalysis, prompt: string | undefined | null): void {
	if (analysis.firstUserPrompt || !prompt) { return; }
	const text = stripInjectedContext(prompt);
	if (!text) { return; }
	analysis.firstUserPrompt = text.slice(0, MAX_PROMPT_LENGTH);
}
export { _setFirstUserPrompt as setFirstUserPrompt };
import { isCopilotAppClientName } from './copilotCliStore';
import { readTextFileWithSizeGuard } from './utils/safeFileRead';
import { readJsonlEventsCached } from './utils/jsonlEventsCache';
import { pathExists } from './utils/fsAsync';
import { lookupMcpServerName } from './utils/toolUtils';
import { getModeType, isMcpTool, normalizeMcpToolName, extractMcpServerName } from './workspaceHelpers';
import { isCopilotCliSessionPath, isJetBrainsSessionPath } from './adapters/adapterPredicates';
import { detectJetBrainsModeFromContent, type JetBrainsMode } from './jetbrains';
import type { IEcosystemAdapter } from './ecosystemAdapter';
import { isAnalyzable } from './ecosystemAdapter';
import { addKeyedCount, isUnsafeObjectKey, ownEntry } from './utils/protoGuard';
import { APPLY_PATCH_TOOLS, applyPatchText, countApplyPatchLines } from './editScopeFromToolCall';
import { createLatencyHistogram, recordLatencyMs } from './latencyHistogram';
import { ClaudeEventRaw, DeltaSessionState, ParsedSessionJson, ResponseItemRaw, SelectionRaw, SessionHeaderRaw, SessionRequestRaw, ToolResultBlockRaw, UsageAnalysisDeps, UsageEventRaw, isParsedSessionJson } from './usageAnalysisTypes';
import { analyzeContentReferences, analyzeRequestContext, analyzeVariableData, deriveConversationPatterns } from './contextReferences';
import { applyModelTierClassification, calculateModelSwitching } from './modelSwitching';
import { normalizeExtension, trackEnhancedMetrics, _asuIsDeltaBased } from './enhancedMetrics';
export { isParsedSessionJson } from './usageAnalysisTypes';
export type { ParsedSessionJson, UsageAnalysisDeps } from './usageAnalysisTypes';
export { analyzeContextReferences, analyzeContentReferences, analyzeVariableData, deriveConversationPatterns, analyzeRequestContext } from './contextReferences';
export { applyModelTierClassification, calculateModelSwitching } from './modelSwitching';
export { trackEnhancedMetrics } from './enhancedMetrics';
export { getModelUsageFromSession } from './sessionModelUsage';


function _asuExtractMessageTextFromRequest(request: SessionRequestRaw): string {
	if (typeof request.message?.text === 'string' && request.message.text.trim()) { return request.message.text; }
	if (Array.isArray(request.message?.parts)) {
		return request.message.parts
			.map(p => typeof p?.text === 'string' ? p.text : '')
			.filter(Boolean)
			.join('\n')
			.trim();
	}
	return '';
}

function _asuExtractToolNamesFromRequest(request: SessionRequestRaw): string[] {
	if (!Array.isArray(request.response)) { return []; }
	const tools: string[] = [];
	for (const responseItemRaw of request.response as ResponseItemRaw[]) {
		if (!responseItemRaw) { continue; }
		if (responseItemRaw.kind !== 'toolInvocationSerialized' && responseItemRaw.kind !== 'prepareToolInvocation') { continue; }
		const toolName = responseItemRaw.toolId || responseItemRaw.toolName || responseItemRaw.invocationMessage?.toolName || responseItemRaw.toolSpecificData?.kind || 'unknown';
		tools.push(toolName);
	}
	return tools;
}

interface TaskClassificationBias {
	planMin: number;
	delegationMin: number;
}

function _asuGetTaskClassificationBias(analysis: SessionUsageAnalysis): TaskClassificationBias {
	const planMin = (analysis.modeUsage.plan > 0 && analysis.modeUsage.plan >= analysis.modeUsage.agent) ? 0.6 : 0;
	const delegationMin = analysis.modeUsage.customAgent > 0
		? Math.min(1, analysis.modeUsage.customAgent / Math.max(1, analysis.taskClassification.turnCount))
		: 0;
	return { planMin, delegationMin };
}

function _asuGetBaseTaskClassificationShare(category: string, bias: TaskClassificationBias): number {
	if (category === 'Planning') { return bias.planMin; }
	if (category === 'Delegation') { return bias.delegationMin; }
	return 0;
}

function _asuApplyTaskClassificationBias(analysis: SessionUsageAnalysis, shares: Record<string, number>, bias: TaskClassificationBias): void {
	if (bias.planMin > 0) {
		analysis.taskClassification.primaryCategory = 'Planning';
		shares['Planning'] = Math.max(shares['Planning'], bias.planMin);
	}
	if (bias.delegationMin > 0) {
		shares['Delegation'] = Math.max(shares['Delegation'], bias.delegationMin);
	}
}

function _asuNormalizeTaskClassificationShares(analysis: SessionUsageAnalysis, shares: Record<string, number>, bias: TaskClassificationBias): void {
	const minSum = bias.planMin + bias.delegationMin;
	if (minSum >= 1) {
		for (const category of TASK_CATEGORIES) {
			shares[category] = category === 'Planning' ? bias.planMin / minSum : category === 'Delegation' ? bias.delegationMin / minSum : 0;
		}
		return;
	}

	let freeSum = 0;
	for (const category of TASK_CATEGORIES) {
		const base = _asuGetBaseTaskClassificationShare(category, bias);
		freeSum += Math.max(0, shares[category] - base);
	}
	const remaining = 1 - minSum;
	if (freeSum > 0) {
		for (const category of TASK_CATEGORIES) {
			const base = _asuGetBaseTaskClassificationShare(category, bias);
			const extra = Math.max(0, shares[category] - base);
			shares[category] = base + extra * (remaining / freeSum);
		}
		return;
	}

	addKeyedCount(shares, analysis.taskClassification.primaryCategory, remaining);
}

function _asuFinalizeTaskClassificationPrimaryCategory(analysis: SessionUsageAnalysis, shares: Record<string, number>, delegationMin: number): void {
	if (delegationMin > 0 && shares['Delegation'] >= shares[analysis.taskClassification.primaryCategory]) {
		analysis.taskClassification.primaryCategory = 'Delegation';
	}
}

function _asuFinalizeTaskClassification(analysis: SessionUsageAnalysis, turns: TaskTurnSignal[]): void {
	analysis.taskClassification = turns.length > 0 ? classifySessionTurns(turns) : createEmptyTaskClassificationResult();

	const shares = analysis.taskClassification.categoryShares;
	const bias = _asuGetTaskClassificationBias(analysis);
	_asuApplyTaskClassificationBias(analysis, shares, bias);
	_asuNormalizeTaskClassificationShares(analysis, shares, bias);
	_asuFinalizeTaskClassificationPrimaryCategory(analysis, shares, bias.delegationMin);
}


/**
 * Increment the appropriate mode counter based on modeType string.
 */
function incrementModeUsage(modeType: string, modeUsage: ModeUsage): void {
	if (modeType === 'agent') {
		modeUsage.agent++;
	} else if (modeType === 'plan') {
		modeUsage.plan++;
	} else if (modeType === 'customAgent') {
		modeUsage.customAgent++;
	} else {
		modeUsage.ask++;
	}
}

/**
 * Record a tool invocation, routing to MCP counters or regular tool-call counters.
 */
function recordToolOrMcpInvocation(
	toolName: string,
	analysis: SessionUsageAnalysis,
	toolNameMap: { [key: string]: string }
): void {
	if (isMcpTool(toolName)) {
		// Count as MCP tool
		analysis.mcpTools.total++;
		const serverName = extractMcpServerName(toolName, toolNameMap);
		addKeyedCount(analysis.mcpTools.byServer, serverName, 1);
		const normalizedTool = normalizeMcpToolName(toolName);
		addKeyedCount(analysis.mcpTools.byTool, normalizedTool, 1);
	} else {
		// Count as regular tool call
		analysis.toolCalls.total++;
		addKeyedCount(analysis.toolCalls.byTool, toolName, 1);
	}
}

/**
 * Record the outcome of one completed tool call: it is counted as completed, an
 * explicit failure flag increments the failure count, and an observed
 * start→complete duration feeds the latency histogram. The only writer of the
 * `completedBy*`, `failuresBy*` and `latencyBy*` maps, so every session format
 * that gains a success flag or timestamps funnels through the same bookkeeping.
 *
 * `mcpServer` is the server name when the call is known to be an MCP call
 * (Copilot CLI tags the start event; other formats derive it from the tool-name
 * prefix). MCP calls are recorded per server under `mcpTools` only, mirroring how
 * `recordToolOrMcpInvocation` keeps MCP calls out of `toolCalls`; everything else
 * is recorded per tool under `toolCalls`.
 *
 * `success` is tri-state: `true` / `false` are explicit outcomes and count toward
 * `completedBy*` (and `failuresBy*`); `undefined` means the log recorded a result
 * but no verdict (older Copilot CLI schemas omit `success`), so the call stays out
 * of the reliability denominator entirely and only its latency is kept.
 * Unpaired or timestamp-less calls pass `undefined` for `durationMs`.
 */
export function recordToolOutcome(
	analysis: SessionUsageAnalysis,
	toolName: string,
	mcpServer: string | undefined,
	success: boolean | undefined,
	durationMs: number | undefined,
): void {
	if (!toolName || isUnsafeObjectKey(toolName)) { return; }
	const server = mcpServer && !isUnsafeObjectKey(mcpServer) ? mcpServer : undefined;
	const maps = server ? _rtoMcpMaps(analysis.mcpTools) : _rtoToolMaps(analysis.toolCalls);
	const key = server ?? toolName;
	if (success !== undefined) {
		const completed = maps.completed();
		addKeyedCount(completed, key, 1);
	}
	if (success === false) {
		const failures = maps.failures();
		addKeyedCount(failures, key, 1);
	}
	if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) {
		const latency = maps.latency();
		const histogram = ownEntry(latency, key, createLatencyHistogram);
		if (histogram) { recordLatencyMs(histogram, durationMs); }
	}
}

/** Lazy accessors for the three outcome maps, so an absent map stays absent until it has a value. */
type RtoOutcomeMaps = {
	completed: () => { [key: string]: number };
	failures: () => { [key: string]: number };
	latency: () => { [key: string]: LatencyHistogram };
};

function _rtoToolMaps(tools: ToolCallUsage): RtoOutcomeMaps {
	return {
		completed: () => tools.completedByTool ??= {},
		failures: () => tools.failuresByTool ??= {},
		latency: () => tools.latencyByTool ??= {},
	};
}

function _rtoMcpMaps(mcp: McpToolUsage): RtoOutcomeMaps {
	return {
		completed: () => mcp.completedByServer ??= {},
		failures: () => mcp.failuresByServer ??= {},
		latency: () => mcp.latencyByServer ??= {},
	};
}

/** Process a single reconstructed request for mode/tool/context analysis. */
function _pdsaProcessResponses(request: SessionRequestRaw, analysis: SessionUsageAnalysis, toolNameMap: Record<string, string>): void {
	if (!request.response || !Array.isArray(request.response)) { return; }
	for (const responseItemRaw of request.response as ResponseItemRaw[]) {
		if (!responseItemRaw) { continue; }
		if (responseItemRaw.kind === 'toolInvocationSerialized' || responseItemRaw.kind === 'prepareToolInvocation') {
			const toolName = responseItemRaw.toolId || responseItemRaw.toolName || responseItemRaw.invocationMessage?.toolName || responseItemRaw.toolSpecificData?.kind || 'unknown';
			recordToolOrMcpInvocation(toolName, analysis, toolNameMap);
		}
	}
}

function _pdsaProcessRequest(
	deps: Pick<UsageAnalysisDeps, 'toolNameMap'>,
	request: SessionRequestRaw,
	sessionModeType: string,
	analysis: SessionUsageAnalysis,
	taskTurns: TaskTurnSignal[]
): void {
	if (!request.requestId) { return; }
	incrementModeUsage(sessionModeType, analysis.modeUsage);
	if (request.agent?.id) {
		analysis.toolCalls.total++;
		addKeyedCount(analysis.toolCalls.byTool, request.agent.id, 1);
	}
	analyzeRequestContext(request, analysis.contextReferences);
	_pdsaProcessResponses(request, analysis, deps.toolNameMap);
	const turn: TaskTurnSignal = {
		messageText: _asuExtractMessageTextFromRequest(request),
		toolNames: _asuExtractToolNamesFromRequest(request),
	};
	taskTurns.push(turn);
}

function _pdsaGetReqModel(req: SessionRequestRaw, defaultModel: string, modelPricing: { [key: string]: ModelPricing }): string {
	return getModelFromRequest(req, modelPricing, defaultModel);
}

function _pdsaCountModelSwitches(models: string[]): number {
	let count = 0;
	for (let i = 1; i < models.length; i++) { if (models[i] !== models[i - 1]) { count++; } }
	return count;
}

function _pdsaGetSessionDefaultModel(sessionState: DeltaSessionState): string {
	const sm = sessionState.selectedModel;
	const ism = sessionState.inputState?.selectedModel;
	return (sm?.identifier || sm?.metadata?.id || ism?.identifier || ism?.metadata?.id || 'gpt-4o').replace(/^copilot\//, '');
}

/** Extract model switching statistics from a reconstructed delta session state. */
function _pdsaExtractModelSwitching(
	deps: Pick<UsageAnalysisDeps, 'modelPricing'>,
	sessionState: DeltaSessionState,
	requests: SessionRequestRaw[],
	analysis: SessionUsageAnalysis
): void {
	const sessionDefaultModel = _pdsaGetSessionDefaultModel(sessionState);

	const sm = sessionState.selectedModel;
	const ism = sessionState.inputState?.selectedModel;
	const sessionSelectedId = (sm?.identifier || ism?.identifier || '').replace(/^copilot\//, '');
	if (sessionSelectedId === 'auto') { analysis.modelSwitching.autoSessions = 1; }

	const models: string[] = [];
	for (const req of requests) {
		if (!req || !req.requestId) { continue; }
		const reqModel = _pdsaGetReqModel(req, sessionDefaultModel, deps.modelPricing);
		models.push(reqModel);
		const reqModelLower = reqModel.toLowerCase();
		if (reqModelLower.includes('foundry') && (reqModelLower.includes('microsoft') || reqModelLower.includes('aitk'))) {
			analysis.modelSwitching.foundryWindowsSessions = 1;
		}
	}
	const uniqueModels = [...new Set(models)];
	analysis.modelSwitching.uniqueModels = uniqueModels;
	analysis.modelSwitching.modelCount = uniqueModels.length;
	analysis.modelSwitching.totalRequests = models.length;
	analysis.modelSwitching.switchCount = _pdsaCountModelSwitches(models);
	applyModelTierClassification(deps.modelPricing, uniqueModels, models, analysis);
}

/** Extract thinking effort data from delta JSONL lines and populate analysis. */
function _pdsaExtractThinkingEffort(lines: string[], requests: SessionRequestRaw[], analysis: SessionUsageAnalysis): void {
	const { effortByRequestId, defaultEffort, switchCount: effortSwitchCount } = buildReasoningEffortTimeline(lines);
	if (defaultEffort === null && effortByRequestId.size === 0) { return; }
	const byEffort: { [effort: string]: number } = {};
	for (const [, effort] of effortByRequestId) {
		addKeyedCount(byEffort, effort, 1);
	}
	if (effortByRequestId.size === 0 && defaultEffort !== null) {
		byEffort[defaultEffort] = requests.length;
	}
	analysis.thinkingEffort = { byEffort, switchCount: effortSwitchCount, defaultEffort };
}

/**
 * Process a fully-reconstructed delta session state to populate usage analysis.
 * Handles mode detection, context references, tool invocations, model switching,
 * thinking effort extraction, and conversation pattern derivation.
 */
function processDeltaSessionAnalysis(
	deps: Pick<UsageAnalysisDeps, 'toolNameMap' | 'modelPricing'>,
	sessionState: DeltaSessionState,
	lines: string[],
	analysis: SessionUsageAnalysis
): void {
	const taskTurns: TaskTurnSignal[] = [];
	const sessionModeType = sessionState.inputState?.mode
		? getModeType(sessionState.inputState.mode)
		: 'ask';

	// Detect implicit selections
	if (sessionState.inputState?.selections && Array.isArray(sessionState.inputState.selections)) {
		for (const sel of sessionState.inputState.selections) {
			if (sel && (sel.startLineNumber !== sel.endLineNumber || sel.startColumn !== sel.endColumn)) {
				analysis.contextReferences.implicitSelection++;
				break;
			}
		}
	}

	const requests = (sessionState.requests ?? []) as SessionRequestRaw[];
	for (const request of requests) {
		_pdsaProcessRequest(deps, request, sessionModeType, analysis, taskTurns);
	}

	_pdsaExtractModelSwitching(deps, sessionState, requests, analysis);
	_pdsaExtractThinkingEffort(lines, requests, analysis);
	_asuFinalizeTaskClassification(analysis, taskTurns);
	_applyJsonRequestsEfficiency(requests, _pdsaGetSessionDefaultModel(sessionState), deps.modelPricing, analysis);
	deriveConversationPatterns(analysis);
}

/** Session-level default model of a plain JSON Copilot Chat session. */
function _jsonSessionDefaultModel(parsed: ParsedSessionJson): string {
	return (parsed.selectedModel?.identifier || parsed.selectedModel?.metadata?.id || 'unknown').replace(/^copilot\//, '');
}

/**
 * Compute per-model efficiency counters (issue #1649) from JSON/delta session
 * requests and attach them to the analysis when any request produced a turn.
 * Also runs correction-moment detection over the same turns — requests carry
 * the user message text and response items needed for it.
 */
function _applyJsonRequestsEfficiency(
	requests: SessionRequestRaw[],
	defaultModel: string,
	modelPricing: { [key: string]: ModelPricing },
	analysis: SessionUsageAnalysis
): void {
	const turns: EfficiencyTurn[] = [];
	for (const req of requests) {
		if (!req) { continue; }
		turns.push({
			model: _pdsaGetReqModel(req, defaultModel, modelPricing),
			toolCalls: jsonRequestToToolCalls(req),
			userMessage: typeof req.message?.text === 'string' ? req.message.text : undefined,
			assistantResponse: _jsonRequestAssistantText(req),
			timestamp: typeof req.timestamp === 'number' ? new Date(req.timestamp).toISOString() : null,
			...(_jsonRequestEndTimestamp(req) ? { endTimestamp: _jsonRequestEndTimestamp(req) } : {}),
			...(_jsonRequestCompletionTokens(req) > 0 ? { actualUsage: { completionTokens: _jsonRequestCompletionTokens(req) } } : {}),
		});
	}
	if (turns.length === 0) { return; }
	analysis.modelEfficiency = computeEfficiencyFromTurns(turns);
	_setFirstUserPrompt(analysis, turns.find(t => t.userMessage)?.userMessage);
	_setCorrectionDetection(analysis, turns);
}

/** `timestamp + timings.totalElapsed` — the same window `_accumulateRequestTiming` uses for active time. */
function _jsonRequestEndTimestamp(req: SessionRequestRaw): string | null {
	const elapsed = req.result?.timings?.totalElapsed;
	if (typeof req.timestamp !== 'number' || typeof elapsed !== 'number' || elapsed < 0) { return null; }
	return new Date(req.timestamp + elapsed).toISOString();
}

/** Reported output tokens of a request (old, new or insiders result layout); 0 when not reported. */
function _jsonRequestCompletionTokens(req: SessionRequestRaw): number {
	const result = req.result;
	const candidates = [result?.usage?.completionTokens, result?.outputTokens, result?.metadata?.outputTokens];
	return candidates.find((n): n is number => typeof n === 'number' && n > 0) ?? 0;
}

/**
 * Give a session without Copilot Chat's `timings.totalElapsed` an active duration
 * from the same turn windows its latency histogram uses. Never overrides a value
 * a source already measured.
 */
function _applyTurnActiveDuration(analysis: SessionUsageAnalysis, turns: EfficiencyTurn[]): void {
	if (!analysis.sessionDuration || analysis.sessionDuration.activeDurationMs > 0) { return; }
	const activeDurationMs = activeDurationFromTurns(turns);
	if (activeDurationMs > 0) {
		const sd = analysis.sessionDuration;
		sd.activeDurationMs = activeDurationMs;
		// The duration spans first start to last END, so it can never be shorter than the active time.
		sd.totalDurationMs = Math.max(sd.totalDurationMs, wallClockDurationFromTurns(turns), activeDurationMs);
		sd.avgDurationMs = sd.totalDurationMs;
	}
}

function _setCorrectionDetection(analysis: SessionUsageAnalysis, turns: EfficiencyTurn[]): void {
	const detection = detectCorrectionAnalysis(turns);
	if (detection.moments.length === 0) { return; }
	analysis.correctionMoments = detection.moments;
	analysis.correctionCounts = detection.counts;
}

/** Concatenate the non-thinking text of a JSON request's response items (correction detection only). */
function _jsonRequestAssistantText(req: SessionRequestRaw): string | undefined {
	if (!Array.isArray(req.response)) { return undefined; }
	let text = '';
	for (const item of req.response) {
		const { text: itemText, isThinking } = extractResponseItemText(item);
		if (itemText && !isThinking) { text += itemText; }
	}
	return text || undefined;
}

// --- processJsonSessionRequests helpers ---

/** Determine the mode string for a single request based on agent id or session mode. */
function _pjsrDetermineMode(request: SessionRequestRaw, sessionContent: ParsedSessionJson): string {
	if (request.agent?.id) {
		const agentId = request.agent.id.toLowerCase();
		if (agentId.includes('agent')) { return 'agent'; }
	}
	if (sessionContent.mode?.id) {
		const modeId = sessionContent.mode.id.toLowerCase();
		if (modeId.includes('agent')) { return 'agent'; }
	}
	return 'ask';
}

/** Process one response item: route tool/MCP invocations, handle MCP server starts and inline references. */
function _pjsrProcessResponseItem(
	responseItem: ResponseItemRaw,
	analysis: SessionUsageAnalysis,
	deps: Pick<UsageAnalysisDeps, 'toolNameMap'>
): void {
	if (responseItem.kind === 'toolInvocationSerialized' || responseItem.kind === 'prepareToolInvocation') {
		const toolName = responseItem.toolId || responseItem.toolName || responseItem.invocationMessage?.toolName || 'unknown';
		recordToolOrMcpInvocation(toolName, analysis, deps.toolNameMap);
	}
	if (responseItem.kind === 'mcpServersStarting' && responseItem.didStartServerIds) {
		for (const serverId of responseItem.didStartServerIds) {
			analysis.mcpTools.total++;
			const server = lookupMcpServerName(serverId, deps.toolNameMap) ?? serverId;
			addKeyedCount(analysis.mcpTools.byServer, server, 1);
		}
	}
	if (responseItem.kind === 'inlineReference' && responseItem.inlineReference) {
		analyzeContentReferences([responseItem], analysis.contextReferences);
	}
}

/** Process a single JSON session request: update mode, context references, and response items. */
function _pjsrProcessRequest(
	deps: Pick<UsageAnalysisDeps, 'toolNameMap'>,
	request: SessionRequestRaw,
	sessionContent: ParsedSessionJson,
	analysis: SessionUsageAnalysis,
	taskTurns: TaskTurnSignal[]
): void {
	const requestMode = _pjsrDetermineMode(request, sessionContent);
	if (requestMode === 'agent') { analysis.modeUsage.agent++; }
	else { analysis.modeUsage.ask++; }
	analyzeRequestContext(request, analysis.contextReferences);
	if (request.response && Array.isArray(request.response)) {
		for (const responseItemRaw of request.response as ResponseItemRaw[]) {
			if (!responseItemRaw) { continue; }
			_pjsrProcessResponseItem(responseItemRaw, analysis, deps);
		}
	}
	taskTurns.push({
		messageText: _asuExtractMessageTextFromRequest(request),
		toolNames: _asuExtractToolNamesFromRequest(request),
	});
}

/**
 * Process requests in a regular JSON session file.
 * Populates mode usage, context references, and tool/MCP invocations.
 */
function processJsonSessionRequests(
	deps: Pick<UsageAnalysisDeps, 'toolNameMap' | 'modelPricing'>,
	sessionContent: ParsedSessionJson,
	analysis: SessionUsageAnalysis
): void {
	if (!sessionContent.requests || !Array.isArray(sessionContent.requests)) { return; }
	recordVsCodeRequestAgents(analysis, sessionContent.requests as SessionRequestRaw[], sessionContent.requests.map(() => sessionContent.mode?.id));
	const taskTurns: TaskTurnSignal[] = [];
	for (const requestRaw of sessionContent.requests) {
		_pjsrProcessRequest(deps, requestRaw as SessionRequestRaw, sessionContent, analysis, taskTurns);
	}
	_asuFinalizeTaskClassification(analysis, taskTurns);
	_applyJsonRequestsEfficiency(
		sessionContent.requests as SessionRequestRaw[],
		_jsonSessionDefaultModel(sessionContent),
		deps.modelPricing,
		analysis
	);
}

/**
 * Classifies unique models by tier and counts requests per tier.
 * Called before each early return in analyzeSessionUsage so that all session
 * formats (OpenCode, Visual Studio, Crush, Continue) populate the tier-breakdown
 * shown by the Multi-Model Usage section in the usage analysis view.
 */
/**
 * Read Claude Code session events from a JSONL file for usage analysis.
 * Lightweight: only used internally by analyzeSessionUsage.
 */
export async function readClaudeCodeEventsForAnalysis(sessionFilePath: string): Promise<ClaudeEventRaw[]> {
	try {
		return await readJsonlEventsCached(sessionFilePath, false, () => fs.promises.readFile(sessionFilePath, 'utf8')) as ClaudeEventRaw[];
	} catch {
		return [];
	}
}

/**
 * Increment `analysis.skillCalls` for `skillName`, lazily initializing the bucket.
 * Shared low-level helper — every adapter capable of resolving a specific skill/command
 * name from its own session format (whatever that format's representation looks like)
 * funnels through this one function, so `skillCalls` stays consistent across editors.
 */
export function addSkillCall(analysis: SessionUsageAnalysis, skillName: string): void {
	if (!analysis.skillCalls) { analysis.skillCalls = { total: 0, byName: {} }; }
	analysis.skillCalls.total++;
	addKeyedCount(analysis.skillCalls.byName, skillName, 1);
}

/**
 * Create an empty SessionUsageAnalysis object, used as the baseline for adapter analyzeUsage() implementations.
 */
export function createEmptySessionUsageAnalysis(): SessionUsageAnalysis {
	return {
		toolCalls: { total: 0, byTool: {} },
		modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0 },
		contextReferences: createEmptyContextRefs(),
		mcpTools: { total: 0, byServer: {}, byTool: {} },
		taskClassification: createEmptyTaskClassificationResult(),
		skillCalls: { total: 0, byName: {} },
		modelSwitching: {
			uniqueModels: [],
			modelCount: 0,
			switchCount: 0,
			autoSessions: 0,
			foundryWindowsSessions: 0,
			unknownProviderSessions: 0,
			selectedModelExtensions: [],
			unknownProviderModels: [],
			tiers: { standard: [], premium: [], unknown: [] },
			hasMixedTiers: false,
			standardRequests: 0,
			premiumRequests: 0,
			unknownRequests: 0,
			totalRequests: 0,
			costBuckets: { low: [], medium: [], high: [], unknown: [] },
			hasMixedCosts: false,
			lowCostRequests: 0,
			mediumCostRequests: 0,
			highCostRequests: 0,
		},
	};
}

/** Mutable mode state passed through JSONL event handlers. */
type AsuModeState = { sessionMode: string };
/** A tool call seen on tool.execution_start and awaiting its tool.execution_complete. */
type AsuPendingToolCall = {
	toolName: string;
	args: Record<string, string>;
	effCall?: EfficiencyTurn['toolCalls'][number];
	/** MCP server name tagged on the start event (`data.mcpServerName` / `data.mcpServer`), if any. */
	mcpServerName?: string;
	/** Epoch ms of the start event, or undefined when the event had no parseable timestamp. */
	startedAt?: number;
};

/** Mutable CLI tracking state passed through JSONL event handlers. */
type AsuCliState = {
	defaultModel: string;
	defaultEffort: string | null;
	requestCount: number;
	effortByRequest: { [effort: string]: number };
	pendingToolCalls: Map<string, AsuPendingToolCall>;
	editedFilePaths: Set<string>;
	/** Per-user-turn tool-call sequences for model efficiency metrics (issue #1649). */
	efficiencyTurns: EfficiencyTurn[];
	/** Which custom agent the user has selected (Copilot CLI `subagent.selected`). */
	agent: CliAgentState;
	/** The session selected `auto` and Copilot Fusion routed it (see isCopilotFusionAutoSession). */
	fusionAuto: boolean;
};

/** Append a tool call to the current (or an implicit first) efficiency turn. */
function _asuAppendEfficiencyToolCall(cliState: AsuCliState, toolName: string, args: Record<string, string> | undefined): EfficiencyTurn['toolCalls'][number] {
	let turn = cliState.efficiencyTurns[cliState.efficiencyTurns.length - 1];
	if (!turn) {
		turn = { model: cliState.defaultModel, toolCalls: [] };
		cliState.efficiencyTurns.push(turn);
	}
	const call: EfficiencyTurn['toolCalls'][number] = { toolName, arguments: args ? JSON.stringify(args) : undefined };
	turn.toolCalls.push(call);
	return call;
}

/** Reconstruct delta state from all lines and dispatch to processDeltaSessionAnalysis. */
function _asuReconstructAndProcessDeltaState(
	deps: UsageAnalysisDeps,
	lines: string[],
	analysis: SessionUsageAnalysis
): void {
	let sessionState: DeltaSessionState = {};
	let permissionLevel: string | undefined;
	// permissionLevel (autopilot vs default) can be toggled mid-session, so remember the value in
	// force when each request first appeared rather than only the final one.
	const levelByRequest: (string | undefined)[] = [];
	// Same for the selected agent (`inputState.mode.id`), used when a request carries no `modeInfo`.
	let modeId: string | undefined;
	const modeIdByRequest: (string | undefined)[] = [];
	for (const line of lines) {
		try {
			const delta = JSON.parse(line);
			sessionState = applyDelta(sessionState, delta) as DeltaSessionState;
			permissionLevel = _asuReadPermissionLevel(delta) ?? permissionLevel;
			modeId = readVsCodeModeId(delta) ?? modeId;
			const requestCount = Array.isArray(sessionState.requests) ? sessionState.requests.length : 0;
			while (levelByRequest.length < requestCount) { levelByRequest.push(permissionLevel); modeIdByRequest.push(modeId); }
		} catch { /* skip invalid lines */ }
	}
	processDeltaSessionAnalysis(deps, sessionState, lines, analysis);
	if (Array.isArray(sessionState.requests)) {
		(sessionState.requests as SessionRequestRaw[]).forEach((req, i) => { if (req?.requestId) { recordAutonomy(analysis, levelByRequest[i]); } });
		recordVsCodeRequestAgents(analysis, sessionState.requests as SessionRequestRaw[], modeIdByRequest);
	}
}

/** Read a VS Code `inputState.permissionLevel` value from a kind-0 (header) or kind-1 (patch) delta event. */
function _asuReadPermissionLevel(delta: UsageEventRaw | null | undefined): string | undefined {
	const headerLevel = delta?.kind === 0 ? (delta.v as SessionHeaderRaw | null | undefined)?.inputState?.permissionLevel : undefined;
	if (typeof headerLevel === 'string') { return headerLevel; }
	if (delta?.kind === 1 && delta.k?.[0] === 'inputState' && delta.k?.[1] === 'permissionLevel' && typeof delta.v === 'string') { return delta.v; }
	return undefined;
}

/** Check if a selection range represents an actual selection (not just cursor position). */
function _asuCheckImplicitSelection(selections: unknown[], refs: ContextReferenceUsage): void {
	for (const sel of selections) {
		const s = sel as SelectionRaw | null | undefined;
		if (s && (s.startLineNumber !== s.endLineNumber || s.startColumn !== s.endColumn)) {
			refs.implicitSelection++;
			break;
		}
	}
}

/** Handle VS Code incremental format kind=0 (session header) events. */
 
function _asuHandleKind0Event(event: UsageEventRaw, analysis: SessionUsageAnalysis, modeState: AsuModeState): void {
	if (event.kind !== 0) { return; }
	const inputState = (event.v as SessionHeaderRaw | null | undefined)?.inputState;
	if (!inputState?.mode) { return; }
	modeState.sessionMode = getModeType(inputState.mode);
	if (!Array.isArray(inputState.selections)) { return; }
	_asuCheckImplicitSelection(inputState.selections, analysis.contextReferences);
}

/** Handle VS Code incremental format kind=1 (incremental update) events. */
 
function _asuHandleKind1Event(event: UsageEventRaw, analysis: SessionUsageAnalysis, modeState: AsuModeState): void {
	if (event.kind !== 1) { return; }
	if (event.k?.includes('mode') && event.v) { modeState.sessionMode = getModeType(event.v as Parameters<typeof getModeType>[0]); }
	if (event.k?.includes('selections') && Array.isArray(event.v)) {
		_asuCheckImplicitSelection(event.v, analysis.contextReferences);
	}
	if (event.k?.includes('contentReferences') && Array.isArray(event.v)) {
		analyzeContentReferences(event.v, analysis.contextReferences);
	}
	if (event.k?.includes('variableData') && event.v) {
		analyzeVariableData(event.v, analysis.contextReferences);
	}
}

/** Extract the tool name from a response item. */
function _asuExtractToolName(item: ResponseItemRaw): string {
	return item.toolId || item.toolName || item.invocationMessage?.toolName || item.toolSpecificData?.kind || 'unknown';
}

/** Record tool invocations from a full response array (kind=2 with requests). */
function _asuProcessResponseItems(items: ResponseItemRaw[], analysis: SessionUsageAnalysis): void {
	for (const item of items) {
		if (!item) { continue; }
		if (item.kind === 'toolInvocationSerialized' || item.kind === 'prepareToolInvocation') {
			analysis.toolCalls.total++;
			const toolName = _asuExtractToolName(item);
			addKeyedCount(analysis.toolCalls.byTool, toolName, 1);
		}
	}
}

/** Record tool invocations from a response update array (kind=2 with response). */
function _asuProcessResponseUpdates(items: unknown[], analysis: SessionUsageAnalysis): void {
	for (const responseItem of items) {
		const item = responseItem as ResponseItemRaw;
		if (!item) { continue; }
		if (item.kind === 'toolInvocationSerialized') {
			analysis.toolCalls.total++;
			const toolName = _asuExtractToolName(item);
			addKeyedCount(analysis.toolCalls.byTool, toolName, 1);
		}
	}
}

/** Process a single request from a kind=2 requests array. */
 
function _asuProcessRequest(request: SessionRequestRaw, analysis: SessionUsageAnalysis, sessionMode: string): void {
	if (request.requestId) { incrementModeUsage(sessionMode, analysis.modeUsage); }
	if (request.agent?.id) {
		analysis.toolCalls.total++;
		addKeyedCount(analysis.toolCalls.byTool, request.agent.id, 1);
	}
	analyzeRequestContext(request, analysis.contextReferences);
	if (request.response && Array.isArray(request.response)) {
		_asuProcessResponseItems(request.response as ResponseItemRaw[], analysis);
	}
}

/** Handle VS Code incremental format kind=2 (batch add) events. */
 
function _asuHandleKind2Event(event: UsageEventRaw, analysis: SessionUsageAnalysis, modeState: AsuModeState, toolNameMap: { [key: string]: string }): void {
	if (event.kind !== 2) { return; }
	if (event.k?.[0] === 'requests' && Array.isArray(event.v)) {
		for (const request of event.v) {
			_asuProcessRequest(request, analysis, modeState.sessionMode);
		}
	}
	if (event.k?.includes('response') && Array.isArray(event.v)) {
		_asuProcessResponseUpdates(event.v, analysis);
	}
}

function _asuHandleSessionStartEvent(data: Record<string, unknown>, cliState: AsuCliState): void {
	if (typeof data.selectedModel === 'string') { cliState.defaultModel = resolveCopilotRouterModel(data.selectedModel, cliState.fusionAuto); }
	if (typeof data.reasoningEffort === 'string') { cliState.defaultEffort = data.reasoningEffort; }
}

function _asuHandleUserMessageMode(jetBrainsMode: JetBrainsMode | null, analysis: SessionUsageAnalysis): void {
	if (jetBrainsMode === 'agent') { analysis.modeUsage.agent++; }
	else if (jetBrainsMode === 'ask') { analysis.modeUsage.ask++; }
	else { analysis.modeUsage.cli++; }
}

/**
 * Analyze CLI user.message attachments (images pasted from clipboard and @file references).
 * Images arrive with a displayName ending in '-clipboard.png'.
 * File/code references attached via @filename arrive with displayName '<N> lines' (for code)
 * or as the bare filename (for non-image files like markdown docs).
 */
export function analyzeCliAttachments(attachments: unknown, refs: ContextReferenceUsage): void {
	if (!Array.isArray(attachments)) { return; }
	for (const att of attachments) {
		if (!att || typeof att !== 'object') { continue; }
		const displayName: unknown = (att as Record<string, unknown>)['displayName'];
		if (typeof displayName !== 'string') { continue; }
		if (/clipboard\.png$/i.test(displayName)) {
			// Clipboard image pasted into the CLI chat
			addKeyedCount(refs.byKind, 'copilot.image', 1);
		} else if (/^\d+ lines$/.test(displayName) || /\.[a-z0-9]+$/i.test(displayName)) {
			// @file reference: either 'N lines' (code file) or 'filename.ext' (doc/text file)
			refs.file++;
		}
	}
}

/**
 * Resolve a user-typed slash invocation from Copilot CLI's plain-text `user.message` content
 * (e.g. `/graphify`, `/chronicle standup`). Unlike Claude Code (which wraps explicit
 * invocations in `<command-message>`/`<command-name>` tags), Copilot CLI's raw command is
 * the literal message text — no wrapper. Deliberately agnostic (no allowlist), matching
 * any registered skill/command name, not just a hardcoded few.
 */
export function extractInvokedSkillNameFromPlainText(content: unknown): string | null {
	if (typeof content !== 'string') { return null; }
	const m = content.trim().match(/^\/([a-zA-Z0-9_-]+)(?:\s|$)/);
	return m ? m[1] : null;
}

function _asuCorrectionUserMessage(event: UsageEventRaw): string | undefined {
	const content = event.data?.content;
	if (typeof content !== 'string') { return undefined; }
	const source = event.data?.source;
	const generated = (typeof source === 'string' && (source.startsWith('skill-') || source.startsWith('agent-')))
		|| /^\s*<(?:skill-context|cross_session_message|system_(?:notification|reminder))\b/i.test(content);
	return generated ? undefined : content;
}

/** Create the efficiency turn for a user.message event (with human text for correction detection). */
function _asuCreateEfficiencyTurn(event: UsageEventRaw, cliState: AsuCliState): EfficiencyTurn {
	return {
		model: event.model || cliState.defaultModel,
		toolCalls: [],
		userMessage: _asuCorrectionUserMessage(event),
		timestamp: typeof event.timestamp === 'string' ? event.timestamp : null,
	};
}

/** Handle Copilot CLI events (session.start, session.model_change, user.message). */

function _asuProcessCliEvents(event: UsageEventRaw, cliState: AsuCliState, analysis: SessionUsageAnalysis, jetBrainsMode: JetBrainsMode | null): void {
	if (event.type === 'session.start' && event.data) { _asuHandleSessionStartEvent(event.data as Record<string, unknown>, cliState); }
	if (event.type === 'session.model_change' && typeof event.data?.newModel === 'string') { cliState.defaultModel = resolveCopilotRouterModel(event.data.newModel, cliState.fusionAuto); }
	_asuAccumulateAssistantText(event, cliState);
	_asuExtendTurnWindow(event, cliState);
	advanceCliAgentState(cliState.agent, analysis, event);
	if (event.type === 'user.message') {
		cliState.requestCount++;
		const effort = typeof event.data?.reasoningEffort === 'string' ? event.data.reasoningEffort : cliState.defaultEffort;
		if (effort) { addKeyedCount(cliState.effortByRequest, effort, 1); }
		cliState.efficiencyTurns.push(_asuCreateEfficiencyTurn(event, cliState));
		analyzeCliAttachments(event.data?.attachments, analysis.contextReferences);
		_asuHandleUserMessageMode(jetBrainsMode, analysis);
		recordAutonomy(analysis, event.data?.agentMode);
		const skillName = extractInvokedSkillNameFromPlainText(event.data?.content);
		if (skillName) { addSkillCall(analysis, skillName); }
	}
}

/** The turn ends at its last assistant/tool event; later events (shutdown, model changes) are not response work. */
function _asuExtendTurnWindow(event: { type?: unknown; timestamp?: unknown; data?: { outputTokens?: unknown } }, cliState: AsuCliState): void {
	const turn = cliState.efficiencyTurns[cliState.efficiencyTurns.length - 1];
	if (!turn?.timestamp || typeof event.timestamp !== 'string') { return; }
	if (typeof event.type !== 'string' || !(event.type.startsWith('assistant.') || event.type.startsWith('tool.'))) { return; }
	turn.endTimestamp = event.timestamp;
	if (event.type === 'assistant.message' && typeof event.data?.outputTokens === 'number' && event.data.outputTokens > 0) {
		turn.actualUsage = { completionTokens: (turn.actualUsage?.completionTokens ?? 0) + event.data.outputTokens };
	}
}

/** Accumulate assistant.message response text onto the current turn (correction detection only). */
function _asuAccumulateAssistantText(event: UsageEventRaw, cliState: AsuCliState): void {
	if (event.type !== 'assistant.message') { return; }
	const content = event.data?.content;
	const turn = cliState.efficiencyTurns[cliState.efficiencyTurns.length - 1];
	if (typeof content === 'string' && content && turn) {
		turn.assistantResponse = (turn.assistantResponse ?? '') + content;
	}
}

function _asuExtractCliUserMessageText(event: UsageEventRaw): string {
	if (typeof event?.data?.content === 'string' && event.data.content.trim()) { return event.data.content; }
	if (typeof event?.data?.message === 'string' && event.data.message.trim()) { return event.data.message; }
	if (typeof event?.content === 'string' && event.content.trim()) { return event.content; }
	return '';
}

function _asuExtractShellCommandFromArgs(args: unknown): string | undefined {
	if (!args || typeof args !== 'object') { return undefined; }
	const argObj = args as Record<string, unknown>;
	const keys = ['command', 'cmd', 'script'];
	for (const key of keys) {
		const val = argObj[key];
		if (typeof val === 'string' && val.trim()) { return val; }
	}
	return undefined;
}

function _asuCollectTaskTurnFromEvent(event: UsageEventRaw, currentTurn: TaskTurnSignal | null, taskTurns: TaskTurnSignal[]): TaskTurnSignal | null {
	let nextTurn = currentTurn;
	if (event.type === 'user.message') {
		if (nextTurn) { taskTurns.push(nextTurn); }
		nextTurn = { messageText: _asuExtractCliUserMessageText(event), toolNames: [], shellCommands: [] };
	}
	if (event.type !== 'tool.call' && event.type !== 'tool.execution_start' && event.type !== 'tool.result') { return nextTurn; }
	const toolName = event.data?.toolName || event.toolName || 'unknown';
	if (!nextTurn) { nextTurn = { toolNames: [], shellCommands: [] }; }
	nextTurn.toolNames = nextTurn.toolNames ?? [];
	nextTurn.toolNames.push(toolName);
	const shellCmd = _asuExtractShellCommandFromArgs(event.data?.arguments);
	if (!shellCmd) { return nextTurn; }
	nextTurn.shellCommands = nextTurn.shellCommands ?? [];
	nextTurn.shellCommands.push(shellCmd);
	return nextTurn;
}

/** Handle tool.call / tool.result / tool.execution_start events. */

function _asuHandleToolCallEvent(event: UsageEventRaw, analysis: SessionUsageAnalysis, toolNameMap: { [key: string]: string }): void {
	if (event.type !== 'tool.call' && event.type !== 'tool.result' && event.type !== 'tool.execution_start') { return; }
	// Events tagged with an MCP server are counted by _asuHandleMcpToolEvent only — never
	// here as well, otherwise one MCP call would land in both toolCalls and mcpTools.
	if (_asuEventMcpServerName(event, toolNameMap)) { return; }
	const toolName = event.data?.toolName || event.toolName || 'unknown';
	recordToolOrMcpInvocation(toolName, analysis, toolNameMap);
	// Copilot CLI wraps autonomous skill invocations behind a generic "skill" tool call
	// (lowercase, unlike Claude Code's "Skill") — only tool.execution_start is confirmed to
	// carry `arguments.skill`; gate on that exact event type to avoid any risk of the other
	// two event types (tool.call/tool.result, an older/parallel schema) double-counting.
	if (event.type === 'tool.execution_start' && toolName === 'skill') {
		const skillName = event.data?.arguments?.skill;
		if (typeof skillName === 'string' && skillName.trim()) { addSkillCall(analysis, skillName.trim()); }
	}
}

/**
 * MCP server name (friendly when known) an event is tagged with, or undefined for a non-MCP event.
 * Copilot CLI's `tool.execution_start` events for MCP tools carry `data.mcpServerName`
 * (plus `data.mcpToolName`) rather than `data.mcpServer`, and their `toolName` is
 * `<server>-<tool>` (e.g. `github-mcp-server-get_file_contents`), which `isMcpTool()`
 * does not recognise — so the server tag is the only reliable MCP signal there.
 */
function _asuEventMcpServerName(event: UsageEventRaw, toolNameMap: { [key: string]: string }): string | undefined {
	// First non-empty tag wins: a blank `mcpServer` must not mask a valid `mcpServerName`.
	for (const candidate of [event?.data?.mcpServer, event?.data?.mcpServerName]) {
		if (typeof candidate === 'string' && candidate.trim()) {
			const serverId = candidate.trim();
			return lookupMcpServerName(serverId, toolNameMap) ?? serverId;
		}
	}
	return undefined;
}

/** Handle mcp.tool.call events and events with data.mcpServer / data.mcpServerName set. */
 
function _asuHandleMcpToolEvent(event: UsageEventRaw, analysis: SessionUsageAnalysis, toolNameMap: { [key: string]: string }): void {
	const taggedServer = _asuEventMcpServerName(event, toolNameMap);
	if (event.type !== 'mcp.tool.call' && !taggedServer) { return; }
	analysis.mcpTools.total++;
	const serverName = taggedServer || 'unknown';
	const mcpToolName = event.data?.toolName || event.toolName || 'unknown';
	addKeyedCount(analysis.mcpTools.byServer, serverName, 1);
	const normalizedMcpTool = normalizeMcpToolName(mcpToolName);
	addKeyedCount(analysis.mcpTools.byTool, normalizedMcpTool, 1);
}

/** Handle tool.call / tool.result / mcp.tool.call events. */
 
function _asuHandleToolAndMcpEvents(event: UsageEventRaw, analysis: SessionUsageAnalysis, toolNameMap: { [key: string]: string }): void {
	_asuHandleToolCallEvent(event, analysis, toolNameMap);
	_asuHandleMcpToolEvent(event, analysis, toolNameMap);
}

/** Count non-empty lines in text, ignoring a trailing newline. */
function _asuCountTextLines(text: string): number {
	if (!text) { return 0; }
	const lines = text.split('\n');
	if (lines[lines.length - 1] === '') { lines.pop(); }
	return lines.length;
}

/** Ensure editScope is initialized on the analysis object. */
function _asuEnsureEditScope(analysis: SessionUsageAnalysis): void {
	if (!analysis.editScope) {
		analysis.editScope = { singleFileEdits: 0, multiFileEdits: 0, totalEditedFiles: 0, avgFilesPerSession: 0, linesAdded: 0, linesRemoved: 0 };
	}
}

/** Handle tool.execution_start — stores pending tool call info for all tools (LOC + output token tracking). */
function _asuHandleToolStart(event: UsageEventRaw, cliState: AsuCliState, toolNameMap: { [key: string]: string }): void {
	const { toolCallId, toolName, arguments: args } = event.data ?? {};
	if (toolCallId && toolName) {
		const effCall = _asuAppendEfficiencyToolCall(cliState, toolName, args);
		// An untagged start whose name isMcpTool() recognises (JetBrains, older Copilot CLI) was
		// counted under mcpTools by recordToolOrMcpInvocation; derive the same server here so its
		// completion is recorded against that server rather than under toolCalls.
		const mcpServerName = _asuEventMcpServerName(event, toolNameMap)
			?? (isMcpTool(toolName) ? extractMcpServerName(toolName, toolNameMap) : undefined);
		cliState.pendingToolCalls.set(toolCallId, { toolName, args: args ?? {}, mcpServerName, effCall, startedAt: _asuEventEpochMs(event) });
	}
}

/** Parse an event's ISO timestamp to epoch ms, or undefined when absent/invalid. */
function _asuEventEpochMs(event: UsageEventRaw): number | undefined {
	const ts = typeof event?.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
	return Number.isNaN(ts) ? undefined : ts;
}

/** Observed start→complete duration for a pending call, or undefined when either timestamp is missing. */
function _asuToolDurationMs(pending: AsuPendingToolCall, completeEvent: UsageEventRaw): number | undefined {
	const completedAt = _asuEventEpochMs(completeEvent);
	if (pending.startedAt === undefined || completedAt === undefined) { return undefined; }
	const delta = completedAt - pending.startedAt;
	return delta >= 0 ? delta : undefined;
}

/** Extract LOC counts from a completed CLI tool call and update editScope. */
function _asuApplyToolLoc(pending: { toolName: string; args: Record<string, string> }, cliState: AsuCliState, analysis: SessionUsageAnalysis): void {
	const linesAdded = pending.toolName === 'edit'
		? _asuCountTextLines(pending.args.new_str ?? '')
		: _asuCountTextLines(pending.args.file_text ?? '');
	const linesRemoved = pending.toolName === 'edit' ? _asuCountTextLines(pending.args.old_str ?? '') : 0;
	_asuAddFileLoc(pending.args.path ?? '', linesAdded, linesRemoved, cliState, analysis);
}

/** LOC tracking for a SUCCESSFUL edit/create/apply_patch completion; other tools are ignored. */
function _asuApplyCompletedEditLoc(pending: AsuPendingToolCall, cliState: AsuCliState, analysis: SessionUsageAnalysis): void {
	if (pending.toolName === 'edit' || pending.toolName === 'create') { _asuApplyToolLoc(pending, cliState, analysis); }
	else if (APPLY_PATCH_TOOLS.has(pending.toolName.toLowerCase())) { _asuApplyPatchLoc(pending.args, cliState, analysis); }
}

/** Apply per-file LOC counts of a completed `apply_patch` call (patch text is read, never kept). */
function _asuApplyPatchLoc(args: unknown, cliState: AsuCliState, analysis: SessionUsageAnalysis): void {
	for (const file of countApplyPatchLines(applyPatchText(args))) {
		// Like trackEnhancedMetrics, a section without a path is skipped.
		if (file.filePath) { _asuAddFileLoc(file.filePath, file.linesAdded, file.linesRemoved, cliState, analysis); }
	}
}

/** Add one file's LOC counts to editScope (totals and per-extension language usage). */
function _asuAddFileLoc(filePath: string, linesAdded: number, linesRemoved: number, cliState: AsuCliState, analysis: SessionUsageAnalysis): void {
	_asuEnsureEditScope(analysis);
	analysis.editScope!.linesAdded = (analysis.editScope!.linesAdded ?? 0) + linesAdded;
	analysis.editScope!.linesRemoved = (analysis.editScope!.linesRemoved ?? 0) + linesRemoved;
	cliState.editedFilePaths.add(filePath);
	const ext = normalizeExtension(filePath);
	if (!analysis.editScope!.languageUsage) { analysis.editScope!.languageUsage = {}; }
	// A file named e.g. `__proto__` yields that "extension" — skip it (see protoGuard.ts).
	const entry = ownEntry(analysis.editScope!.languageUsage, ext, () => ({ linesAdded: 0, linesRemoved: 0 }));
	if (!entry) { return; }
	entry.linesAdded += linesAdded;
	entry.linesRemoved += linesRemoved;
}

/**
 * Extract plain text from a tool result content value (string or content-block array).
 * Shared by the Copilot CLI path and the Claude-family adapters, whose `tool_result`
 * blocks use the same `string | {type:'text', text}[]` shape.
 */
export function extractToolResultText(content: unknown): string {
	if (typeof content === 'string') { return content; }
	if (Array.isArray(content)) {
		// Claude / Copilot CLI blocks carry `text`; JetBrains result blocks carry `value`.
		return (content as (ToolResultBlockRaw | null | undefined)[])
			.filter(b => b?.type === 'text' && (typeof b.text === 'string' || typeof b.value === 'string'))
			.map(b => (typeof b?.text === 'string' ? b.text : b?.value) as string)
			.join('');
	}
	return '';
}

/**
 * Text of a `tool.execution_complete` result across the shapes the CLI family writes:
 * Copilot CLI's full output lives in `result.detailedContent` (preferred, as the token
 * estimator does) with `result.content` as the trimmed fallback; JetBrains puts typed
 * blocks in `result.result[]` with a `value` field. Empty string when none apply.
 */
export function extractToolExecutionResultText(result: unknown): string {
	if (!result || typeof result !== 'object') { return ''; }
	const r = result as Record<string, unknown>;
	if (typeof r.detailedContent === 'string' && r.detailedContent) { return r.detailedContent; }
	const fromContent = extractToolResultText(r.content);
	if (fromContent) { return fromContent; }
	return extractToolResultText(r.result);
}

/** Handle tool.execution_complete — applies LOC tracking for edit/create/apply_patch and counts output tokens for all non-MCP tools. */
function _asuHandleToolComplete(event: UsageEventRaw, cliState: AsuCliState, analysis: SessionUsageAnalysis): void {
	const { toolCallId, success, result } = event.data ?? {};
	const pending = toolCallId ? cliState.pendingToolCalls.get(toolCallId) : undefined;
	if (toolCallId) { cliState.pendingToolCalls.delete(toolCallId); }
	if (!pending) { return; }
	_asuMarkEffCallError(pending, success);
	// Only an explicit boolean is an outcome; a missing flag (older schemas) keeps the call out of the
	// reliability denominator while its latency is still recorded.
	recordToolOutcome(analysis, pending.toolName, pending.mcpServerName, typeof success === 'boolean' ? success : undefined, _asuToolDurationMs(pending, event));
	if (success) { _asuApplyCompletedEditLoc(pending, cliState, analysis); }
	// Size result text only for calls with an explicit verdict: outputTokensByTool is divided by
	// completedByTool (cost-vs-speed map), so a verdict-less result must not join the numerator either.
	if (typeof success !== 'boolean' || pending.mcpServerName || isMcpTool(pending.toolName)) { return; }
	const resultText = extractToolExecutionResultText(result);
	if (!resultText) { return; }
	const tokens = estimateTokensFromText(resultText);
	if (!analysis.toolCalls.outputTokensByTool) { analysis.toolCalls.outputTokensByTool = {}; }
	addKeyedCount(analysis.toolCalls.outputTokensByTool, pending.toolName, tokens);
}

/** Mark the efficiency tool call of a completed call as failed (correction detection). */
function _asuMarkEffCallError(pending: AsuPendingToolCall, success: unknown): void {
	if (success === false && pending.effCall) { pending.effCall.isError = true; }
}

/** Handle tool.execution_start / tool.execution_complete for CLI LOC tracking. */
function _asuHandleCliLocEvent(event: UsageEventRaw, cliState: AsuCliState, analysis: SessionUsageAnalysis, toolNameMap: { [key: string]: string }): void {
	if (event.type === 'tool.execution_start') { _asuHandleToolStart(event, cliState, toolNameMap); }
	else if (event.type === 'tool.execution_complete') { _asuHandleToolComplete(event, cliState, analysis); }
}
/** Finalize editScope file counts from accumulated CLI tool LOC state. */
function _asuApplyCliLocToEditScope(cliState: AsuCliState, analysis: SessionUsageAnalysis): void {
	if (cliState.editedFilePaths.size === 0) { return; }
	_asuEnsureEditScope(analysis);
	const fileCount = cliState.editedFilePaths.size;
	analysis.editScope!.totalEditedFiles = fileCount;
	analysis.editScope!.singleFileEdits = fileCount === 1 ? 1 : 0;
	analysis.editScope!.multiFileEdits = fileCount > 1 ? 1 : 0;
	analysis.editScope!.avgFilesPerSession = fileCount;
}

/** Dispatch a single JSONL event to the appropriate event handlers. */
 
function _asuProcessJsonlEvent(event: UsageEventRaw, analysis: SessionUsageAnalysis, modeState: AsuModeState, cliState: AsuCliState, jetBrainsMode: JetBrainsMode | null, toolNameMap: { [key: string]: string }): void {
	_asuHandleKind0Event(event, analysis, modeState);
	_asuHandleKind1Event(event, analysis, modeState);
	_asuHandleKind2Event(event, analysis, modeState, toolNameMap);
	_asuProcessCliEvents(event, cliState, analysis, jetBrainsMode);
	_asuHandleToolAndMcpEvents(event, analysis, toolNameMap);
	_asuHandleCliLocEvent(event, cliState, analysis, toolNameMap);
}

/** Store CLI thinking effort data from the accumulated CLI state. */
function _asuApplyCliThinkingEffort(cliState: AsuCliState, analysis: SessionUsageAnalysis): void {
	if (cliState.defaultEffort === null && Object.keys(cliState.effortByRequest).length === 0) { return; }
	const byEffort = Object.keys(cliState.effortByRequest).length > 0
		? cliState.effortByRequest
		: (cliState.defaultEffort !== null ? { [cliState.defaultEffort]: cliState.requestCount } : {});
	analysis.thinkingEffort = { byEffort, switchCount: 0, defaultEffort: cliState.defaultEffort };
}

/** Process a non-delta JSONL session file (Copilot CLI or VS Code incremental). */
async function _asuProcessNonDeltaJsonl(
	deps: UsageAnalysisDeps,
	sessionFile: string,
	lines: string[],
	fileContent: string,
	analysis: SessionUsageAnalysis
): Promise<void> {
	const taskTurns: TaskTurnSignal[] = [];
	const modeState: AsuModeState = { sessionMode: 'ask' };
	const cliState: AsuCliState = {
		defaultModel: 'unknown', defaultEffort: null, requestCount: 0, effortByRequest: {},
		pendingToolCalls: new Map(), editedFilePaths: new Set(), efficiencyTurns: [], agent: createCliAgentState(),
		fusionAuto: isCopilotFusionAutoSession(lines),
	};
	const isJetBrains = isJetBrainsSessionPath(sessionFile);
	const jetBrainsMode: JetBrainsMode | null = isJetBrains ? detectJetBrainsModeFromContent(fileContent) : null;
	let currentTurn: TaskTurnSignal | null = null;

	for (const line of lines) {
		if (!line.trim()) { continue; }
		try {
			const event = JSON.parse(line);
			currentTurn = _asuCollectTaskTurnFromEvent(event, currentTurn, taskTurns);
			_asuProcessJsonlEvent(event, analysis, modeState, cliState, jetBrainsMode, deps.toolNameMap);
		} catch { /* skip malformed lines */ }
	}
	if (currentTurn) { taskTurns.push(currentTurn); }

	_asuApplyCliLocToEditScope(cliState, analysis);
	_asuApplyCliThinkingEffort(cliState, analysis);
	_asuFinalizeTaskClassification(analysis, taskTurns);
	if (cliState.efficiencyTurns.length > 0) {
		analysis.modelEfficiency = computeEfficiencyFromTurns(cliState.efficiencyTurns);
		_setFirstUserPrompt(analysis, cliState.efficiencyTurns.find(t => t.userMessage)?.userMessage);
		_setCorrectionDetection(analysis, cliState.efficiencyTurns);
	}
	await calculateModelSwitching(deps, sessionFile, analysis, fileContent);
	// Track LOC/edit metrics for CLI sessions (delta path already handles this above)
	await trackEnhancedMetrics(deps, sessionFile, analysis, fileContent);
	_applyTurnActiveDuration(analysis, cliState.efficiencyTurns);
	deriveConversationPatterns(analysis);
}

async function _asuProcessJsonlUsage(
	deps: UsageAnalysisDeps,
	sessionFile: string,
	fileContent: string,
	analysis: SessionUsageAnalysis
): Promise<void> {
	const lines = fileContent.trim().split('\n').filter((l: string) => l.trim());
	if (_asuIsDeltaBased(lines)) {
		_asuReconstructAndProcessDeltaState(deps, lines, analysis);
		await trackEnhancedMetrics(deps, sessionFile, analysis, fileContent);
		if (!analysis.taskClassification) { analysis.taskClassification = createEmptyTaskClassificationResult(); }
		return;
	}
	await _asuProcessNonDeltaJsonl(deps, sessionFile, lines, fileContent, analysis);
}

/** Records the session's numeric Copilot Fusion routing rollup (Copilot CLI sessions that routed through it). */
function _asuAttachHydraFusion(fileContent: string, analysis: SessionUsageAnalysis): void {
	const hydraFusion = analyzeHydraFusionSession(fileContent);
	if (hydraFusion) { analysis.hydraFusion = toHydraFusionRollup(hydraFusion); }
}

async function _asuProcessJsonUsage(
	deps: UsageAnalysisDeps,
	sessionFile: string,
	fileContent: string,
	preloadedParsedJson: unknown,
	analysis: SessionUsageAnalysis
): Promise<void> {
	const parsed: unknown = preloadedParsedJson !== undefined ? preloadedParsedJson : JSON.parse(fileContent);
	if (!isParsedSessionJson(parsed)) {
		deps.warn(`Unexpected session format in ${sessionFile}`);
		return;
	}
	processJsonSessionRequests(deps, parsed, analysis);
	await calculateModelSwitching(deps, sessionFile, analysis, fileContent, preloadedParsedJson);
	await trackEnhancedMetrics(deps, sessionFile, analysis, fileContent, preloadedParsedJson);
}

/**
 * Compute model efficiency counters (issue #1649) for an ecosystem adapter's
 * session from its buildTurns output, unless the adapter's analyzeUsage
 * already provided them. Efficiency is optional — never fail analysis over it.
 */
async function _addTurnEfficiencyFromAdapter(eco: IEcosystemAdapter, sessionFile: string, analysis: SessionUsageAnalysis): Promise<void> {
	if (analysis.modelEfficiency && analysis.correctionMoments && analysis.correctionCounts && analysis.firstUserPrompt) { return; }
	if (!eco.buildTurns) { return; }
	try {
		const { turns } = await eco.buildTurns(sessionFile);
		_applyTurnActiveDuration(analysis, turns);
		if (!analysis.modelEfficiency) {
			const eff = computeEfficiencyFromTurns(turns);
			if (Object.keys(eff).length > 0) { analysis.modelEfficiency = eff; }
		}
		if (!analysis.correctionMoments) {
			_setCorrectionDetection(analysis, turns);
		}
		_setFirstUserPrompt(analysis, turns.find(t => t.userMessage)?.userMessage);
	} catch { /* efficiency and correction moments are optional */ }
}

/**
 * Copilot CLI sessions started via the Copilot desktop app record
 * `client_name: github/autopilot` in the workspace.yaml sitting next to their
 * events.jsonl. Break those interactions out of `modeUsage.cli` into
 * `modeUsage.cliApp` so views can distinguish app-hosted sessions from plain
 * terminal CLI usage. Runs after conversation patterns are derived so the
 * per-session turn totals are unaffected by the split.
 *
 * Scoped to Copilot CLI session-state paths only: other JSONL ecosystems
 * (Claude Code, OpenCode, …) never carry a workspace.yaml, and probing for one
 * would log noisy open errors via readTextFileWithSizeGuard.
 */
async function _asuApplyCopilotAppSplit(sessionFile: string, analysis: SessionUsageAnalysis): Promise<void> {
	if (analysis.modeUsage.cli === 0 || !isCopilotCliSessionPath(sessionFile)) { return; }
	const yamlPath = path.join(path.dirname(sessionFile), 'workspace.yaml');
	if (!await pathExists(yamlPath)) { return; }
	const content = await readTextFileWithSizeGuard(yamlPath, 'usageAnalysis');
	if (content === undefined) { return; }
	const clientMatch = content.match(/^client_name:\s*(.+)$/m);
	if (clientMatch && isCopilotAppClientName(clientMatch[1].trim())) {
		analysis.modeUsage.cliApp = analysis.modeUsage.cli;
		analysis.modeUsage.cli = 0;
	}
}

/**
 * Analyze a session file for usage patterns (tool calls, modes, context references, MCP tools)
 */
export async function analyzeSessionUsage(deps: UsageAnalysisDeps, sessionFile: string, preloadedContent?: string, preloadedParsedJson?: unknown): Promise<SessionUsageAnalysis> {
	const analysis: SessionUsageAnalysis = createEmptySessionUsageAnalysis();

	try {
		const eco = deps.ecosystems.find(e => e.handles(sessionFile));
		if (eco && isAnalyzable(eco)) {
			const result = await eco.analyzeUsage(sessionFile, { modelPricing: deps.modelPricing, toolNameMap: deps.toolNameMap });
			if (!result.taskClassification) { result.taskClassification = createEmptyTaskClassificationResult(); }
			await _addTurnEfficiencyFromAdapter(eco, sessionFile, result);
			return result;
		}
		if (sessionFile.startsWith('windsurf://') || sessionFile.startsWith('devin://')) {
			analysis.taskClassification = createEmptyTaskClassificationResult();
			return analysis;
		}

		const fileContent = preloadedContent ?? await fs.promises.readFile(sessionFile, 'utf8');
		const isJsonl = sessionFile.endsWith('.jsonl') || isJsonlContent(fileContent);

		if (isJsonl) {
			await _asuProcessJsonlUsage(deps, sessionFile, fileContent, analysis);
			_asuAttachHydraFusion(fileContent, analysis);
		} else {
			await _asuProcessJsonUsage(deps, sessionFile, fileContent, preloadedParsedJson, analysis);
		}
	} catch (error) {
		deps.warn(`Error analyzing session usage from ${sessionFile}: ${error}`);
		deps.onAnalysisError?.(error);
	}
	if (!analysis.taskClassification) { analysis.taskClassification = createEmptyTaskClassificationResult(); }

	await _asuApplyCopilotAppSplit(sessionFile, analysis);
	return analysis;
}
