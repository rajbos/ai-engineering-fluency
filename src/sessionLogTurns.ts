/**
 * Builds the chat turns the Session Log Viewer shows for VS Code Copilot Chat sessions (the
 * delta-based JSONL format and the older single-object JSON format) and for Copilot CLI and
 * JetBrains event JSONL sessions. Editor-neutral, so the extension and the CLI build the same
 * turns from the same session file.
 *
 * Other ecosystems build their turns in their own adapter (`IEcosystemAdapter.buildTurns`).
 */
import { isJetBrainsSessionPath } from './adapters/adapterPredicates';
import { analyzeContextReferences, analyzeRequestContext } from './contextReferences';
import { isCopilotFusionAutoSession, resolveCopilotRouterModel } from './hydrafusion';
import { detectJetBrainsModelHintFromContent } from './jetbrains';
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

/** One event line of a Copilot CLI (or JetBrains) JSONL session. */
interface CliEventRaw {
	type?: string;
	timestamp?: string | number;
	model?: string;
	toolName?: string;
	data?: {
		selectedModel?: string;
		model?: string;
		newModel?: string;
		reasoningEffort?: string;
		content?: string;
		parentToolCallId?: string;
		toolCallId?: string;
		toolName?: string;
		mcpServer?: string;
		arguments?: unknown;
		output?: string;
	};
}

/** A CLI event whose `data.content` is a non-empty string. */
type CliContentEvent = CliEventRaw & { data: NonNullable<CliEventRaw['data']> & { content: string } };

function hasCliContent(event: CliEventRaw): event is CliContentEvent {
	return !!event.data?.content;
}

type ViewerToolCall = ChatTurn['toolCalls'][number];
/** A CLI tool call while turns are built: `_callId` pairs it with its sub-agent output. */
type CliToolCall = ViewerToolCall & { _callId?: string };
type CliModelRef = { value: string; fusionAuto: boolean };
type CliEffortRef = { value: string | undefined };

/** The tools the Copilot CLI uses to start and drive sub-agents. */
const CLI_SUB_AGENT_TOOLS = new Set(['task', 'read_agent', 'write_agent', 'list_agents']);

/**
 * The turns of a Copilot CLI (or JetBrains) JSONL session, one per `user.message` event, and the
 * number of `subagent.started` events (undefined when there are none). Malformed lines are skipped.
 */
export function buildCliJsonlTurns(lines: string[], sessionFile: string, fileContent: string, deps: SessionLogTurnDeps): { turns: ChatTurn[]; subAgentsStarted: number | undefined } {
	const turns: ChatTurn[] = [];
	let subAgentsStarted: number | undefined;
	const isJetBrainsFile = isJetBrainsSessionPath(sessionFile);
	const jetBrainsModelHint: string | null = isJetBrainsFile ? detectJetBrainsModelHintFromContent(fileContent) : null;
	const defaultModel = isJetBrainsFile ? (jetBrainsModelHint || 'unknown') : 'unknown';

	const fusionAuto = isCopilotFusionAutoSession(lines);
	const modelRef: CliModelRef = { value: resolveCopilotRouterModel(detectCliSessionModel(lines, isJetBrainsFile, jetBrainsModelHint, defaultModel), fusionAuto), fusionAuto };
	const effortRef: CliEffortRef = { value: undefined };

	const subAgentOutputTokenMap = new Map<string, number>();
	let turnNumber = 0;

	for (const line of lines) {
		try {
			const event = JSON.parse(line) as CliEventRaw;
			const result = processCliEventForTurns(event, turns, modelRef, effortRef, isJetBrainsFile, jetBrainsModelHint, turnNumber, subAgentOutputTokenMap, deps);
			if (result.turnAdded) { turnNumber++; }
			if (result.subAgentStarted) { subAgentsStarted = (subAgentsStarted ?? 0) + 1; }
		} catch { /* skip malformed */ }
	}

	attachSubAgentTokens(turns, subAgentOutputTokenMap, modelRef.value, deps);
	return { turns, subAgentsStarted };
}

function detectCliSessionModel(lines: string[], isJetBrainsFile: boolean, jetBrainsModelHint: string | null, defaultModel: string): string {
	if (isJetBrainsFile && jetBrainsModelHint) { return jetBrainsModelHint; }
	for (const line of lines) {
		try {
			const model = pickModelFromCliEvent(JSON.parse(line) as CliEventRaw);
			if (model) { return model; }
		} catch { /* skip */ }
	}
	return defaultModel;
}

function pickModelFromCliEvent(ev: CliEventRaw): string | null {
	if (ev.type === 'session.start' && ev.data) {
		return ev.data.selectedModel || ev.data.model || null;
	}
	if (ev.type === 'session.model_change') { return ev.data?.newModel || null; }
	const modelEventTypes: (string | undefined)[] = ['assistant.message', 'tool.execution_complete', 'assistant.turn_start'];
	if (modelEventTypes.includes(ev.type)) { return ev.data?.model || null; }
	return null;
}

function processCliEventForTurns(event: CliEventRaw, turns: ChatTurn[], modelRef: CliModelRef, effortRef: CliEffortRef, isJetBrainsFile: boolean, jetBrainsModelHint: string | null, turnNumber: number, subAgentOutputTokenMap: Map<string, number>, deps: SessionLogTurnDeps): { turnAdded: boolean; subAgentStarted: boolean } {
	const subAgentStarted = event.type === 'subagent.started';
	let turnAdded = false;
	if (event.type === 'session.model_change') { updateCliSessionRefs(event, modelRef, effortRef); }
	if (event.type === 'user.message' && hasCliContent(event)) {
		turns.push(buildCliUserTurn(event, turnNumber + 1, modelRef.value, isJetBrainsFile, jetBrainsModelHint, effortRef.value, deps));
		turnAdded = true;
	}
	if (event.type === 'assistant.message' && hasCliContent(event)) {
		updateCliAssistantTurn(event, turns, modelRef.value, subAgentOutputTokenMap, deps);
	}
	if (isCliToolEvent(event) && turns.length > 0) { addCliToolCall(event, turns[turns.length - 1], isJetBrainsFile, deps); }
	if (event.type === 'mcp.tool.call' || event.data?.mcpServer) { handleCliMcpEvent(event, turns); }
	return { turnAdded, subAgentStarted };
}

function handleCliMcpEvent(event: CliEventRaw, turns: ChatTurn[]): void {
	if (turns.length === 0) { return; }
	turns[turns.length - 1].mcpTools.push({ server: event.data?.mcpServer || 'unknown', tool: event.data?.toolName || event.toolName || 'unknown' });
}

function updateCliSessionRefs(event: CliEventRaw, modelRef: CliModelRef, effortRef: CliEffortRef): void {
	if (typeof event.data?.newModel === 'string') { modelRef.value = resolveCopilotRouterModel(event.data.newModel, modelRef.fusionAuto); }
	if (typeof event.data?.reasoningEffort === 'string') { effortRef.value = event.data.reasoningEffort; }
}

function isCliToolEvent(event: CliEventRaw): boolean {
	return (event.type === 'tool.call' || event.type === 'tool.result' || event.type === 'tool.execution_start') && !event.data?.parentToolCallId;
}

function buildCliUserTurn(event: CliContentEvent, turnNumber: number, cliSessionModel: string, isJetBrainsFile: boolean, jetBrainsModelHint: string | null, cliSessionEffort: string | undefined, deps: SessionLogTurnDeps): ChatTurn {
	const contextRefs = createEmptyContextRefs();
	const userMessage = event.data.content;
	analyzeContextReferences(userMessage, contextRefs);
	const turnModel = resolveCliTurnModel(event, cliSessionModel, isJetBrainsFile, jetBrainsModelHint, turnNumber);
	const turnEffort = typeof event.data?.reasoningEffort === 'string' ? event.data.reasoningEffort : cliSessionEffort;
	return {
		turnNumber, timestamp: event.timestamp ? new Date(event.timestamp).toISOString() : null,
		mode: isJetBrainsFile ? 'ask' : 'cli', userMessage, assistantResponse: '', model: turnModel,
		toolCalls: [], contextReferences: contextRefs, mcpTools: [],
		inputTokensEstimate: deps.estimateTokens(userMessage, turnModel),
		outputTokensEstimate: 0, thinkingTokensEstimate: 0, thinkingEffort: turnEffort
	};
}

/**
 * A CLI turn's model: the event's own, else the session's. JetBrains files carry no per-turn model,
 * so the first turn shows the content hint marked as a guess (`model?`) and later turns `?`.
 */
function resolveCliTurnModel(event: CliEventRaw, cliSessionModel: string, isJetBrainsFile: boolean, jetBrainsModelHint: string | null, turnNumber: number): string {
	if (!isJetBrainsFile) { return event.model || event.data?.model || cliSessionModel; }
	if (turnNumber !== 1) { return '?'; }
	return jetBrainsModelHint && jetBrainsModelHint !== 'unknown' ? `${jetBrainsModelHint}?` : '?';
}

function updateCliAssistantTurn(event: CliContentEvent, turns: ChatTurn[], cliSessionModel: string, subAgentOutputTokenMap: Map<string, number>, deps: SessionLogTurnDeps): void {
	if (event.data.parentToolCallId) {
		const prev = subAgentOutputTokenMap.get(event.data.parentToolCallId) ?? 0;
		subAgentOutputTokenMap.set(event.data.parentToolCallId, prev + deps.estimateTokens(event.data.content, cliSessionModel));
	} else if (turns.length > 0) {
		const lastTurn = turns[turns.length - 1];
		if (typeof event.data.model === 'string') { lastTurn.model = event.data.model; }
		lastTurn.assistantResponse += event.data.content;
		lastTurn.outputTokensEstimate = deps.estimateTokens(lastTurn.assistantResponse, lastTurn.model || cliSessionModel);
	}
}

function addCliToolCall(event: CliEventRaw, lastTurn: ChatTurn, isJetBrainsFile: boolean, deps: SessionLogTurnDeps): void {
	const toolName = event.data?.toolName || event.toolName || 'unknown';
	const isSubAgent = CLI_SUB_AGENT_TOOLS.has(toolName);
	if (isJetBrainsFile && event.type === 'tool.execution_start') { lastTurn.mode = 'agent'; }
	if (isMcpTool(toolName)) {
		lastTurn.mcpTools.push({ server: deps.extractMcpServerName(toolName), tool: toolName });
	} else if (isSubAgent) {
		addSubAgentToolCall(event, lastTurn, toolName);
	} else {
		addRegularToolCall(event, lastTurn, toolName);
	}
}

function addSubAgentToolCall(event: CliEventRaw, lastTurn: ChatTurn, toolName: string): void {
	const entry: CliToolCall = { toolName, arguments: event.data?.arguments ? JSON.stringify(event.data.arguments) : undefined, result: undefined, isSubAgent: true };
	if (event.data?.toolCallId) { entry._callId = event.data.toolCallId; }
	lastTurn.toolCalls.push(entry);
}

/** A tool call, unless one with the same `toolCallId` is already on the turn (start and result pair by id). */
function addRegularToolCall(event: CliEventRaw, lastTurn: ChatTurn, toolName: string): void {
	const callId = event.data?.toolCallId;
	if (callId && (lastTurn.toolCalls as CliToolCall[]).some(tc => tc._callId === callId)) { return; }
	const tc: CliToolCall = {
		toolName,
		arguments: event.type !== 'tool.result' ? JSON.stringify(event.data?.arguments || {}) : undefined,
		result: event.type === 'tool.result' ? event.data?.output : undefined
	};
	if (callId) { tc._callId = callId; }
	lastTurn.toolCalls.push(tc);
}

function attachSubAgentTokens(turns: ChatTurn[], subAgentOutputTokenMap: Map<string, number>, cliSessionModel: string, deps: SessionLogTurnDeps): void {
	if (subAgentOutputTokenMap.size === 0) { return; }
	for (const turn of turns) {
		for (const tc of turn.toolCalls as CliToolCall[]) {
			if (!tc.isSubAgent || !tc._callId) { continue; }
			const outputTokens = subAgentOutputTokenMap.get(tc._callId) ?? 0;
			const inputTokens = computeSubAgentInputTokens(tc, cliSessionModel, deps);
			if (outputTokens > 0 || inputTokens > 0) { tc.subAgentTokens = { input: inputTokens, output: outputTokens }; }
		}
	}
}

/** A sub-agent call's input tokens: its `prompt` argument, else the whole argument string. */
function computeSubAgentInputTokens(tc: ViewerToolCall, model: string, deps: SessionLogTurnDeps): number {
	if (!tc.arguments) { return 0; }
	try {
		const args = JSON.parse(tc.arguments) as { prompt?: unknown } | null;
		const prompt = typeof args?.prompt === 'string' ? args.prompt : tc.arguments;
		return deps.estimateTokens(prompt, model);
	} catch { return deps.estimateTokens(tc.arguments, model); }
}
