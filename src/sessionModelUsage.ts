/**
 * Extracted from usageAnalysis.ts (behaviour-preserving split).
 */
import { isCopilotFusionAutoSession, resolveCopilotRouterModel } from './hydrafusion';
import * as fs from 'fs';
import type { ModelUsage, TokenEstimator } from './types';
import { applyDelta, isJsonlContent, isUuidPointerFile, getModelFromRequest, isCopilotAutoRequest, estimateTokensFromText, extractPerRequestUsageFromRawLines, extractSubAgentData, extractResponseItemText } from './tokenEstimation';
import { extractCopilotCliSessionId, getCopilotCliExactUsage } from './copilotCliOtel';
import { addKeyedCount, isUnsafeObjectKey } from './utils/protoGuard';
import { applyCliShutdownMetrics, createCliShutdownAccumulator, type CliShutdownAccumulator, type CliShutdownModelMetricsEntry } from './cliShutdownMetrics';
import { applyCliUsageRecord, createCliUsageRecordAccumulator, inFileUsageWins, pickCliInFileUsage, readCliInFileUsage, type CliUsageRecordAccumulator } from './cliUsageRecords';
import { DeltaSessionState, ParsedSessionJson, ResponseItemRaw, SessionRequestRaw, UsageAnalysisDeps, isParsedSessionJson } from './usageAnalysisTypes';

/**
 * Try to extract exact token usage from a session request result,
 * checking all known storage formats (OLD, NEW, INSIDERS).
 * Returns true if tokens were extracted; false if text-based estimation is needed.
 */
export function tryExtractExactTokenUsage(
	request: SessionRequestRaw,
	model: string,
	modelUsage: ModelUsage
): boolean {
	if (request.result?.usage) {
		// OLD FORMAT (pre-Feb 2026)
		const u = request.result.usage;
		modelUsage[model].inputTokens += typeof u.promptTokens === 'number' ? u.promptTokens : 0;
		modelUsage[model].outputTokens += typeof u.completionTokens === 'number' ? u.completionTokens : 0;
		return true;
	}
	if (typeof request.result?.promptTokens === 'number' && typeof request.result?.outputTokens === 'number') {
		// NEW FORMAT (Feb 2026+)
		modelUsage[model].inputTokens += request.result.promptTokens;
		modelUsage[model].outputTokens += request.result.outputTokens;
		return true;
	}
	if (request.result?.metadata && typeof request.result.metadata.promptTokens === 'number' && typeof request.result.metadata.outputTokens === 'number') {
		// INSIDERS FORMAT (Feb 2026+): Tokens nested under result.metadata
		modelUsage[model].inputTokens += request.result.metadata.promptTokens;
		modelUsage[model].outputTokens += request.result.metadata.outputTokens;
		return true;
	}
	return false;
}

/**
 * Accumulate sub-agent token usage from a response item array into modelUsage.
 * Sub-agent invocations are additive (not included in parent token counts).
 */
export function accumulateSubAgentTokenUsage(
	responseItems: ResponseItemRaw[],
	baseModel: string,
	modelUsage: ModelUsage,
	tokenEstimators: Record<string, TokenEstimator>
): void {
	for (const responseItem of responseItems) {
		const subAgent = extractSubAgentData(responseItem);
		if (subAgent) {
			const saModel = subAgent.modelName || baseModel;
			// Untrusted `modelName` string from parsed session JSON — see protoGuard.ts.
			if (isUnsafeObjectKey(saModel)) { continue; }
			if (!Object.hasOwn(modelUsage, saModel) || !modelUsage[saModel]) { modelUsage[saModel] = { inputTokens: 0, outputTokens: 0, sessions: 0 }; }
			if (subAgent.prompt) { modelUsage[saModel].inputTokens += estimateTokensFromText(subAgent.prompt, saModel, tokenEstimators); }
			if (subAgent.result) { modelUsage[saModel].outputTokens += estimateTokensFromText(subAgent.result, saModel, tokenEstimators); }
		}
	}
}

export type GmusDeps = Pick<UsageAnalysisDeps, 'warn' | 'tokenEstimators' | 'modelPricing'>;

export type GmusJsonlState = {
	defaultModel: string;
	isDeltaBased: boolean;
	sessionState: DeltaSessionState;
	/** Folded session.shutdown modelMetrics; null until the first shutdown with modelMetrics. */
	cliShutdown: CliShutdownAccumulator | null;
	/** Summed session.usage_record events (exact per-call usage); null until the first one. */
	cliUsageRecords: CliUsageRecordAccumulator | null;
	cliRealOutputByModel: { [model: string]: number } | null;
	totalCliToolCalls: number;
	/** The session selected `auto` and Copilot Fusion routed it (see isCopilotFusionAutoSession). */
	fusionAuto: boolean;
};

/** Handle an assistant.message event, recording real or estimated output tokens. */
 
export function _gmusHandleAssistantMessage(event: any, model: string, state: GmusJsonlState, modelUsage: ModelUsage, deps: GmusDeps): void {
	const realOutput = typeof event.data?.outputTokens === 'number' ? event.data.outputTokens : 0;
	if (realOutput > 0) {
		if (!state.cliRealOutputByModel) { state.cliRealOutputByModel = {}; }
		addKeyedCount(state.cliRealOutputByModel, model, realOutput);
	} else if (event.data?.content) {
		modelUsage[model].outputTokens += estimateTokensFromText(event.data.content, model, deps.tokenEstimators);
	}
}

/**
 * Handle a session.shutdown event, folding its CLI model metrics into state.
 * Shutdown metrics are cumulative across resume, so the latest snapshot replaces
 * earlier ones rather than being summed (see cliShutdownMetrics.ts).
 */
 
export function _gmusHandleShutdownEvent(event: any, state: GmusJsonlState): void {
	if (!event.data?.modelMetrics) { return; }
	if (!state.cliShutdown) { state.cliShutdown = createCliShutdownAccumulator(); }
	applyCliShutdownMetrics(state.cliShutdown, event.data.modelMetrics as Record<string, CliShutdownModelMetricsEntry>);
}

/** Handle the two event types that carry exact usage (shutdown totals, per-call usage records). True when the event was one of them. */
export function _gmusHandleExactUsageEvent(event: Record<string, unknown>, state: GmusJsonlState): boolean {
	if (event.type === 'session.shutdown') {
		_gmusHandleShutdownEvent(event, state);
		return true;
	}
	if (event.type === 'session.usage_record') {
		if (!state.cliUsageRecords) { state.cliUsageRecords = createCliUsageRecordAccumulator(); }
		applyCliUsageRecord(state.cliUsageRecords, event);
		return true;
	}
	return false;
}

/** Dispatch a CLI-format JSONL event to the appropriate token accumulation handler. */
 
export function _gmusProcessCliEventLine(event: any, model: string, state: GmusJsonlState, modelUsage: ModelUsage, deps: GmusDeps): void {
	if (_gmusHandleExactUsageEvent(event, state)) { return; }
	if (event.type === 'user.message' && event.data?.content) {
		modelUsage[model].inputTokens += estimateTokensFromText(event.data.content, model, deps.tokenEstimators);
	} else if (event.type === 'assistant.message') {
		_gmusHandleAssistantMessage(event, model, state, modelUsage, deps);
	} else if (event.type === 'tool.execution_start') {
		state.totalCliToolCalls++;
	} else if (event.type === 'tool.execution_complete') {
		const toolContent = event.data?.result?.content || event.data?.result?.detailedContent;
		if (toolContent) { modelUsage[model].inputTokens += estimateTokensFromText(String(toolContent), model, deps.tokenEstimators); }
	}
}

/** Extract the model identifier from a kind-0 (session header) delta event, or null if absent. */
 
export function _gmusExtractKind0Model(event: any): string | null {
	if (event.kind !== 0) { return null; }
	return event.v?.selectedModel?.identifier || event.v?.selectedModel?.metadata?.id || event.v?.inputState?.selectedModel?.metadata?.id || null;
}

/** Extract the model identifier from a kind-2 selectedModel update event, or null if absent. */
 
export function _gmusExtractKind2Model(event: any): string | null {
	if (event.kind !== 2 || event.k?.[0] !== 'selectedModel') { return null; }
	return event.v?.identifier || event.v?.metadata?.id || null;
}

/** Update the default model tracked in state based on model-selection events. */
 
export function _gmusUpdateDefaultModelFromEvent(event: any, state: GmusJsonlState): void {
	if (event.type === 'session.start' && typeof event.data?.selectedModel === 'string') {
		state.defaultModel = resolveCopilotRouterModel(event.data.selectedModel, state.fusionAuto);
		return;
	}
	if (event.type === 'session.model_change' && typeof event.data?.newModel === 'string') {
		state.defaultModel = resolveCopilotRouterModel(event.data.newModel, state.fusionAuto);
		return;
	}
	const kind0Model = _gmusExtractKind0Model(event);
	if (kind0Model) { state.defaultModel = kind0Model.replace(/^copilot\//, ''); }
	const kind2Model = _gmusExtractKind2Model(event);
	if (kind2Model) { state.defaultModel = kind2Model.replace(/^copilot\//, ''); }
}

/** Process a single parsed JSONL event, updating state and model usage. */
 
export function _gmusProcessJsonlLine(event: any, state: GmusJsonlState, modelUsage: ModelUsage, deps: GmusDeps): void {
	if (typeof event.kind === 'number') {
		state.isDeltaBased = true;
		state.sessionState = applyDelta(state.sessionState, event) as DeltaSessionState;
	}
	_gmusUpdateDefaultModelFromEvent(event, state);
	const model = event.data?.model || event.model || state.defaultModel;
	// Untrusted `model` string from parsed session JSONL — see protoGuard.ts.
	if (isUnsafeObjectKey(model)) { return; }
	if (!Object.hasOwn(modelUsage, model) || !modelUsage[model]) { modelUsage[model] = { inputTokens: 0, outputTokens: 0, sessions: 0 }; }
	if (!state.isDeltaBased) { _gmusProcessCliEventLine(event, model, state, modelUsage, deps); }
}

/** Parse all JSONL lines into accumulated state and model usage. Returns the session state. */
export function _gmusParseJsonlLines(lines: string[], modelUsage: ModelUsage, deps: GmusDeps): GmusJsonlState {
	const state: GmusJsonlState = {
		defaultModel: 'unknown', isDeltaBased: false, sessionState: {},
		cliShutdown: null, cliUsageRecords: null, cliRealOutputByModel: null, totalCliToolCalls: 0,
		fusionAuto: isCopilotFusionAutoSession(lines),
	};
	for (const line of lines) {
		if (!line.trim()) { continue; }
		try {
			 
			const event: any = JSON.parse(line);
			_gmusProcessJsonlLine(event, state, modelUsage, deps);
		} catch { /* skip malformed lines */ }
	}
	return state;
}

/** Estimate token counts for a delta request by parsing message text and response content. */
export function _gmusEstimateDeltaRequestTokens(request: SessionRequestRaw, requestModel: string, modelUsage: ModelUsage, deps: GmusDeps): void {
	if (request.message?.text) {
		modelUsage[requestModel].inputTokens += estimateTokensFromText(request.message.text, requestModel, deps.tokenEstimators);
	}
	if (request.response && Array.isArray(request.response)) {
		for (const responseItem of request.response as ResponseItemRaw[]) {
			const { text } = extractResponseItemText(responseItem);
			if (text) { modelUsage[requestModel].outputTokens += estimateTokensFromText(text, requestModel, deps.tokenEstimators); }
		}
	}
}

/** Process a single delta-format request, extracting or estimating token usage. */
export function _gmusProcessDeltaRequest(request: SessionRequestRaw, defaultModel: string, modelUsage: ModelUsage, deps: GmusDeps): void {
	if (!request.requestId) { return; }
	const requestModel = getModelFromRequest(request, deps.modelPricing, defaultModel);
	// Untrusted `modelId` string from parsed session JSON — see protoGuard.ts.
	if (isUnsafeObjectKey(requestModel)) { return; }
	if (!Object.hasOwn(modelUsage, requestModel) || !modelUsage[requestModel]) { modelUsage[requestModel] = { inputTokens: 0, outputTokens: 0, sessions: 0 }; }
	const before = { ...modelUsage[requestModel] };
	if (!tryExtractExactTokenUsage(request, requestModel, modelUsage)) {
		_gmusEstimateDeltaRequestTokens(request, requestModel, modelUsage, deps);
	}
	recordAutoRequestUsage(request, modelUsage[requestModel], before);
	if (request.response && Array.isArray(request.response)) {
		accumulateSubAgentTokenUsage(request.response as ResponseItemRaw[], requestModel, modelUsage, deps.tokenEstimators);
	}
}

/** Iterate and process all delta-based requests from reconstructed session state. */
export function _gmusProcessDeltaRequests(state: GmusJsonlState, modelUsage: ModelUsage, deps: GmusDeps): void {
	if (!state.isDeltaBased || !state.sessionState.requests || !Array.isArray(state.sessionState.requests)) { return; }
	for (const requestRaw of state.sessionState.requests) {
		if (!requestRaw) { continue; }
		_gmusProcessDeltaRequest(requestRaw as SessionRequestRaw, state.defaultModel, modelUsage, deps);
	}
}

/** Apply regex-based fallback extraction to fill in any requests that reconstruction missed. */
export function _gmusDeltaFallbackExtraction(lines: string[], state: GmusJsonlState, modelUsage: ModelUsage, deps: GmusDeps): void {
	const rawModelUsage = extractPerRequestUsageFromRawLines(lines);
	for (const [reqIdx, extracted] of rawModelUsage) {
		const request = state.sessionState.requests?.[reqIdx] as SessionRequestRaw | undefined;
		if (!request) { continue; }
		if (request.result?.usage || (typeof request.result?.promptTokens === 'number') || (request.result?.metadata && typeof request.result.metadata.promptTokens === 'number')) { continue; }
		const requestModel = getModelFromRequest(request, deps.modelPricing, state.defaultModel);
		// Untrusted `modelId` string from parsed session JSON — see protoGuard.ts.
		if (isUnsafeObjectKey(requestModel)) { continue; }
		if (!Object.hasOwn(modelUsage, requestModel) || !modelUsage[requestModel]) { modelUsage[requestModel] = { inputTokens: 0, outputTokens: 0, sessions: 0 }; }
		const before = { ...modelUsage[requestModel] };
		modelUsage[requestModel].inputTokens += extracted.promptTokens;
		modelUsage[requestModel].outputTokens += extracted.outputTokens;
		recordAutoRequestUsage(request, modelUsage[requestModel], before);
	}
}

/** Build estimated model usage for sessions using per-turn real output without a shutdown event. */
export function _gmusBuildEstimatedCliUsage(state: GmusJsonlState, modelUsage: ModelUsage): ModelUsage {
	const numTurns = Math.max(1, Math.round(state.totalCliToolCalls / 2));
	const contextFactor = Math.max(1, (numTurns + 1) / 2);
	const estimatedUsage: ModelUsage = {};
	for (const [m, realOutput] of Object.entries(state.cliRealOutputByModel!)) {
		const accumulatedInput = modelUsage[m]?.inputTokens ?? 0;
		estimatedUsage[m] = { inputTokens: Math.round(accumulatedInput * contextFactor), outputTokens: realOutput, sessions: 0 };
	}
	return estimatedUsage;
}

/** Process all JSONL lines and return resolved model usage, or null to use accumulated modelUsage. */
export function _gmusProcessJsonlContent(lines: string[], modelUsage: ModelUsage, deps: GmusDeps): ModelUsage | null {
	const state = _gmusParseJsonlLines(lines, modelUsage, deps);
	// Exact usage from the file itself: usage records when they cover more than the shutdown totals.
	const exactInFile = state.isDeltaBased ? null : pickCliInFileUsage(state.cliShutdown, state.cliUsageRecords);
	if (exactInFile) { return exactInFile.modelUsage; }
	if (!state.isDeltaBased && state.cliRealOutputByModel) { return _gmusBuildEstimatedCliUsage(state, modelUsage); }
	_gmusProcessDeltaRequests(state, modelUsage, deps);
	_gmusDeltaFallbackExtraction(lines, state, modelUsage, deps);
	return null;
}

/** Estimate input/output tokens for a JSON-format request from message text and response content. */
export function _gmusProcessJsonRequestEstimate(request: SessionRequestRaw, model: string, modelUsage: ModelUsage, deps: GmusDeps): void {
	if (request.message?.parts) {
		for (const part of request.message.parts) {
			if (part.text) { modelUsage[model].inputTokens += estimateTokensFromText(part.text, model, deps.tokenEstimators); }
		}
	}
	if (request.response && Array.isArray(request.response)) {
		for (const responseItem of request.response as ResponseItemRaw[]) {
			const { text } = extractResponseItemText(responseItem);
			if (text) { modelUsage[model].outputTokens += estimateTokensFromText(text, model, deps.tokenEstimators); }
		}
	}
}

/** Record the parent's eligible token delta before adding any sub-agent usage. */
export function recordAutoRequestUsage(request: SessionRequestRaw, usage: ModelUsage[string], before: ModelUsage[string]): void {
	if (!isCopilotAutoRequest(request)) { return; }
	usage.autoRouting = {
		inputTokens: (usage.autoRouting?.inputTokens ?? 0) + usage.inputTokens - before.inputTokens,
		outputTokens: (usage.autoRouting?.outputTokens ?? 0) + usage.outputTokens - before.outputTokens,
	};
}

/** Process a single JSON-format session request, accumulating its token usage. */
export function _gmusProcessJsonRequest(request: SessionRequestRaw, modelUsage: ModelUsage, deps: GmusDeps): void {
	const model = getModelFromRequest(request, deps.modelPricing);
	// Untrusted `model` string from parsed session JSON — see protoGuard.ts.
	if (isUnsafeObjectKey(model)) { return; }
	if (!Object.hasOwn(modelUsage, model) || !modelUsage[model]) { modelUsage[model] = { inputTokens: 0, outputTokens: 0, sessions: 0 }; }
	const before = { ...modelUsage[model] };
	if (!tryExtractExactTokenUsage(request, model, modelUsage)) { _gmusProcessJsonRequestEstimate(request, model, modelUsage, deps); }
	recordAutoRequestUsage(request, modelUsage[model], before);
	if (request.response && Array.isArray(request.response)) {
		accumulateSubAgentTokenUsage(request.response as ResponseItemRaw[], model, modelUsage, deps.tokenEstimators);
	}
}

/** Iterate and process all requests from a parsed JSON session file. */
export function _gmusProcessJsonRequests(sessionContent: ParsedSessionJson, modelUsage: ModelUsage, deps: GmusDeps): void {
	if (!sessionContent.requests || !Array.isArray(sessionContent.requests)) { return; }
	for (const requestRaw of sessionContent.requests) {
		_gmusProcessJsonRequest(requestRaw as SessionRequestRaw, modelUsage, deps);
	}
}

/** Resolve model usage for a JSONL-format session, preferring exact usage when available. */
export async function _gmusResolveJsonl(sessionFile: string, fileContent: string, modelUsage: ModelUsage, deps: GmusDeps): Promise<ModelUsage> {
	const lines = fileContent.trim().split('\n');
	// Copilot CLI events.jsonl: exact per-model usage from the session-store.db
	// assistant_usage_events billing table or the opt-in OpenTelemetry file export, unless the
	// file's own exact totals (session.shutdown / session.usage_record) are higher. This is the
	// same choice estimateTokensFromJsonlSession() makes for the token total, so the per-model
	// breakdown and the total come from one source. The ratio-based estimate below is the last resort.
	if (extractCopilotCliSessionId(sessionFile)) {
		const exact = await getCopilotCliExactUsage(sessionFile);
		if (exact && Object.keys(exact.modelUsage).length > 0) {
			const inFile = readCliInFileUsage(lines);
			return inFile && inFileUsageWins(inFile.actualTokens, exact.actualTokens) ? inFile.modelUsage : exact.modelUsage;
		}
	}
	const result = _gmusProcessJsonlContent(lines, modelUsage, deps);
	return result ?? modelUsage;
}

/** Resolve model usage from a session file's content, dispatching by format. */
export async function _gmusResolveFromContent(sessionFile: string, fileContent: string, modelUsage: ModelUsage, deps: GmusDeps, preloadedParsedJson?: unknown): Promise<ModelUsage> {
	if (isUuidPointerFile(fileContent)) { return modelUsage; }
	const isJsonl = sessionFile.endsWith('.jsonl') || isJsonlContent(fileContent);
	if (isJsonl) {
		return _gmusResolveJsonl(sessionFile, fileContent, modelUsage, deps);
	}
	const parsed: unknown = preloadedParsedJson !== undefined ? preloadedParsedJson : JSON.parse(fileContent);
	if (!isParsedSessionJson(parsed)) { deps.warn(`Unexpected session format in ${sessionFile}`); return modelUsage; }
	_gmusProcessJsonRequests(parsed, modelUsage, deps);
	return modelUsage;
}

export async function getModelUsageFromSession(deps: Pick<UsageAnalysisDeps, 'warn' | 'tokenEstimators' | 'modelPricing' | 'ecosystems'>, sessionFile: string, preloadedContent?: string, preloadedParsedJson?: unknown): Promise<ModelUsage> {
	const modelUsage: ModelUsage = {};
	if (deps.ecosystems) {
		const eco = deps.ecosystems.find(e => e.handles(sessionFile));
		if (eco) { return eco.getModelUsage(sessionFile); }
	}
	if (sessionFile.startsWith('windsurf://') || sessionFile.startsWith('devin://')) {
		return modelUsage;
	}
	try {
		const fileContent = preloadedContent ?? await fs.promises.readFile(sessionFile, 'utf8');
		return await _gmusResolveFromContent(sessionFile, fileContent, modelUsage, deps, preloadedParsedJson);
	} catch (error) {
		deps.warn(`Error getting model usage from ${sessionFile}: ${error}`);
	}
	return modelUsage;
}
