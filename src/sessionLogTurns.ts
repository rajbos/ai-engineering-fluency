/**
 * Builds the chat turns the Session Log Viewer shows for VS Code Copilot Chat sessions:
 * the delta-based JSONL format and the older single-object JSON format. Editor-neutral, so the
 * extension and the CLI build the same turns from the same session file.
 *
 * Copilot CLI JSONL turns are still built in the extension (`sessionLogReader.ts`); other
 * ecosystems build their turns in their own adapter (`IEcosystemAdapter.buildTurns`).
 */
import { analyzeRequestContext } from './contextReferences';
import {
	buildReasoningEffortTimeline,
	createEmptyContextRefs,
	extractPerRequestUsageFromRawLines,
	extractResponseItemText,
	extractSubAgentData,
	getModelFromRequest,
	isCopilotAutoRequest,
	reconstructJsonlStateAsync,
} from './tokenEstimation';
import type { ActualUsage, ChatTurn, ModelPricing, PromptTokenDetail } from './types';
import { isMcpTool } from './utils/toolUtils';
import { getModeType } from './workspaceHelpers';

/** Host services the turn builders need; the extension passes its own estimator and tool-name map. */
export interface SessionLogTurnDeps {
	readonly modelPricing: { [key: string]: ModelPricing };
	/** Estimates the tokens in `text` for `model`. */
	estimateTokens(text: string, model: string): number;
	/** The display name of an MCP tool's server. */
	extractMcpServerName(toolName: string): string;
}

type SessionMode = 'ask' | 'agent' | 'plan' | 'customAgent';
type RawUsage = Map<number, { promptTokens: number; outputTokens: number }>;
type TurnToolCall = { toolName: string; arguments?: string; result?: string; isSubAgent?: boolean; subAgentModel?: string };
type TurnMcpTool = { server: string; tool: string };
type ResponseData = { responseText: string; thinkingText: string; toolCalls: TurnToolCall[]; mcpTools: TurnMcpTool[] };
type ModeInput = Parameters<typeof getModeType>[0];

/** The fields of a raw Copilot Chat request the turn builders read. Values come straight from the session file. */
interface TurnRequest {
	requestId?: string;
	timestamp?: string | number;
	ts?: string | number;
	agent?: { id?: string };
	message?: { text?: string; parts?: Array<{ text?: string }> };
	response?: unknown[];
	modelId?: string;
	result?: {
		usage?: { promptTokens?: unknown; completionTokens?: unknown; promptTokenDetails?: unknown };
		promptTokens?: unknown;
		outputTokens?: unknown;
		details?: string;
		timestamp?: string | number;
		metadata?: { promptTokens?: unknown; outputTokens?: unknown; modelId?: string };
	};
}

/** The fields of a raw response item the turn builders read. */
interface TurnResponseItem {
	kind?: string;
	toolId?: string;
	toolName?: string;
	invocationMessage?: { toolName?: string };
	toolSpecificData?: { kind?: string; agentName?: unknown };
	input?: unknown;
	result?: unknown;
	didStartServerIds?: string[];
}

/** The turns of a delta-based Copilot Chat JSONL session (first line has a numeric `kind`), one per request. */
export async function buildDeltaJsonlTurns(lines: string[], deps: SessionLogTurnDeps): Promise<ChatTurn[]> {
	const turns: ChatTurn[] = [];
	const { sessionState } = await reconstructJsonlStateAsync(lines);
	const { effortByRequestId } = buildReasoningEffortTimeline(lines);
	const rawUsageFallback = extractPerRequestUsageFromRawLines(lines);

	let sessionMode: SessionMode = 'ask';
	let currentModel: string | null = null;
	if (sessionState.inputState?.mode) {
		sessionMode = getModeType(sessionState.inputState.mode);
		if (sessionState.inputState?.selectedModel?.metadata?.id) {
			currentModel = sessionState.inputState.selectedModel.metadata.id;
		}
	}

	const requests = sessionState.requests || [];
	for (let i = 0; i < requests.length; i++) {
		const request = requests[i] as TurnRequest | undefined;
		if (!request || !request.requestId) { continue; }
		turns.push(buildDeltaTurn(i, request, sessionMode, currentModel, effortByRequestId, rawUsageFallback, deps));
	}
	return turns;
}

function buildDeltaTurn(i: number, request: TurnRequest, sessionMode: SessionMode, currentModel: string | null, effortByRequestId: Map<string, string>, rawUsageFallback: RawUsage, deps: SessionLogTurnDeps): ChatTurn {
	const contextRefs = createEmptyContextRefs();
	const userMessage = request.message?.text || '';
	analyzeRequestContext(request, contextRefs);
	const requestModel = resolveDeltaTurnModel(request, currentModel, deps);
	const { responseText, thinkingText, toolCalls, mcpTools } = extractResponseData(request.response || [], deps);
	const actualUsage = extractActualUsageFromRequest(request, rawUsageFallback, i);
	return {
		turnNumber: i + 1,
		timestamp: request.timestamp ? new Date(request.timestamp).toISOString() : null,
		mode: sessionMode, userMessage, assistantResponse: responseText, model: requestModel,
		autoRouted: isCopilotAutoRequest(request),
		toolCalls, contextReferences: contextRefs, mcpTools,
		inputTokensEstimate: deps.estimateTokens(userMessage, requestModel),
		outputTokensEstimate: deps.estimateTokens(responseText, requestModel),
		thinkingTokensEstimate: deps.estimateTokens(thinkingText, requestModel),
		actualUsage, thinkingEffort: effortByRequestId.get(request.requestId as string)
	};
}

/**
 * Resolves the model actually used for one delta-format turn. `request.modelId`
 * is only the generic `"auto"`/`"copilot/auto"` id when Copilot's Auto routing
 * was used — the real per-turn model is only recoverable via `getModelFromRequest`
 * (which reads the response stream's `autoModeResolution` item). Preferring a raw
 * `"auto"` modelId here would otherwise price every Auto-routed turn as an unknown
 * model, silently dropping its cost from the Session Steps Overview table.
 *
 * When a turn is explicitly Auto-routed but its response has no `autoModeResolution`
 * item (e.g. an older session predating that field), the `"auto"` sentinel is kept
 * as-is rather than falling back to `currentModel` — the session's selected model can
 * differ from whatever Auto actually picked, and substituting it would silently
 * mislabel/misprice the turn.
 */
function resolveDeltaTurnModel(request: TurnRequest, currentModel: string | null, deps: SessionLogTurnDeps): string {
	return getModelFromRequest(request, deps.modelPricing, currentModel || 'gpt-4');
}

/**
 * A request's reported token usage: `result.usage`, then `result.promptTokens`/`outputTokens`,
 * then `result.metadata`, then the usage found in the raw JSONL lines for request `index`.
 */
export function extractActualUsageFromRequest(request: TurnRequest, rawUsageFallback: RawUsage, index: number): ActualUsage | undefined {
	const resultDetails = typeof request.result?.details === 'string' ? request.result.details : undefined;
	if (request.result?.usage) {
		return extractUsageFromResultUsage(request.result.usage, resultDetails);
	}
	if (typeof request.result?.promptTokens === 'number' && typeof request.result?.outputTokens === 'number') {
		return { completionTokens: request.result.outputTokens, promptTokens: request.result.promptTokens, details: resultDetails };
	}
	const meta = request.result?.metadata;
	if (meta && typeof meta.promptTokens === 'number' && typeof meta.outputTokens === 'number') {
		return { completionTokens: meta.outputTokens, promptTokens: meta.promptTokens, details: resultDetails };
	}
	const extracted = rawUsageFallback.get(index);
	if (extracted) { return { completionTokens: extracted.outputTokens, promptTokens: extracted.promptTokens }; }
	return undefined;
}

function extractUsageFromResultUsage(u: NonNullable<NonNullable<TurnRequest['result']>['usage']>, details: string | undefined): ActualUsage {
	return {
		completionTokens: typeof u.completionTokens === 'number' ? u.completionTokens : 0,
		promptTokens: typeof u.promptTokens === 'number' ? u.promptTokens : 0,
		promptTokenDetails: Array.isArray(u.promptTokenDetails) ? u.promptTokenDetails as PromptTokenDetail[] : undefined,
		details
	};
}

/** The turns of a single-object Copilot Chat JSON session, one per entry of `requests`. */
export function buildJsonSessionTurns(sessionContent: { requests?: unknown; mode?: unknown }, deps: SessionLogTurnDeps): ChatTurn[] {
	if (!sessionContent.requests || !Array.isArray(sessionContent.requests)) { return []; }
	let sessionMode: SessionMode = 'ask';
	if (sessionContent.mode) { sessionMode = getModeType(sessionContent.mode as ModeInput); }
	return (sessionContent.requests as TurnRequest[]).map((request, idx) => buildJsonRequestTurn(request, idx + 1, sessionMode, deps));
}

function buildJsonRequestTurn(request: TurnRequest, turnNumber: number, sessionMode: SessionMode, deps: SessionLogTurnDeps): ChatTurn {
	let requestMode = sessionMode;
	if (request.agent?.id) {
		const agentId = request.agent.id.toLowerCase();
		if (agentId.includes('agent')) { requestMode = 'agent'; }
	}
	let userMessage = '';
	if (request.message?.text) { userMessage = request.message.text; }
	else if (request.message?.parts) { userMessage = request.message.parts.filter(p => p.text).map(p => p.text).join('\n'); }
	const contextRefs = createEmptyContextRefs();
	analyzeRequestContext(request, contextRefs);
	const model = getModelFromRequest(request, deps.modelPricing);
	let assistantResponse = ''; let thinkingText = '';
	const toolCalls: TurnToolCall[] = [];
	const mcpTools: TurnMcpTool[] = [];
	if (request.response && Array.isArray(request.response)) {
		const extracted = extractResponseData(request.response, deps);
		assistantResponse = extracted.responseText; thinkingText = extracted.thinkingText;
		toolCalls.push(...extracted.toolCalls); mcpTools.push(...extracted.mcpTools);
	}
	return {
		// Passed through as stored: older JSON sessions may hold a numeric timestamp here.
		turnNumber, timestamp: (request.timestamp || request.ts || request.result?.timestamp || null) as string | null,
		mode: requestMode, userMessage, assistantResponse, model, toolCalls, contextReferences: contextRefs, mcpTools,
		autoRouted: isCopilotAutoRequest(request),
		actualUsage: extractActualUsageFromRequest(request, new Map(), turnNumber - 1),
		inputTokensEstimate: deps.estimateTokens(userMessage, model),
		outputTokensEstimate: deps.estimateTokens(assistantResponse, model),
		thinkingTokensEstimate: deps.estimateTokens(thinkingText, model)
	};
}

/** The response text, thinking text, tool calls and MCP tools in a Copilot Chat request's response array. */
export function extractResponseData(response: readonly unknown[], deps: Pick<SessionLogTurnDeps, 'extractMcpServerName'>): ResponseData {
	const acc: ResponseData = { responseText: '', thinkingText: '', toolCalls: [], mcpTools: [] };
	for (const item of response) {
		if (!item || typeof item !== 'object') { continue; }
		processResponseItem(item as TurnResponseItem, acc, deps);
	}
	return acc;
}

function processResponseItem(item: TurnResponseItem, acc: ResponseData, deps: Pick<SessionLogTurnDeps, 'extractMcpServerName'>): void {
	const { text, isThinking } = extractResponseItemText(item);
	if (text) { if (isThinking) { acc.thinkingText += text; } else { acc.responseText += text; } }
	if (item.kind === 'toolInvocationSerialized' || item.kind === 'prepareToolInvocation') {
		handleToolInvocationItem(item, acc.toolCalls, acc.mcpTools, deps);
	}
	if (item.kind === 'mcpServersStarting' && item.didStartServerIds) {
		for (const serverId of item.didStartServerIds) { acc.mcpTools.push({ server: serverId, tool: 'start' }); }
	}
}

function handleToolInvocationItem(item: TurnResponseItem, toolCalls: TurnToolCall[], mcpTools: TurnMcpTool[], deps: Pick<SessionLogTurnDeps, 'extractMcpServerName'>): void {
	const subAgentData = extractSubAgentData(item);
	if (subAgentData) {
		toolCalls.push({
			toolName: (item.toolSpecificData?.agentName as string | undefined) || 'Sub-Agent',
			arguments: subAgentData.prompt || undefined, result: undefined,
			isSubAgent: true, subAgentModel: subAgentData.modelName || undefined,
		});
		return;
	}
	const toolName = resolveToolInvocationName(item);
	if (isMcpTool(toolName)) {
		mcpTools.push({ server: deps.extractMcpServerName(toolName), tool: toolName });
	} else {
		toolCalls.push({ toolName, arguments: item.input ? JSON.stringify(item.input) : undefined, result: formatToolResult(item.result) });
	}
}

function resolveToolInvocationName(item: TurnResponseItem): string {
	return item.toolId || item.toolName || item.invocationMessage?.toolName || item.toolSpecificData?.kind || 'unknown';
}

function formatToolResult(result: unknown): string | undefined {
	if (!result) { return undefined; }
	return typeof result === 'string' ? result : JSON.stringify(result);
}
