/**
 * Reads one session file into the turns the Session Log Viewer shows, for the Copilot Chat, Copilot CLI
 * and delta-based formats. Other ecosystems build their turns in their own adapter.
 */
import * as fs from 'fs';
import { getPricingSourceForEditor } from '../../../src/chartDataBuilder';
import { getEcosystemDisplayName, type IEcosystemAdapter } from '../../../src/ecosystemAdapter';
import { lifetimeActiveDays } from '../../../src/sessionWindowSlice';
import { extractCopilotCliSessionId } from '../../../src/copilotCliOtel';
import type { CopilotAppDataAccess } from '../copilotAppData';
import type { MistralVibeDataAccess } from '../../../src/mistralvibe';
import { compareTimestampsNewestFirst, extractVibeUnifiedSessionId } from '../../../src/vibeProjects';
import { extractClaudeCodeSessionId, type ClaudeCodeProjectsAccess } from '../../../src/claudeCodeProjects';
import { enrichClaudeCodeSessionHierarchy } from '../analysis/sessionHierarchy';
import { analyzeHydraFusionSession, type HydraFusionSummary } from '../../../src/hydrafusion';
import {
	attachEstimatedTurnCosts,
	createEmptyContextRefs as _createEmptyContextRefs,
} from '../../../src/tokenEstimation';
import { _asuIsDeltaBased } from '../../../src/enhancedMetrics';
import { buildCliJsonlTurns, buildDeltaJsonlTurns, buildJsonSessionTurns, type SessionLogTurnDeps } from '../../../src/sessionLogTurns';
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
	readonly usageStats: Pick<UsageStatsService, 'extractMcpServerName'>;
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

	/** What the shared turn builders (src/sessionLogTurns.ts) need from the host. */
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
					const cliResult = buildCliJsonlTurns(lines, sessionFile, fileContent, this.turnDeps);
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
		const editorName = resolveEditorName(details, eco, sessionFile);
		const actualTokens = ecoActualTokens ?? sessionCache?.actualTokens ?? 0;
		attachEstimatedTurnCosts(turns, this.host.modelPricing, getPricingSourceForEditor(editorName));
		return {
			file: details.file, title: details.title || null, editorSource: details.editorSource,
			editorName, size: details.size, modified: details.modified, interactions: details.interactions,
			contextReferences: details.contextReferences, firstInteraction: details.firstInteraction,
			lastInteraction: details.lastInteraction, turns, usageAnalysis, actualTokens,
			...buildEditorNoteField(editorName),
			...buildHierarchyFields(details),
			...this.buildProjectFields(details, sessionCache),
			...(extras.hydraFusion ? { hydraFusion: extras.hydraFusion } : {}),
			...this.buildLogDataCacheFields(sessionCache, extras.subAgentsStarted ?? countChildSubAgents(details)),
		};
	}

	/** The session's Project and its active days; empty for a session outside any Project. */
	private buildProjectFields(details: SessionFileDetails, sessionCache: SessionFileCache | null | undefined): Pick<SessionLogData, 'project' | 'activeDays'> {
		if (!details.project) { return {}; }
		// Adapter-built sessions (session-store.db#...) pass no cache here, so read it for the day count.
		const cache = sessionCache ?? this.host.getCachedSessionData(details.file) ?? {};
		return { project: details.project, activeDays: lifetimeActiveDays(cache) || undefined };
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

	createEmptyContextRefs(): ContextReferenceUsage {
		return _createEmptyContextRefs();
	}
}

function resolveEditorName(details: SessionFileDetails, eco: IEcosystemAdapter | null | undefined, sessionFile: string | undefined): string {
	if (details.editorName) { return details.editorName; }
	return eco && sessionFile ? getEcosystemDisplayName(eco, sessionFile) : details.editorSource;
}

/** The info panel for editors whose local data is incomplete; empty for every other editor. */
function buildEditorNoteField(editorName: string): Pick<SessionLogData, 'editorNote'> {
	if (editorName !== 'Grok Build' && editorName !== 'Cursor') { return {}; }
	return {
		editorNote: {
			items: [
				'Token counts reflect the context window size at the last request (contextTokensUsed), not cumulative per-turn billing.',
				'Output tokens are not stored locally — Cursor proxies all AI calls through its backend.',
				'Per-turn input/output token breakdown is unavailable (shown as 0).',
				'For accurate billing data, check the Cursor dashboard at cursor.com/settings.',
			],
		},
	};
}

/** The session's parent and child sessions, each present only when known. */
function buildHierarchyFields(details: SessionFileDetails): Pick<SessionLogData, 'parentInfo' | 'childInfo' | 'totalChildCount'> {
	return {
		...(details.parentInfo ? { parentInfo: details.parentInfo } : {}),
		...(details.childInfo ? { childInfo: details.childInfo, totalChildCount: details.totalChildCount } : {}),
	};
}

/**
 * The sub-agent count implied by the session's children; undefined when it has none.
 * A Claude Code project's children are side sessions, not sub-agents: never count them as such.
 */
function countChildSubAgents(details: SessionFileDetails): number | undefined {
	if (details.project?.source === 'claude-code') { return undefined; }
	return (details.totalChildCount ?? 0) > 0 ? details.totalChildCount : undefined;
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
