/**
 * Assembles the Diagnostics view's payload (`window.__INITIAL_DIAGNOSTICS__`) from
 * inputs the host has already gathered.
 *
 * This is the one place that payload is built: the VS Code extension and the desktop
 * app both call {@link buildDiagnosticsViewData}. They differ only in how they gather
 * the inputs (the extension reads VS Code state, the desktop app reads the CLI's
 * session walk) and in host settings. A field the host cannot produce is passed as its
 * explicit "not available in this host" value (see {@link DiagnosticsViewInputs}), never
 * left out, so the view always reads the same shape (see #2304, #2316, #2418).
 *
 * The pure helpers the hosts used to carry copies of live here too:
 * {@link buildSessionFolderData}, {@link buildCacheInfo}.
 *
 * No `vscode`, no filesystem, no caching.
 */
import * as path from 'path';
import type { IEcosystemAdapter } from './ecosystemAdapter';
import { getEcosystemDisplayName } from './ecosystemAdapter';
import { getEditorNameFromRoot } from './workspaceHelpers';
import type { UsageAnalysisStats } from './types';
import { getSkippedSessionFiles } from './utils/safeFileRead';
import type { SkippedSessionFile } from './utils/safeFileRead';

/** One row of the Diagnostics "session folders" table. */
export interface SessionFolderEntry {
	dir: string;
	count: number;
	editorName: string;
}

/** The cache summary cards on the Diagnostics Cache tab. */
export interface DiagnosticsCacheInfo {
	size: number;
	sizeInMB: number;
	lastUpdated: string | null;
	location: string;
	storagePath: string | null;
}

export type DiagnosticsToolCallStats = UsageAnalysisStats['last30Days']['toolCalls'];

/** Host inputs for {@link buildSessionFolderData}. */
export interface SessionFolderDeps {
	/** The adapter that owns a session path, or null for plain VS Code Copilot Chat files. */
	findEcosystem: (sessionFile: string) => IEcosystemAdapter | null;
	/** The user's home directory; Copilot CLI session-state folders are collapsed to one row. */
	homeDir: string;
}

/**
 * Groups session files by the editor root folder that holds them and the editor each
 * file belongs to, counting files per (folder, editor) pair.
 *
 * Several editors can share one root folder (Claude Code and Claude Desktop both write
 * to `~/.claude/projects`; the Vibe CLI and Vibe Desktop share one session tree; Copilot
 * CLI, Copilot App and MS Scout share `~/.copilot`). Such a folder gets one row per
 * editor rather than one row named after whichever file happened to come last (#2873).
 */
export function buildSessionFolderData(sessionFiles: string[], deps: SessionFolderDeps): SessionFolderEntry[] {
	const rows = new Map<string, SessionFolderEntry>();
	const add = (dir: string, editorName: string): void => {
		const key = `${dir}\u0000${editorName}`;
		const row = rows.get(key);
		if (row) { row.count++; } else { rows.set(key, { dir, count: 1, editorName }); }
	};
	const copilotSessionStateDir = path.join(deps.homeDir, '.copilot', 'session-state');
	for (const file of sessionFiles) {
		const eco = deps.findEcosystem(file);
		if (eco) {
			add(eco.getEditorRoot(file), getEcosystemDisplayName(eco, file));
			continue;
		}
		const parts = file.split(/[\\/]/);
		const userIdx = parts.findIndex(p => p.toLowerCase() === 'user');
		let editorRoot = userIdx > 0
			? path.join(...parts.slice(0, Math.min(parts.length, userIdx + 2)))
			: path.dirname(file);
		if (editorRoot.startsWith(copilotSessionStateDir) && editorRoot !== copilotSessionStateDir) {
			editorRoot = copilotSessionStateDir;
		}
		add(editorRoot, getEditorNameFromRoot(editorRoot));
	}
	return Array.from(rows.values());
}

/** Cache summary: `lastUpdated` is only reported when the cache holds entries. */
export function buildCacheInfo(entries: number, sizeInMB: number, location: string, storagePath: string | null, now = new Date()): DiagnosticsCacheInfo {
	return {
		size: entries,
		sizeInMB,
		lastUpdated: entries > 0 ? now.toISOString() : null,
		location,
		storagePath,
	};
}

/** Last-30-days tool-call totals, or null without stats. */
export function diagnosticsToolCallStats(stats: UsageAnalysisStats | null | undefined): DiagnosticsToolCallStats | null {
	return stats?.last30Days?.toolCalls ?? null;
}

/** Last-30-days skill invocation totals, or null without stats. */
export function diagnosticsSkillCallStats(stats: UsageAnalysisStats | null | undefined): UsageAnalysisStats['last30Days']['skillCalls'] | null {
	return stats?.last30Days?.skillCalls ?? null;
}

/** Skill name -> description from the curation analysis' discovered skills. */
export function skillDescriptionsFromStats(stats: UsageAnalysisStats | null | undefined): Record<string, string> {
	const descriptions: Record<string, string> = {};
	for (const t of stats?.curationAnalysis?.availableTools ?? []) {
		if (t.source === 'skill' && t.description) { descriptions[t.name] = t.description; }
	}
	return descriptions;
}

/**
 * Everything a host passes to {@link buildDiagnosticsViewData}. Fields marked "host
 * state" exist only where the host has the state; other hosts pass the documented
 * empty value.
 */
export interface DiagnosticsViewInputs {
	report: string;
	sessionFiles: { file: string; size: number; modified: string }[];
	detailedSessionFiles: unknown[];
	sessionFolders: SessionFolderEntry[];
	cacheInfo: DiagnosticsCacheInfo;
	/** Host state: Azure backend sync info. null where no backend exists (the desktop app). */
	backendStorageInfo: unknown | null;
	backendConfigured: boolean;
	isDebugMode: boolean;
	/** Host state: VS Code globalState counters. Other hosts pass zero/false/''. */
	globalStateCounters: {
		openCount: number;
		unknownMcpOpenCount: number;
		fluencyBannerDismissed: boolean;
		unknownMcpDismissedVersion: string;
		efficiencyTabBannerDismissed?: boolean;
	};
	displaySettings: { showTokens: unknown; showCost: unknown; monthlyBudget: number };
	/** Host state: Copilot quota from the signed-in GitHub account. null elsewhere. */
	quotaEntitlements: unknown | null;
	/** Host state: per-account budgets. Empty list elsewhere. */
	accountBudgets: unknown[];
	/**
	 * Session files skipped for being over the size cap. Defaults to what the shared readers
	 * recorded in this process. Local Diagnostics only: paths are private, never upload them.
	 */
	skippedSessionFiles?: SkippedSessionFile[];
}

export interface DiagnosticsViewData {
	report: string;
	sessionFiles: DiagnosticsViewInputs['sessionFiles'];
	detailedSessionFiles: unknown[];
	sessionFolders: SessionFolderEntry[];
	cacheInfo: DiagnosticsCacheInfo;
	backendStorageInfo: unknown | null;
	backendConfigured: boolean;
	isDebugMode: boolean;
	globalStateCounters: DiagnosticsViewInputs['globalStateCounters'];
	displaySettings: DiagnosticsViewInputs['displaySettings'];
	quotaEntitlements: unknown | null;
	accountBudgets: unknown[];
	skippedSessionFiles: SkippedSessionFile[];
}

/** Every key {@link buildDiagnosticsViewData} emits; tests pin hosts against it. */
export const DIAGNOSTICS_VIEW_KEYS: ReadonlyArray<keyof DiagnosticsViewData> = [
	'report', 'sessionFiles', 'detailedSessionFiles', 'sessionFolders', 'cacheInfo',
	'backendStorageInfo', 'backendConfigured', 'isDebugMode', 'globalStateCounters',
	'displaySettings', 'quotaEntitlements', 'accountBudgets', 'skippedSessionFiles',
];

export function buildDiagnosticsViewData(inputs: DiagnosticsViewInputs): DiagnosticsViewData {
	return {
		report: inputs.report,
		sessionFiles: inputs.sessionFiles,
		detailedSessionFiles: inputs.detailedSessionFiles,
		sessionFolders: inputs.sessionFolders,
		cacheInfo: inputs.cacheInfo,
		backendStorageInfo: inputs.backendStorageInfo,
		backendConfigured: inputs.backendConfigured,
		isDebugMode: inputs.isDebugMode,
		globalStateCounters: inputs.globalStateCounters,
		displaySettings: inputs.displaySettings,
		quotaEntitlements: inputs.quotaEntitlements,
		accountBudgets: inputs.accountBudgets,
		skippedSessionFiles: inputs.skippedSessionFiles ?? getSkippedSessionFiles(),
	};
}

/**
 * The usage fields `diagnostics --json` has always carried. The Diagnostics webview no longer
 * reads them (Usage and Efficiency show this data now), so only the CLI adds them, which keeps
 * its JSON output stable for scripts.
 */
export function buildDiagnosticsCliUsageFields(usageStats: UsageAnalysisStats | null | undefined, toolFamilies: unknown[]) {
	return {
		toolCallStats: diagnosticsToolCallStats(usageStats),
		skillCallStats: diagnosticsSkillCallStats(usageStats),
		skillCallsByEditor: null,
		skillDescriptions: skillDescriptionsFromStats(usageStats),
		toolFamilies,
	};
}

/** Host inputs for {@link buildDiagnosticDataLoadedMessage}. */
export interface DiagnosticDataLoadedInputs {
	report: string;
	sessionFiles: DiagnosticsViewInputs['sessionFiles'];
	sessionFolders: SessionFolderEntry[];
	candidatePaths: unknown[];
	backendStorageInfo: unknown | null;
	githubAuth: unknown;
	accountBudgets: unknown[];
	quotaEntitlements: unknown | null;
	otelComparison: unknown | null;
	skippedSessionFiles?: SkippedSessionFile[];
}

/**
 * The `diagnosticDataLoaded` message a host posts once the slow Diagnostics data is ready
 * (the follow-up to the initial payload).
 */
export function buildDiagnosticDataLoadedMessage(inputs: DiagnosticDataLoadedInputs) {
	return {
		command: 'diagnosticDataLoaded' as const,
		report: inputs.report,
		sessionFiles: inputs.sessionFiles,
		sessionFolders: inputs.sessionFolders,
		candidatePaths: inputs.candidatePaths,
		backendStorageInfo: inputs.backendStorageInfo,
		githubAuth: inputs.githubAuth,
		accountBudgets: inputs.accountBudgets,
		// Carried with the list so the webview takes its full quota-card refresh path if a direct update was missed.
		quotaEntitlements: inputs.quotaEntitlements,
		otelComparison: inputs.otelComparison,
		// Read after the scan this message follows, so it is complete (the initial payload may predate it).
		skippedSessionFiles: inputs.skippedSessionFiles ?? getSkippedSessionFiles(),
	};
}
