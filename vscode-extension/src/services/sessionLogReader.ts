/**
 * Reads one session file into the turns the Session Log Viewer shows, for the Copilot Chat, Copilot CLI
 * and delta-based formats. Other ecosystems build their turns in their own adapter.
 */
import * as fs from 'fs';
import { isJetBrainsSessionPath } from '../../../src/adapters/adapterPredicates';
import { getPricingSourceForEditor } from '../../../src/chartDataBuilder';
import { getEcosystemDisplayName, type IEcosystemAdapter } from '../../../src/ecosystemAdapter';
import { lifetimeActiveDays } from '../../../src/sessionWindowSlice';
import { extractCopilotCliSessionId } from '../../../src/copilotCliOtel';
import type { CopilotAppDataAccess } from '../copilotAppData';
import type { MistralVibeDataAccess } from '../../../src/mistralvibe';
import { compareTimestampsNewestFirst, extractVibeUnifiedSessionId } from '../../../src/vibeProjects';
import { extractClaudeCodeSessionId, type ClaudeCodeProjectsAccess } from '../../../src/claudeCodeProjects';
import { enrichClaudeCodeSessionHierarchy } from '../analysis/sessionHierarchy';
import {
	analyzeHydraFusionSession,
	type HydraFusionSummary,
	isCopilotFusionAutoSession,
	resolveCopilotRouterModel,
} from '../../../src/hydrafusion';
import { detectJetBrainsModelHintFromContent } from '../../../src/jetbrains';
import {
	attachEstimatedTurnCosts,
	createEmptyContextRefs as _createEmptyContextRefs,
} from '../../../src/tokenEstimation';
import { _asuIsDeltaBased } from '../../../src/enhancedMetrics';
import { buildDeltaJsonlTurns, buildJsonSessionTurns, type SessionLogTurnDeps } from '../../../src/sessionLogTurns';
import type {
	ChatTurn,
	ContextReferenceUsage,
	CopilotProjectRecord,
	ModelPricing,
	SessionFileCache,
	SessionFileDetails,
	SessionLogData,
	SessionUsageAnalysis,
} from '../../../src/types';
import { assertViewableSessionTurns } from '../extensionPoints';
import type { DiagnosticsPanel } from '../panels/diagnosticsPanel';
import type { UsageStatsService } from './usageStatsService';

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

/** What {@link SessionLogReader} needs from the extension; `CopilotTokenTracker` provides it. */
export interface SessionLogReaderHost {
	readonly modelPricing: { [key: string]: ModelPricing };
	/** The Diagnostics view. */
	readonly diagnosticsPanel: Pick<DiagnosticsPanel, 'diagnosticsCachedFiles'>;
	/** Returns the first adapter that claims this session file, or null for Copilot Chat sessions. */
	findEcosystem(sessionFile: string): IEcosystemAdapter | null;
	warn(message: string): void;
	/** Checks if the cache is valid for a file by comparing mtime and size. */
	getCachedSessionData(filePath: string): SessionFileCache | undefined;
	readonly usageStats: Pick<UsageStatsService, 'analyzeContextReferences' | 'extractMcpServerName' | 'isMcpTool'>;
	getUsageAnalysisFromSessionCached(sessionFile: string, mtime: number, fileSize: number): Promise<SessionUsageAnalysis>;
	/** Get detailed session file information for diagnostics view. */
	getSessionFileDetails(sessionFile: string, existingStat?: fs.Stats): Promise<SessionFileDetails>;
	isJsonlContent(content: string): boolean;
	isUuidPointerFile(content: string): boolean;
	estimateTokensFromText(text: string, model?: string): number;
	/** Copilot app data.db access, for a session's Project membership when Diagnostics has not loaded it yet. */
	readonly copilotAppData?: Pick<CopilotAppDataAccess, 'getProjectMemberships'>;
	/** Mistral Vibe access, for a desktop coordinator session's project membership (src/vibeProjects.ts). */
	readonly mistralVibe?: Pick<MistralVibeDataAccess, 'getProjectSources' | 'findSessionMetaById' | 'getSessionIdentity' | 'getSessionMeta'>;
	/** Claude Code projects, for a Claude Code session's project membership. */
	readonly claudeCodeProjects?: Pick<ClaudeCodeProjectsAccess, 'get'>;
}

export class SessionLogReader {
	constructor(private readonly host: SessionLogReaderHost) {}

	/** What the shared Copilot Chat turn builders (src/sessionLogTurns.ts) need from the host. */
	private get turnDeps(): SessionLogTurnDeps {
		return {
			modelPricing: this.host.modelPricing,
			estimateTokens: (text, model) => this.host.estimateTokensFromText(text, model),
			extractMcpServerName: toolName => this.host.usageStats.extractMcpServerName(toolName),
		};
	}

	/**
	 * Extract full session log data including chat turns for the log viewer.
	 */
	async getSessionLogData(sessionFile: string, strict = false): Promise<SessionLogData> {
		// Use pre-enriched details from the diagnostics cache when available — it carries
		// hierarchy data (parentInfo, childInfo) populated by analysis/sessionHierarchy.ts
		// during the background load.
		const cached = this.host.diagnosticsPanel.diagnosticsCachedFiles.find(f => f.file === sessionFile);
		const details = await this.withProjectMembership(cached ?? await this.host.getSessionFileDetails(sessionFile));
		let subAgentsStarted: number | undefined;
		let hydraFusion: HydraFusionSummary | undefined;
		let turns: ChatTurn[] = [];

		try {
			const eco = this.host.findEcosystem(sessionFile);
			if (eco?.buildTurns) {
				const result = await eco.buildTurns(sessionFile, { includeSidechainInstructions: strict });
				assertViewableSessionTurns(result.turns, strict);
				return this.buildBaseLogData(details, result.turns, undefined, undefined, eco, sessionFile, result.actualTokens);
			}

			const fileContent = await fs.promises.readFile(sessionFile, 'utf8');
			if (this.host.isUuidPointerFile(fileContent)) {
				assertViewableSessionTurns([], strict);
				return this.buildBaseLogData(details, [], undefined);
			}

			const isJsonlContent = sessionFile.endsWith('.jsonl') || this.host.isJsonlContent(fileContent);
			if (isJsonlContent) {
				const lines = fileContent.trim().split('\n').filter(l => l.trim());
				if (_asuIsDeltaBased(lines)) {
					turns = await buildDeltaJsonlTurns(lines, this.turnDeps);
				} else {
					const cliResult = await this.buildCliJsonlTurns(lines, sessionFile, fileContent);
					turns = cliResult.turns;
					subAgentsStarted = cliResult.subAgentsStarted;
					hydraFusion = analyzeHydraFusionSession(fileContent);
				}
			} else {
				const sessionContent = JSON.parse(fileContent);
				turns = buildJsonSessionTurns(sessionContent, this.turnDeps);
			}
		} catch (error) {
			if (strict) { throw error; }
			this.host.warn(`Error extracting chat turns from ${sessionFile}: ${error}`);
		}

		assertViewableSessionTurns(turns, strict);
		let usageAnalysis: SessionUsageAnalysis | undefined;
		try {
			const mtimeMs = new Date(details.modified).getTime();
			usageAnalysis = await this.host.getUsageAnalysisFromSessionCached(sessionFile, mtimeMs, details.size);
		} catch (usageError) {
			if (strict) { throw usageError; }
			this.host.warn(`Error loading usage analysis for ${sessionFile}: ${usageError}`);
		}

		const sessionCache = this.host.getCachedSessionData(sessionFile);
		return this.buildBaseLogData(details, turns, usageAnalysis, sessionCache, undefined, undefined, undefined, { subAgentsStarted, hydraFusion });
	}

	private buildBaseLogData(
		details: SessionFileDetails,
		turns: ChatTurn[],
		usageAnalysis: SessionUsageAnalysis | undefined,
		sessionCache?: SessionFileCache | null,
		eco?: IEcosystemAdapter | null,
		sessionFile?: string,
		ecoActualTokens?: number,
		/** Extras only the CLI JSONL path can supply; every other caller leaves them out. */
		extras: { subAgentsStarted?: number; hydraFusion?: HydraFusionSummary } = {}
	): SessionLogData {
		const editorName = details.editorName || (eco && sessionFile ? getEcosystemDisplayName(eco, sessionFile) : details.editorSource);
		const actualTokens = ecoActualTokens ?? sessionCache?.actualTokens ?? 0;
		const editorNote = editorName === 'Cursor' ? {
			items: [
				'Token counts reflect the context window size at the last request (contextTokensUsed), not cumulative per-turn billing.',
				'Output tokens are not stored locally — Cursor proxies all AI calls through its backend.',
				'Per-turn input/output token breakdown is unavailable (shown as 0).',
				'For accurate billing data, check the Cursor dashboard at cursor.com/settings.',
			],
		} : undefined;
		attachEstimatedTurnCosts(turns, this.host.modelPricing, getPricingSourceForEditor(editorName));
		return {
			file: details.file, title: details.title || null, editorSource: details.editorSource,
			editorName, size: details.size, modified: details.modified, interactions: details.interactions,
			contextReferences: details.contextReferences, firstInteraction: details.firstInteraction,
			lastInteraction: details.lastInteraction, turns, usageAnalysis, actualTokens,
			...(editorNote ? { editorNote } : {}),
			...(details.parentInfo ? { parentInfo: details.parentInfo } : {}),
			...(details.childInfo ? { childInfo: details.childInfo, totalChildCount: details.totalChildCount } : {}),
			// Adapter-built sessions (session-store.db#...) pass no cache here, so read it for the day count.
			...(details.project ? { project: details.project, activeDays: lifetimeActiveDays(sessionCache ?? this.host.getCachedSessionData(details.file) ?? {}) || undefined } : {}),
			...(extras.hydraFusion ? { hydraFusion: extras.hydraFusion } : {}),
			// A Claude Code project's children are side sessions, not sub-agents: never count them as such.
			...this.buildLogDataCacheFields(sessionCache, extras.subAgentsStarted ?? ((details.totalChildCount ?? 0) > 0 && details.project?.source !== 'claude-code' ? details.totalChildCount : undefined)),
		};
	}

	/**
	 * The session's Project membership, looked up in data.db when the Diagnostics scan has not set it
	 * (a session opened from Usage Analysis before that scan, or outside its window).
	 */
	private async withProjectMembership(details: SessionFileDetails): Promise<SessionFileDetails> {
		// Vibe first, even with membership set: its children are merged in from the project record.
		if (this.host.mistralVibe) {
			const vibe = await this.withVibeProjectMembership(details);
			if (vibe) { return vibe; }
		}
		if (!this.host.copilotAppData && !this.host.claudeCodeProjects) { return details; }
		if (extractClaudeCodeSessionId(details.file)) { return this.withClaudeProjectHierarchy(details); }
		if (details.project || !this.host.copilotAppData) { return details; }
		const uuid = extractCopilotCliSessionId(details.file);
		if (!uuid) { return details; }
		try {
			const project = (await this.host.copilotAppData.getProjectMemberships()).get(uuid);
			return project ? { ...details, project } : details;
		} catch {
			return details;
		}
	}

	/**
	 * A Vibe unified-store session with its coordinator membership and, for a coordinator, the
	 * project record's children merged into its child list (the Diagnostics scan may not have run,
	 * or loaded only the children inside its window); undefined for any other session file.
	 */
	private async withVibeProjectMembership(details: SessionFileDetails): Promise<SessionFileDetails | undefined> {
		const sessionId = extractVibeUnifiedSessionId(details.file);
		if (!sessionId || !this.host.mistralVibe) { return undefined; }
		try {
			// The opened session's own (possibly WSL) home is read too, so its coordinator, started
			// children and back-linked siblings resolve before Diagnostics or Usage Analysis ran.
			const sources = await this.host.mistralVibe.getProjectSources([details.file]);
			const project = details.project ?? sources.memberships.get(sessionId);
			if (!project) { return details; }
			const parent = await this.vibeParent(details, sessionId, sources.records);
			const record = project.role === 'coordinator' ? sources.records.find(r => r.sessionId === sessionId) : undefined;
			const children = record ? mergeProjectChildren(details, record) : {};
			return { ...details, project, ...parent, ...children };
		} catch {
			return details;
		}
	}

	/**
	 * A Vibe session's parent when none is set yet (Diagnostics has not run), whatever its project
	 * role, so a nested coordinator (A started B, B started C) still shows A. An explicit sub-session
	 * `parent_session_id` wins over start links, then the session's own `started_by_session_id`, then
	 * a coordinator that lists it without a back-link. The parent is looked up beside the session
	 * first, so one in the same (WSL) home links too.
	 */
	private async vibeParent(details: SessionFileDetails, sessionId: string, records: readonly CopilotProjectRecord[]): Promise<Pick<SessionFileDetails, 'parentInfo'>> {
		const vibe = this.host.mistralVibe;
		if (details.parentInfo || !vibe) { return {}; }
		const identity = await vibe.getSessionIdentity(details.file);
		const parentId = identity.parentSessionId ?? identity.startedBySessionId
			?? records.find(r => r.sessionId !== sessionId && r.children.some(c => c.sessionId === sessionId))?.sessionId;
		if (!parentId || parentId === sessionId) { return {}; }
		const sessionFile = await vibe.findSessionMetaById(parentId, details.file);
		const name = records.find(r => r.sessionId === parentId)?.name ?? (sessionFile ? (await vibe.getSessionMeta(sessionFile)).title : undefined) ?? parentId;
		return { parentInfo: { uuid: parentId, name, ...(sessionFile ? { sessionFile } : {}) } };
	}

	/**
	 * A Claude Code project session's membership, parent and side sessions, read from the desktop
	 * app's metadata when the Diagnostics scan has not added them (enrichment never throws).
	 */
	private async withClaudeProjectHierarchy(details: SessionFileDetails): Promise<SessionFileDetails> {
		if (!this.host.claudeCodeProjects || (details.project && (details.parentInfo || details.childInfo))) { return details; }
		const enriched = { ...details };
		await enrichClaudeCodeSessionHierarchy(this.host.claudeCodeProjects, [enriched]);
		return enriched;
	}

	private buildLogDataCacheFields(sessionCache: SessionFileCache | null | undefined, subAgentsStarted?: number): Partial<SessionLogData> {
		return {
			...(sessionCache?.cacheReadTokens ? { cachedTokens: sessionCache.cacheReadTokens } : {}),
			...(subAgentsStarted !== undefined ? { subAgentsStarted } : {}),
			...(sessionCache?.debugLogInputTokens !== undefined ? { debugLogInputTokens: sessionCache.debugLogInputTokens } : {}),
			...(sessionCache?.debugLogOutputTokens !== undefined ? { debugLogOutputTokens: sessionCache.debugLogOutputTokens } : {}),
			...(sessionCache?.modelTurns !== undefined ? { modelTurns: sessionCache.modelTurns } : {}),
			...(sessionCache?.truncationCount ? { truncationCount: sessionCache.truncationCount, messagesRemovedByTruncation: sessionCache.messagesRemovedByTruncation } : {}),
		};
	}

	private async buildCliJsonlTurns(lines: string[], sessionFile: string, fileContent: string): Promise<{ turns: ChatTurn[]; subAgentsStarted: number | undefined }> {
		const turns: ChatTurn[] = [];
		let subAgentsStarted: number | undefined;
		const isJetBrainsFile = isJetBrainsSessionPath(sessionFile);
		const jetBrainsModelHint: string | null = isJetBrainsFile ? detectJetBrainsModelHintFromContent(fileContent) : null;
		let cliSessionModel = isJetBrainsFile ? (jetBrainsModelHint || 'unknown') : 'unknown';
		let cliSessionEffort: string | undefined;

		const fusionAuto = isCopilotFusionAutoSession(lines);
		cliSessionModel = resolveCopilotRouterModel(this.detectCliSessionModel(lines, isJetBrainsFile, jetBrainsModelHint, cliSessionModel), fusionAuto);
		const modelRef = { value: cliSessionModel, fusionAuto };
		const effortRef = { value: cliSessionEffort };

		const subAgentOutputTokenMap = new Map<string, number>();
		let turnNumber = 0;

		for (const line of lines) {
			try {
				const event = JSON.parse(line);
				const result = this.processCliEventForTurns(event, turns, modelRef, effortRef, isJetBrainsFile, jetBrainsModelHint, turnNumber, subAgentOutputTokenMap);
				if (result.turnAdded) { turnNumber++; }
				if (result.subAgentStarted) { subAgentsStarted = (subAgentsStarted ?? 0) + 1; }
			} catch { /* skip malformed */ }
		}

		this.attachSubAgentTokens(turns, subAgentOutputTokenMap, modelRef.value);
		return { turns, subAgentsStarted };
	}

	private detectCliSessionModel(lines: string[], isJetBrainsFile: boolean, jetBrainsModelHint: string | null, defaultModel: string): string {
		if (isJetBrainsFile && jetBrainsModelHint) { return jetBrainsModelHint; }
		for (const line of lines) {
			try {
				const model = this.pickModelFromCliEvent(JSON.parse(line));
				if (model) { return model; }
			} catch { /* skip */ }
		}
		return defaultModel;
	}

	private pickModelFromCliEvent(ev: CliEventRaw): string | null {
		if (ev.type === 'session.start' && ev.data) {
			return ev.data.selectedModel || ev.data.model || null;
		}
		if (ev.type === 'session.model_change') { return ev.data?.newModel || null; }
		const modelEventTypes: (string | undefined)[] = ['assistant.message', 'tool.execution_complete', 'assistant.turn_start'];
		if (modelEventTypes.includes(ev.type)) { return ev.data?.model || null; }
		return null;
	}

	private processCliEventForTurns(event: CliEventRaw, turns: ChatTurn[], modelRef: { value: string; fusionAuto: boolean }, effortRef: { value: string | undefined }, isJetBrainsFile: boolean, jetBrainsModelHint: string | null, turnNumber: number, subAgentOutputTokenMap: Map<string, number>): { turnAdded: boolean; subAgentStarted: boolean } {
		const subAgentStarted = event.type === 'subagent.started';
		let turnAdded = false;
		if (event.type === 'session.model_change') { this.updateCliSessionRefs(event, modelRef, effortRef); }
		if (event.type === 'user.message' && hasCliContent(event)) {
			turns.push(this.buildCliUserTurn(event, turnNumber + 1, modelRef.value, isJetBrainsFile, jetBrainsModelHint, turnNumber + 1, effortRef.value));
			turnAdded = true;
		}
		if (event.type === 'assistant.message' && hasCliContent(event)) {
			this.updateCliAssistantTurn(event, turns, modelRef.value, subAgentOutputTokenMap);
		}
		if (this.isCliToolEvent(event) && turns.length > 0) { this.addCliToolCall(event, turns[turns.length - 1], isJetBrainsFile); }
		if (event.type === 'mcp.tool.call' || event.data?.mcpServer) { this.handleCliMcpEvent(event, turns); }
		return { turnAdded, subAgentStarted };
	}

	private handleCliMcpEvent(event: CliEventRaw, turns: ChatTurn[]): void {
		if (turns.length === 0) { return; }
		turns[turns.length - 1].mcpTools.push({ server: event.data?.mcpServer || 'unknown', tool: event.data?.toolName || event.toolName || 'unknown' });
	}

	private updateCliSessionRefs(event: CliEventRaw, modelRef: { value: string; fusionAuto: boolean }, effortRef: { value: string | undefined }): void {
		if (typeof event.data?.newModel === 'string') { modelRef.value = resolveCopilotRouterModel(event.data.newModel, modelRef.fusionAuto); }
		if (typeof event.data?.reasoningEffort === 'string') { effortRef.value = event.data.reasoningEffort; }
	}

	private isCliToolEvent(event: CliEventRaw): boolean {
		return (event.type === 'tool.call' || event.type === 'tool.result' || event.type === 'tool.execution_start') && !event.data?.parentToolCallId;
	}

	private buildCliUserTurn(event: CliContentEvent, turnNumber: number, cliSessionModel: string, isJetBrainsFile: boolean, jetBrainsModelHint: string | null, localTurnNumber: number, cliSessionEffort: string | undefined): ChatTurn {
		const contextRefs = this.createEmptyContextRefs();
		const userMessage = event.data.content;
		this.host.usageStats.analyzeContextReferences(userMessage, contextRefs);
		const turnModel = this.resolveCliTurnModel(event, cliSessionModel, isJetBrainsFile, jetBrainsModelHint, localTurnNumber);
		const turnEffort = typeof event.data?.reasoningEffort === 'string' ? event.data.reasoningEffort : cliSessionEffort;
		return {
			turnNumber, timestamp: event.timestamp ? new Date(event.timestamp).toISOString() : null,
			mode: isJetBrainsFile ? 'ask' : 'cli', userMessage, assistantResponse: '', model: turnModel,
			toolCalls: [], contextReferences: contextRefs, mcpTools: [],
			inputTokensEstimate: this.host.estimateTokensFromText(userMessage, turnModel),
			outputTokensEstimate: 0, thinkingTokensEstimate: 0, thinkingEffort: turnEffort
		};
	}

	private resolveCliTurnModel(event: CliEventRaw, cliSessionModel: string, isJetBrainsFile: boolean, jetBrainsModelHint: string | null, turnNumber: number): string {
		if (!isJetBrainsFile) { return event.model || event.data?.model || cliSessionModel; }
		if (turnNumber !== 1) { return '?'; }
		return jetBrainsModelHint && jetBrainsModelHint !== 'unknown' ? `${jetBrainsModelHint}?` : '?';
	}

	private updateCliAssistantTurn(event: CliContentEvent, turns: ChatTurn[], cliSessionModel: string, subAgentOutputTokenMap: Map<string, number>): void {
		if (event.data.parentToolCallId) {
			const prev = subAgentOutputTokenMap.get(event.data.parentToolCallId) ?? 0;
			subAgentOutputTokenMap.set(event.data.parentToolCallId, prev + this.host.estimateTokensFromText(event.data.content, cliSessionModel));
		} else if (turns.length > 0) {
			const lastTurn = turns[turns.length - 1];
			if (typeof event.data.model === 'string') { lastTurn.model = event.data.model; }
			lastTurn.assistantResponse += event.data.content;
			lastTurn.outputTokensEstimate = this.host.estimateTokensFromText(lastTurn.assistantResponse, lastTurn.model || cliSessionModel);
		}
	}

	private addCliToolCall(event: CliEventRaw, lastTurn: ChatTurn, isJetBrainsFile: boolean): void {
		const CLI_SUB_AGENT_TOOLS = new Set(['task', 'read_agent', 'write_agent', 'list_agents']);
		const toolName = event.data?.toolName || event.toolName || 'unknown';
		const isSubAgent = CLI_SUB_AGENT_TOOLS.has(toolName);
		if (isJetBrainsFile && event.type === 'tool.execution_start') { lastTurn.mode = 'agent'; }
		if (this.host.usageStats.isMcpTool(toolName)) {
			lastTurn.mcpTools.push({ server: this.host.usageStats.extractMcpServerName(toolName), tool: toolName });
		} else if (isSubAgent) {
			this.addSubAgentToolCall(event, lastTurn, toolName);
		} else {
			this.addRegularToolCall(event, lastTurn, toolName);
		}
	}

	private addSubAgentToolCall(event: CliEventRaw, lastTurn: ChatTurn, toolName: string): void {
		const entry: CliToolCall = { toolName, arguments: event.data?.arguments ? JSON.stringify(event.data.arguments) : undefined, result: undefined, isSubAgent: true };
		if (event.data?.toolCallId) { entry._callId = event.data.toolCallId; }
		lastTurn.toolCalls.push(entry);
	}

	private addRegularToolCall(event: CliEventRaw, lastTurn: ChatTurn, toolName: string): void {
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

	private attachSubAgentTokens(turns: ChatTurn[], subAgentOutputTokenMap: Map<string, number>, cliSessionModel: string): void {
		if (subAgentOutputTokenMap.size === 0) { return; }
		for (const turn of turns) {
			for (const tc of turn.toolCalls as CliToolCall[]) {
				if (!tc.isSubAgent || !tc._callId) { continue; }
				const outputTokens = subAgentOutputTokenMap.get(tc._callId) ?? 0;
				const inputTokens = this.computeSubAgentInputTokens(tc, cliSessionModel);
				if (outputTokens > 0 || inputTokens > 0) { tc.subAgentTokens = { input: inputTokens, output: outputTokens }; }
			}
		}
	}

	private computeSubAgentInputTokens(tc: ViewerToolCall, model: string): number {
		if (!tc.arguments) { return 0; }
		try {
			const args = JSON.parse(tc.arguments);
			const prompt = typeof args?.prompt === 'string' ? args.prompt : tc.arguments;
			return this.host.estimateTokensFromText(prompt, model);
		} catch { return this.host.estimateTokensFromText(tc.arguments, model); }
	}

	createEmptyContextRefs(): ContextReferenceUsage {
		return _createEmptyContextRefs();
	}
}

/**
 * A coordinator's child list with its project record's children added: children the hierarchy
 * scan already found keep their entries, the rest are appended, newest activity first.
 */
function mergeProjectChildren(details: SessionFileDetails, record: CopilotProjectRecord): Pick<SessionFileDetails, 'childInfo' | 'totalChildCount'> {
	const children = [...(details.childInfo ?? [])];
	const known = new Set(children.map(c => c.uuid));
	for (const child of record.children) {
		if (known.has(child.sessionId)) { continue; }
		known.add(child.sessionId);
		children.push({
			uuid: child.sessionId,
			name: child.title || child.sessionId,
			...(child.sessionFile ? { sessionFile: child.sessionFile } : {}),
			...(child.lastActivity ? { lastActivity: child.lastActivity } : {}),
		});
	}
	children.sort((a, b) => compareTimestampsNewestFirst(a.lastActivity, b.lastActivity));
	return { childInfo: children, totalChildCount: Math.max(details.totalChildCount ?? 0, children.length) };
}
