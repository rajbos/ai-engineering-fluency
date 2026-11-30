/**
 * Extracted from usageAnalysis.ts (behaviour-preserving split).
 */
import * as fs from 'fs';
import type { SessionUsageAnalysis, AgentTypeUsage, LanguageUsage } from './types';
import { applyDelta, isJsonlContent, isUuidPointerFile } from './tokenEstimation';
import { APPLY_PATCH_TOOLS, applyPatchText, countApplyPatchLines } from './editScopeFromToolCall';
import { DeltaSessionState, ResponseItemRaw, SessionRequestRaw, UsageAnalysisDeps, isParsedSessionJson } from './usageAnalysisTypes';
import { deriveConversationPatterns } from './contextReferences';

/** Timing metrics extracted from a single request */
export interface TimingMetrics {
	timestamp: number | undefined;
	timings: { firstProgress?: number; totalElapsed?: number } | undefined;
	waitTime: number | undefined;
}

/** Agent type classification extracted from a single request */
export interface AgentMetrics {
	agentType: 'editsAgent' | 'defaultAgent' | 'workspaceAgent' | 'other' | null;
}

/** Edit and codeblock metrics extracted from a single request */
export interface EditMetrics {
	editedFilePaths: string[];
	codeBlocks: number;
	applies: number;
	linesAdded: number;
	linesRemoved: number;
	languageUsage: LanguageUsage;
}

export function normalizeExtension(filePath: string): string {
	const name = filePath.split('/').pop()?.split('\\').pop() ?? '';
	const dotIdx = name.lastIndexOf('.');
	if (dotIdx <= 0) {
		return name.toLowerCase() || 'unknown';
	}
	return name.slice(dotIdx + 1).toLowerCase();
}

/**
 * Extract timing-related metrics (timestamp, timings, wait time) from a request.
 */
export function extractTimingMetrics(req: SessionRequestRaw): TimingMetrics {
	return {
		timestamp: req.timestamp,
		timings: req.result?.timings,
		waitTime: req.timeSpentWaiting,
	};
}

/**
 * Extract agent type classification from a request.
 * Returns null agentType when no agent id is present.
 */
export function extractAgentMetrics(req: SessionRequestRaw): AgentMetrics {
	if (!req.agent?.id) {
		return { agentType: null };
	}
	const agentId = req.agent.id;
	if (agentId.includes('edit')) {
		return { agentType: 'editsAgent' };
	} else if (agentId.includes('default')) {
		return { agentType: 'defaultAgent' };
	} else if (agentId.includes('workspace')) {
		return { agentType: 'workspaceAgent' };
	}
	return { agentType: 'other' };
}

// --- extractEditMetrics helpers ---

/** Accumulator for edit metrics collection across response items. */
export type EemAcc = EditMetrics;

/** Process one edit object: count line additions/removals and accumulate per-language stats. */
export function _eemCountLineChanges(edit: unknown, ext: string, acc: EemAcc): void {
	if (!edit || typeof edit !== 'object') { return; }
	const editObj = edit as { text?: unknown; range?: { startLineNumber?: number; endLineNumber?: number } };
	if (typeof editObj.text === 'string' && editObj.text) {
		const added = (editObj.text.match(/\n/g) ?? []).length + (editObj.text.endsWith('\n') ? 0 : 1);
		acc.linesAdded += added;
		if (!acc.languageUsage[ext]) { acc.languageUsage[ext] = { linesAdded: 0, linesRemoved: 0 }; }
		acc.languageUsage[ext].linesAdded += added;
	}
	if (editObj.range && typeof editObj.range.startLineNumber === 'number' && typeof editObj.range.endLineNumber === 'number') {
		const removed = Math.max(0, editObj.range.endLineNumber - editObj.range.startLineNumber);
		acc.linesRemoved += removed;
		if (!acc.languageUsage[ext]) { acc.languageUsage[ext] = { linesAdded: 0, linesRemoved: 0 }; }
		acc.languageUsage[ext].linesRemoved += removed;
	}
}

/** Process all edit groups within a textEditGroup response item. */
export function _eemProcessEditGroups(edits: unknown[], ext: string, acc: EemAcc): void {
	for (const editGroup of edits) {
		if (!Array.isArray(editGroup)) { continue; }
		for (const edit of editGroup as unknown[]) {
			_eemCountLineChanges(edit, ext, acc);
		}
	}
}

/** Process a textEditGroup response item, accumulating file paths and line change counts. */
export function _eemProcessTextEditGroup(respRaw: ResponseItemRaw, acc: EemAcc): void {
	if (!respRaw.uri) { return; }
	const filePath = respRaw.uri.path || JSON.stringify(respRaw.uri);
	acc.editedFilePaths.push(filePath);
	const ext = normalizeExtension(filePath);
	const respRawAny = respRaw as unknown as { edits?: unknown };
	if (!Array.isArray(respRawAny.edits)) { return; }
	_eemProcessEditGroups(respRawAny.edits, ext, acc);
}

/**
 * Extract edited file paths and codeblock/apply counts from a request's response items.
 */
export function extractEditMetrics(req: SessionRequestRaw): EditMetrics {
	const acc: EemAcc = { editedFilePaths: [], codeBlocks: 0, applies: 0, linesAdded: 0, linesRemoved: 0, languageUsage: {} };
	if (!req.response || !Array.isArray(req.response)) { return acc; }
	for (const respRaw of req.response as ResponseItemRaw[]) {
		if (!respRaw) { continue; }
		if (respRaw.kind === 'textEditGroup') { _eemProcessTextEditGroup(respRaw, acc); }
		if (respRaw.kind === 'codeblockUri') {
			acc.codeBlocks++;
			if (respRaw.isEdit === true) { acc.applies++; }
		}
	}
	return acc;
}

/** Merge language usage stats from source into target, initialising missing entries. */
export function _mergeLanguageUsage(target: LanguageUsage, source: LanguageUsage): void {
	for (const [ext, usage] of Object.entries(source)) {
		if (!target[ext]) { target[ext] = { linesAdded: 0, linesRemoved: 0 }; }
		target[ext].linesAdded += usage.linesAdded;
		target[ext].linesRemoved += usage.linesRemoved;
	}
}

/** Accumulate timing-related data (timestamps, timing details, wait times, active intervals) for one request. */
export function _accumulateRequestTiming(
	timing: TimingMetrics,
	timestamps: number[],
	timingsData: { firstProgress?: number; totalElapsed?: number }[],
	waitTimes: number[],
	activeIntervals: { start: number; end: number }[]
): void {
	if (timing.timestamp !== undefined) { timestamps.push(timing.timestamp); }
	if (timing.timings) { timingsData.push(timing.timings); }
	if (timing.waitTime !== undefined) { waitTimes.push(timing.waitTime); }
	if (timing.timestamp !== undefined && timing.timings?.totalElapsed !== undefined) {
		activeIntervals.push({ start: timing.timestamp, end: timing.timestamp + timing.timings.totalElapsed });
	}
}

/**
 * Process a list of session requests, accumulating enhanced metrics in-place.
 * Mutates editedFiles, timestamps, timingsData, waitTimes, activeIntervals and agentCounts.
 * Returns the total applies and total code blocks counted.
 */
export function processRequestsForEnhancedMetrics(
	requests: SessionRequestRaw[],
	agentCounts: AgentTypeUsage,
	editedFiles: Set<string>,
	timestamps: number[],
	timingsData: { firstProgress?: number; totalElapsed?: number }[],
	waitTimes: number[],
	activeIntervals: { start: number; end: number }[]
): { totalApplies: number; totalCodeBlocks: number; totalLinesAdded: number; totalLinesRemoved: number; languageUsage: LanguageUsage } {
	let totalApplies = 0;
	let totalCodeBlocks = 0;
	let totalLinesAdded = 0;
	let totalLinesRemoved = 0;
	const languageUsage: LanguageUsage = {};
	for (const requestRaw of requests) {
		if (!requestRaw) { continue; }

		_accumulateRequestTiming(extractTimingMetrics(requestRaw), timestamps, timingsData, waitTimes, activeIntervals);

		const agent = extractAgentMetrics(requestRaw);
		if (agent.agentType !== null) {
			agentCounts[agent.agentType]++;
		}

		const edits = extractEditMetrics(requestRaw);
		for (const filePath of edits.editedFilePaths) { editedFiles.add(filePath); }
		totalCodeBlocks += edits.codeBlocks;
		totalApplies += edits.applies;
		totalLinesAdded += edits.linesAdded;
		totalLinesRemoved += edits.linesRemoved;
		_mergeLanguageUsage(languageUsage, edits.languageUsage);
	}
	return { totalApplies, totalCodeBlocks, totalLinesAdded, totalLinesRemoved, languageUsage };
}

// --- processDeltaSessionAnalysis helpers ---

export type TemState = {
	totalApplies: number; totalCodeBlocks: number; totalLinesAdded: number; totalLinesRemoved: number;
	allLanguageUsage: LanguageUsage; editedFiles: Set<string>; timestamps: number[];
	timingsData: { firstProgress?: number; totalElapsed?: number }[]; waitTimes: number[];
	activeIntervals: { start: number; end: number }[];
	agentCounts: { editsAgent: number; defaultAgent: number; workspaceAgent: number; other: number };
};

/**
 * Merge overlapping/adjacent [start, end] intervals and sum their combined length.
 * Used to compute "active" time (interactive use + tool/agent wait) while excluding
 * idle gaps between an agent's response and the next user message.
 */
export function mergeIntervalsAndSumMs(intervals: { start: number; end: number }[]): number {
	if (intervals.length === 0) { return 0; }
	const sorted = [...intervals].sort((a, b) => a.start - b.start);
	let totalMs = 0;
	let curStart = sorted[0].start;
	let curEnd = sorted[0].end;
	for (let i = 1; i < sorted.length; i++) {
		const { start, end } = sorted[i];
		if (start <= curEnd) {
			// Overlapping or contiguous: extend the current merged window.
			curEnd = Math.max(curEnd, end);
		} else {
			totalMs += curEnd - curStart;
			curStart = start;
			curEnd = end;
		}
	}
	totalMs += curEnd - curStart;
	return totalMs;
}

export function _temMergeLocUsage(dest: LanguageUsage, src: LanguageUsage): void {
	for (const [ext, usage] of Object.entries(src)) {
		if (!dest[ext]) { dest[ext] = { linesAdded: 0, linesRemoved: 0 }; }
		dest[ext].linesAdded += usage.linesAdded;
		dest[ext].linesRemoved += usage.linesRemoved;
	}
}

export function _temProcessDeltaJsonl(lines: string[], state: TemState): void {
	let isDeltaBased = false;
	if (lines.length > 0) {
		try { const fl = JSON.parse(lines[0]); if (fl && typeof fl.kind === 'number') { isDeltaBased = true; } } catch { /* not delta */ }
	}
	if (!isDeltaBased) { return; }
	let sessionState: DeltaSessionState = {};
	for (const line of lines) {
		try { sessionState = applyDelta(sessionState, JSON.parse(line)) as DeltaSessionState; } catch { /* skip */ }
	}
	if (sessionState.creationDate !== undefined) { state.timestamps.push(sessionState.creationDate); }
	if (sessionState.lastMessageDate !== undefined) { state.timestamps.push(sessionState.lastMessageDate); }
	const result = processRequestsForEnhancedMetrics((sessionState.requests || []) as SessionRequestRaw[], state.agentCounts, state.editedFiles, state.timestamps, state.timingsData, state.waitTimes, state.activeIntervals);
	state.totalApplies = result.totalApplies; state.totalCodeBlocks = result.totalCodeBlocks;
	state.totalLinesAdded = result.totalLinesAdded; state.totalLinesRemoved = result.totalLinesRemoved;
	_temMergeLocUsage(state.allLanguageUsage, result.languageUsage);
}

export function _temProcessJsonFile(deps: Pick<UsageAnalysisDeps, 'warn'>, sessionFile: string, parsed: unknown, state: TemState): boolean {
	if (!isParsedSessionJson(parsed)) { deps.warn(`Unexpected session format in ${sessionFile}`); return false; }
	if (parsed.creationDate) { state.timestamps.push(parsed.creationDate); }
	if (parsed.lastMessageDate) { state.timestamps.push(parsed.lastMessageDate); }
	const result = processRequestsForEnhancedMetrics((parsed.requests ?? []) as SessionRequestRaw[], state.agentCounts, state.editedFiles, state.timestamps, state.timingsData, state.waitTimes, state.activeIntervals);
	state.totalApplies = result.totalApplies; state.totalCodeBlocks = result.totalCodeBlocks;
	state.totalLinesAdded = result.totalLinesAdded; state.totalLinesRemoved = result.totalLinesRemoved;
	_temMergeLocUsage(state.allLanguageUsage, result.languageUsage);
	return true;
}

export function _temStoreResults(analysis: SessionUsageAnalysis, state: TemState): void {
	const editSessionCount = state.editedFiles.size > 0 ? 1 : 0;
	analysis.editScope = {
		singleFileEdits: state.editedFiles.size === 1 ? 1 : 0,
		multiFileEdits: state.editedFiles.size > 1 ? 1 : 0,
		totalEditedFiles: state.editedFiles.size,
		avgFilesPerSession: editSessionCount > 0 ? state.editedFiles.size / editSessionCount : 0,
		linesAdded: state.totalLinesAdded,
		linesRemoved: state.totalLinesRemoved,
		...(Object.keys(state.allLanguageUsage).length > 0 ? { languageUsage: state.allLanguageUsage } : {}),
	};
	analysis.applyUsage = {
		totalApplies: state.totalApplies, totalCodeBlocks: state.totalCodeBlocks,
		applyRate: state.totalCodeBlocks > 0 ? (state.totalApplies / state.totalCodeBlocks) * 100 : 0
	};
	// First activity start to last activity END: the last request's elapsed time is part of the session.
	const startMs = [...state.timestamps, ...state.activeIntervals.map(i => i.start)];
	const endMs = [...state.timestamps, ...state.activeIntervals.map(i => i.end)];
	const wallClockMs = startMs.length > 0 ? Math.max(...endMs) - Math.min(...startMs) : 0;
	const avgFirstProgressMs = state.timingsData.length > 0 ? state.timingsData.reduce((s, t) => s + (t.firstProgress || 0), 0) / state.timingsData.length : 0;
	const avgTotalElapsedMs = state.timingsData.length > 0 ? state.timingsData.reduce((s, t) => s + (t.totalElapsed || 0), 0) / state.timingsData.length : 0;
	const avgWaitTimeMs = state.waitTimes.length > 0 ? state.waitTimes.reduce((s, w) => s + w, 0) / state.waitTimes.length : 0;
	// Merged intervals lie inside [first start, last end], so active <= duration by construction.
	const activeDurationMs = mergeIntervalsAndSumMs(state.activeIntervals);
	const totalDurationMs = Math.max(wallClockMs, activeDurationMs);
	analysis.sessionDuration = { totalDurationMs, avgDurationMs: totalDurationMs, avgFirstProgressMs, avgTotalElapsedMs, avgWaitTimeMs, activeDurationMs };
	deriveConversationPatterns(analysis);
	analysis.agentTypes = state.agentCounts;
}

export function _temCountLines(text: string): number {
	return text.length > 0 ? (text.match(/\n/g) ?? []).length + (text.endsWith('\n') ? 0 : 1) : 0;
}

/** Lines one pending CLI edit/create/apply_patch call changed in one file. */
export type TemPendingEdit = { filePath: string; added: number; removed: number };
/** The fields of a CLI `tool.execution_start` event the LOC trackers read. */
export type TemToolStartEvent = { data?: { toolName?: unknown; toolCallId?: unknown; arguments?: unknown } };

export function _temHandleExecutionStart(
	event: any,
	pendingEdits: Map<string, TemPendingEdit[]>
): void {
	if (!_temTrackApplyPatchStart(event, pendingEdits)) { _temTrackEditOrCreateStart(event, pendingEdits); }
}

/** Records the per-file counts of an `apply_patch` start; returns false when the event is not one. */
export function _temTrackApplyPatchStart(event: TemToolStartEvent, pendingEdits: Map<string, TemPendingEdit[]>): boolean {
	const toolName: unknown = event.data?.toolName;
	const toolCallId: unknown = event.data?.toolCallId;
	if (typeof toolCallId !== 'string' || typeof toolName !== 'string' || !APPLY_PATCH_TOOLS.has(toolName.toLowerCase())) { return false; }
	// `arguments` is the patch string; keep only per-file counts, never the text.
	const files = countApplyPatchLines(applyPatchText(event.data?.arguments));
	// Like edit/create, a section without a path is skipped.
	pendingEdits.set(toolCallId, files.flatMap(f => (f.filePath ? [{ filePath: f.filePath, added: f.linesAdded, removed: f.linesRemoved }] : [])));
	return true;
}

/** Tool arguments as an object; a string (apply_patch) or missing value reads as empty. */
export function _temArgsRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

export function _temTrackEditOrCreateStart(event: TemToolStartEvent, pendingEdits: Map<string, TemPendingEdit[]>): void {
	const toolName: unknown = event.data?.toolName;
	const args = _temArgsRecord(event.data?.arguments);
	const toolCallId: unknown = event.data?.toolCallId;
	const filePath: unknown = args.path;
	if (typeof filePath !== 'string' || !filePath || typeof toolCallId !== 'string') { return; }
	if (toolName !== 'edit' && toolName !== 'create') { return; }
	const rawNew = toolName === 'edit' ? args.new_str : args.file_text;
	const rawOld = toolName === 'edit' ? args.old_str : undefined;
	const newText = typeof rawNew === 'string' ? rawNew : '';
	const oldText = typeof rawOld === 'string' ? rawOld : '';
	pendingEdits.set(toolCallId, [{ filePath, added: _temCountLines(newText), removed: _temCountLines(oldText) }]);
}

export function _temHandleExecutionComplete(
	event: any,
	pendingEdits: Map<string, TemPendingEdit[]>,
	state: TemState
): void {
	if (event.data?.success !== true) { return; }
	const toolCallId: unknown = event.data?.toolCallId;
	if (typeof toolCallId !== 'string') { return; }
	const pending = pendingEdits.get(toolCallId);
	if (!pending) { return; }
	pendingEdits.delete(toolCallId);
	for (const edit of pending) {
		state.totalLinesAdded += edit.added;
		state.totalLinesRemoved += edit.removed;
		state.editedFiles.add(edit.filePath);
		const ext = normalizeExtension(edit.filePath);
		if (!state.allLanguageUsage[ext]) { state.allLanguageUsage[ext] = { linesAdded: 0, linesRemoved: 0 }; }
		state.allLanguageUsage[ext].linesAdded += edit.added;
		state.allLanguageUsage[ext].linesRemoved += edit.removed;
	}
}

export function _temProcessNonDeltaJsonlEdits(lines: string[], state: TemState): void {
	const pendingEdits = new Map<string, TemPendingEdit[]>();
	for (const line of lines) {
		try {
			const event = JSON.parse(line);
			if (event.type === 'tool.execution_start') {
				_temHandleExecutionStart(event, pendingEdits);
			} else if (event.type === 'tool.execution_complete') {
				_temHandleExecutionComplete(event, pendingEdits, state);
			}
		} catch { /* skip malformed lines */ }
	}
}

/**
 * Track enhanced metrics from session files:
 * - Edit scope (single vs multi-file edits)
 * - Apply button usage (codeblockUri with isEdit flag)
 * - Session duration data
 * - Conversation patterns (multi-turn sessions)
 * - Agent type usage
 */
export async function trackEnhancedMetrics(deps: Pick<UsageAnalysisDeps, 'warn'>, sessionFile: string, analysis: SessionUsageAnalysis, preloadedContent?: string, preloadedParsedJson?: unknown): Promise<void> {
	try {
		const fileContent = preloadedContent ?? await fs.promises.readFile(sessionFile, 'utf8');
		if (isUuidPointerFile(fileContent)) { return; }
		const isJsonl = sessionFile.endsWith('.jsonl') || isJsonlContent(fileContent);
		const state: TemState = {
			totalApplies: 0, totalCodeBlocks: 0, totalLinesAdded: 0, totalLinesRemoved: 0,
			allLanguageUsage: {}, editedFiles: new Set<string>(), timestamps: [], timingsData: [], waitTimes: [],
			activeIntervals: [],
			agentCounts: { editsAgent: 0, defaultAgent: 0, workspaceAgent: 0, other: 0 },
		};
		if (isJsonl) {
			const lines = fileContent.trim().split('\n').filter((l: string) => l.trim());
			_temProcessDeltaJsonl(lines, state);
			if (!_asuIsDeltaBased(lines)) {
				// Non-delta JSONL (Copilot CLI format): extract LOC from edit/create tool calls.
				// Match execution_start to execution_complete by toolCallId so only successful edits count.
				_temProcessNonDeltaJsonlEdits(lines, state);
			}
		} else {
			const parsed = preloadedParsedJson !== undefined ? preloadedParsedJson : JSON.parse(fileContent);
			if (!_temProcessJsonFile(deps, sessionFile, parsed, state)) { return; }
		}
		_temStoreResults(analysis, state);
	} catch (error) {
		deps.warn(`Error tracking enhanced metrics from ${sessionFile}: ${error}`);
	}
}

/** Check if the first JSONL line indicates a delta-based VS Code incremental format. */
export function _asuIsDeltaBased(lines: string[]): boolean {
	if (lines.length === 0) { return false; }
	try {
		const first = JSON.parse(lines[0]);
		return first && typeof first.kind === 'number';
	} catch { return false; }
}
