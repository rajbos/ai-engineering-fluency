/**
 * Period-merge helpers: fold one session's SessionUsageAnalysis into a UsageAnalysisPeriod.
 * Extracted from usageAnalysis.ts (behaviour-preserving).
 */
import { createLatencyHistogram, mergeLatencyHistogram } from './latencyHistogram';
import { addHydraFusionRollup, createEmptyHydraFusionRollup } from './hydrafusion';
import type { SessionUsageAnalysis, SessionDurationData, ModelUsage, UsageAnalysisPeriod, ModelPricing, SessionFileCache, LatencyHistogram, VendorSessionStats, VendorToolOutcomes, ModelEfficiencyUsage } from './types';
import { mergeAutonomyUsage } from './autonomy';
import { totalModeInteractions } from './surfaceProfile';
import { mergeAgentUsage } from './agentUsage';
import { TASK_CATEGORIES } from './taskClassification';
import { mergeTaskCategoryCost } from './taskCategoryCost';
import { mergeModelEfficiency, applyModelUsageToEfficiency } from './modelEfficiency';
import { mergeCorrectionCounts, summarizeCorrectionMoments } from './correctionDetection';
import { createEmptyCacheBreakagePeriodStats, mergeCacheBreakageIntoPeriod } from './cacheBreakage';


function _asuEnsureTaskCategoryMaps(period: UsageAnalysisPeriod): void {
	if (!period.taskCategoryPrimarySessions) {
		period.taskCategoryPrimarySessions = {};
	}
	if (!period.taskCategoryWeightedSessions) {
		period.taskCategoryWeightedSessions = {};
	}
}

function _muaMergeTaskCategories(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	_asuEnsureTaskCategoryMaps(period);
	const primary = analysis.taskClassification?.primaryCategory ?? 'Conversation';
	period.taskCategoryPrimarySessions![primary] = (period.taskCategoryPrimarySessions![primary] || 0) + 1;
	const shares = analysis.taskClassification?.categoryShares;
	for (const category of TASK_CATEGORIES) {
		const share = shares?.[category] ?? 0;
		if (share <= 0) { continue; }
		period.taskCategoryWeightedSessions![category] = (period.taskCategoryWeightedSessions![category] || 0) + share;
	}
}

type SessionModelSwitching = SessionUsageAnalysis['modelSwitching'];

/** Add unique model names from a tier list into the period's tracked list if not already present. */
function _muaMergeTierModels(period: UsageAnalysisPeriod, ms: SessionModelSwitching): void {
	for (const model of ms.tiers.standard) {
		if (!period.modelSwitching.standardModels.includes(model)) { period.modelSwitching.standardModels.push(model); }
	}
	for (const model of ms.tiers.premium) {
		if (!period.modelSwitching.premiumModels.includes(model)) { period.modelSwitching.premiumModels.push(model); }
	}
	for (const model of ms.tiers.unknown) {
		if (!period.modelSwitching.unknownModels.includes(model)) { period.modelSwitching.unknownModels.push(model); }
	}
}

function _muaMergeUniqueStrings(target: string[], values: string[] | undefined): void {
	for (const value of values ?? []) {
		if (!target.includes(value)) { target.push(value); }
	}
}

function _muaMergeCostModels(period: UsageAnalysisPeriod, ms: SessionModelSwitching): void {
	for (const model of (ms.costBuckets?.low ?? [])) {
		if (!period.modelSwitching.lowCostModels.includes(model)) { period.modelSwitching.lowCostModels.push(model); }
	}
	for (const model of (ms.costBuckets?.medium ?? [])) {
		if (!period.modelSwitching.mediumCostModels.includes(model)) { period.modelSwitching.mediumCostModels.push(model); }
	}
	for (const model of (ms.costBuckets?.high ?? [])) {
		if (!period.modelSwitching.highCostModels.includes(model)) { period.modelSwitching.highCostModels.push(model); }
	}
}

/** Recalculate aggregate model-switching statistics from the accumulated modelsPerSession array. */
function _muaUpdateModelSwitchingStats(period: UsageAnalysisPeriod): void {
	const counts = period.modelSwitching.modelsPerSession;
	if (counts.length === 0) { return; }
	period.modelSwitching.averageModelsPerSession = counts.reduce((a, b) => a + b, 0) / counts.length;
	period.modelSwitching.maxModelsPerSession = Math.max(...counts);
	period.modelSwitching.minModelsPerSession = Math.min(...counts);
	period.modelSwitching.switchingFrequency = (counts.filter(c => c > 1).length / counts.length) * 100;
}

/** Merge model switching statistics from analysis into period. */
function _muaMergeModelSwitching(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	if (!analysis.modelSwitching) {
		(analysis as { modelSwitching?: SessionModelSwitching }).modelSwitching = {
			uniqueModels: [], modelCount: 0, switchCount: 0,
			autoSessions: 0, foundryWindowsSessions: 0, unknownProviderSessions: 0,
			selectedModelExtensions: [], unknownProviderModels: [],
			tiers: { standard: [], premium: [], unknown: [] },
			hasMixedTiers: false, standardRequests: 0, premiumRequests: 0,
			unknownRequests: 0, totalRequests: 0,
			costBuckets: { low: [], medium: [], high: [], unknown: [] },
			hasMixedCosts: false, lowCostRequests: 0, mediumCostRequests: 0, highCostRequests: 0,
		};
	}
	if (analysis.modelSwitching.modelCount <= 0) { return; }
	const ms: SessionModelSwitching = analysis.modelSwitching;
	period.modelSwitching.totalSessions++;
	period.modelSwitching.modelsPerSession.push(ms.modelCount);
	_muaMergeTierModels(period, ms);
	_muaMergeCostModels(period, ms);
	period.modelSwitching.autoSessions += ms.autoSessions || 0;
	period.modelSwitching.foundryWindowsSessions += ms.foundryWindowsSessions || 0;
	period.modelSwitching.unknownProviderSessions += ms.unknownProviderSessions || 0;
	_muaMergeUniqueStrings(period.modelSwitching.selectedModelExtensions, ms.selectedModelExtensions);
	_muaMergeUniqueStrings(period.modelSwitching.unknownProviderModels, ms.unknownProviderModels);
	if (ms.hasMixedTiers) { period.modelSwitching.mixedTierSessions++; }
	if (ms.hasMixedCosts) { period.modelSwitching.mixedCostSessions++; }
	period.modelSwitching.standardRequests += ms.standardRequests || 0;
	period.modelSwitching.premiumRequests += ms.premiumRequests || 0;
	period.modelSwitching.unknownRequests += ms.unknownRequests || 0;
	period.modelSwitching.lowCostRequests += ms.lowCostRequests || 0;
	period.modelSwitching.mediumCostRequests += ms.mediumCostRequests || 0;
	period.modelSwitching.highCostRequests += ms.highCostRequests || 0;
	period.modelSwitching.totalRequests += ms.totalRequests || 0;
	_muaUpdateModelSwitchingStats(period);
}

/** Merge thinking effort data from analysis into period. */
function _muaMergeThinkingEffort(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	if (!analysis.thinkingEffort) { return; }
	if (!period.thinkingEffortUsage) {
		period.thinkingEffortUsage = { byEffort: {}, sessionCount: 0, switchCount: 0 };
	}
	period.thinkingEffortUsage.sessionCount++;
	period.thinkingEffortUsage.switchCount += analysis.thinkingEffort.switchCount;
	for (const [effort, count] of Object.entries(analysis.thinkingEffort.byEffort)) {
		period.thinkingEffortUsage.byEffort[effort] = (period.thinkingEffortUsage.byEffort[effort] || 0) + count;
	}
}

const CONTEXT_REF_NUMERIC_KEYS = [
	'file', 'selection', 'implicitSelection', 'symbol', 'codebase', 'workspace',
	'terminal', 'vscode', 'terminalLastCommand', 'terminalSelection', 'clipboard',
	'changes', 'outputPanel', 'problemsPanel', 'pullRequest', 'copilotInstructions', 'agentsMd',
] as const;

function _muaMergeCountMap(target: Record<string, number>, source: Record<string, number>): void {
	for (const [key, count] of Object.entries(source)) {
		target[key] = (target[key] || 0) + count;
	}
}

function _muaMergeContextRefs(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	const c = period.contextReferences;
	const a = analysis.contextReferences;
	for (const key of CONTEXT_REF_NUMERIC_KEYS) {
		c[key] += a[key] || 0;
	}
	c.codeContextLines = (c.codeContextLines || 0) + (a.codeContextLines || 0);
	_muaMergeCountMap(c.byKind, a.byKind);
	_muaMergeCountMap(c.byPath, a.byPath);
}

/**
 * Folds one session's duration into the period. Each figure is averaged only over the sessions
 * that have it (most adapter sessions record neither), and per session the duration is never
 * shorter than the active time, so the period's average active time cannot exceed its average
 * duration. Counts are kept on the period so a view can say how many sessions an average covers.
 */
function _muaMergeSessionDuration(target: SessionDurationData, src: SessionDurationData): void {
	const active = Math.max(0, src.activeDurationMs || 0);
	const total = Math.max(Math.max(0, src.totalDurationMs || 0), active);
	if (active > 0) {
		target.activeDurationMs += active;
		target.sessionsWithActiveTime = (target.sessionsWithActiveTime ?? 0) + 1;
	}
	if (total <= 0) { return; }
	target.totalDurationMs += total;
	const count = (target.sessionsWithDuration ?? 0) + 1;
	target.sessionsWithDuration = count;
	target.avgDurationMs = target.totalDurationMs / count;
	target.avgFirstProgressMs = (target.avgFirstProgressMs * (count - 1) + src.avgFirstProgressMs) / count;
	target.avgTotalElapsedMs = (target.avgTotalElapsedMs * (count - 1) + src.avgTotalElapsedMs) / count;
	target.avgWaitTimeMs = (target.avgWaitTimeMs * (count - 1) + src.avgWaitTimeMs) / count;
}

function _muaMergeEnhancedMetrics(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	if (analysis.editScope) {
		period.editScope.singleFileEdits += analysis.editScope.singleFileEdits;
		period.editScope.multiFileEdits += analysis.editScope.multiFileEdits;
		period.editScope.totalEditedFiles += analysis.editScope.totalEditedFiles;
		const editSessions = period.editScope.singleFileEdits + period.editScope.multiFileEdits;
		period.editScope.avgFilesPerSession = editSessions > 0 ? period.editScope.totalEditedFiles / editSessions : 0;
	}
	if (analysis.applyUsage) {
		period.applyUsage.totalApplies += analysis.applyUsage.totalApplies;
		period.applyUsage.totalCodeBlocks += analysis.applyUsage.totalCodeBlocks;
		period.applyUsage.applyRate = period.applyUsage.totalCodeBlocks > 0
			? (period.applyUsage.totalApplies / period.applyUsage.totalCodeBlocks) * 100 : 0;
	}
	if (analysis.sessionDuration) { _muaMergeSessionDuration(period.sessionDuration, analysis.sessionDuration); }
	if (analysis.conversationPatterns) {
		period.conversationPatterns.multiTurnSessions += analysis.conversationPatterns.multiTurnSessions;
		period.conversationPatterns.singleTurnSessions += analysis.conversationPatterns.singleTurnSessions;
		period.conversationPatterns.maxTurnsInSession = Math.max(
			period.conversationPatterns.maxTurnsInSession,
			analysis.conversationPatterns.maxTurnsInSession
		);
		const totalSessions = period.conversationPatterns.multiTurnSessions + period.conversationPatterns.singleTurnSessions;
		if (totalSessions > 0) {
			const prevTotalTurns = period.conversationPatterns.avgTurnsPerSession * (totalSessions - 1);
			const newTotalTurns = prevTotalTurns + analysis.conversationPatterns.avgTurnsPerSession;
			period.conversationPatterns.avgTurnsPerSession = newTotalTurns / totalSessions;
		}
	}
	if (analysis.agentTypes) {
		period.agentTypes.defaultAgent += analysis.agentTypes.defaultAgent;
		period.agentTypes.workspaceAgent += analysis.agentTypes.workspaceAgent;
		period.agentTypes.other += analysis.agentTypes.other;
	}
	_muaMergeThinkingEffort(period, analysis);
	_muaMergeModelEfficiency(period, analysis);
}

/** Merge a session's per-model efficiency counters (issue #1649) into the period aggregate. */
function _muaMergeModelEfficiency(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	if (!analysis.modelEfficiency) { return; }
	if (!period.modelEfficiency) { period.modelEfficiency = {}; }
	mergeModelEfficiency(period.modelEfficiency, analysis.modelEfficiency);
}

/** Merge a session's mode usage counters (incl. the optional cliApp/claudeDesktop/claudeVsCode splits) into the period aggregate. */
function _muaMergeModeUsage(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	period.modeUsage.ask += analysis.modeUsage.ask;
	period.modeUsage.agent += analysis.modeUsage.agent;
	period.modeUsage.plan += analysis.modeUsage.plan;
	period.modeUsage.customAgent += analysis.modeUsage.customAgent;
	period.modeUsage.cli += analysis.modeUsage.cli;
	period.modeUsage.cliApp = (period.modeUsage.cliApp ?? 0) + (analysis.modeUsage.cliApp ?? 0);
	period.modeUsage.claudeDesktop = (period.modeUsage.claudeDesktop ?? 0) + (analysis.modeUsage.claudeDesktop ?? 0);
	period.modeUsage.claudeVsCode = (period.modeUsage.claudeVsCode ?? 0) + (analysis.modeUsage.claudeVsCode ?? 0);
	mergeAutonomyUsage(period, analysis.autonomyUsage);
	mergeAgentUsage(period, analysis.agentUsage);
}

/**
 * Fold one session's per-model token usage (and estimated provider cost) into a
 * period's model efficiency aggregate (issue #1649). Called by consumers that
 * already hold the session's cached ModelUsage, so no extra session parsing is
 * needed. Safe to call for sessions that produced no turn-derived counters.
 */
export function mergeModelEfficiencyTokens(
	period: UsageAnalysisPeriod,
	modelUsage: ModelUsage | undefined,
	modelPricing: { [key: string]: ModelPricing },
	sessionEfficiency?: ModelEfficiencyUsage
): void {
	if (!modelUsage || Object.keys(modelUsage).length === 0) { return; }
	if (!period.modelEfficiency) { period.modelEfficiency = {}; }
	applyModelUsageToEfficiency(period.modelEfficiency, modelUsage, modelPricing, sessionEfficiency);
}

/**
 * Fold one cached session's spend into a period: its per-model efficiency tokens
 * ({@link mergeModelEfficiencyTokens}) and its tokens, sessions and cost per task category
 * (`taskCategoryCost.ts`). `weights.tokens` is the session's token total and
 * `weights.sessionWeight` is 1 for a session, 0 for a sub-agent transcript.
 */
export function mergeSessionSpend(
	period: UsageAnalysisPeriod,
	session: Pick<SessionFileCache, 'modelUsage' | 'taskCategory' | 'taskCategoryShares' | 'copilotExactCostDollars'>,
	sessionEfficiency: ModelEfficiencyUsage | undefined,
	weights: { tokens: number; sessionWeight: number },
	modelPricing: { [key: string]: ModelPricing },
): void {
	mergeModelEfficiencyTokens(period, session.modelUsage, modelPricing, sessionEfficiency);
	mergeTaskCategoryCost(period, {
		tokens: weights.tokens,
		modelUsage: session.modelUsage,
		taskCategory: session.taskCategory,
		taskCategoryShares: session.taskCategoryShares,
		exactCostDollars: session.copilotExactCostDollars,
		sessionWeight: weights.sessionWeight,
	}, modelPricing);
}

/** Count the session's interactions under its editor, for surface-aware fluency scoring (`surfaceProfile.ts`). */
function _muaMergeEditorInteractions(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis, editor: string | undefined): void {
	if (!editor || editor === 'Unknown') { return; }
	const interactions = totalModeInteractions(analysis.modeUsage);
	if (interactions === 0) { return; }
	if (!period.interactionsByEditor) { period.interactionsByEditor = {}; }
	const byEditor = period.interactionsByEditor;
	byEditor[editor] = (Object.hasOwn(byEditor, editor) ? byEditor[editor] : 0) + interactions;
}

/** A period with every counter at zero, ready for {@link mergeUsageAnalysis}. */
export function createEmptyUsageAnalysisPeriod(): UsageAnalysisPeriod {
	return {
		sessions: 0,
		toolCalls: { total: 0, byTool: {} },
		modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0 },
		contextReferences: {
			file: 0, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0,
			workspace: 0, terminal: 0, vscode: 0, terminalLastCommand: 0, terminalSelection: 0,
			clipboard: 0, changes: 0, outputPanel: 0, problemsPanel: 0, pullRequest: 0,
			byKind: {}, copilotInstructions: 0, agentsMd: 0, byPath: {}
		},
		mcpTools: { total: 0, byServer: {}, byTool: {} },
		modelSwitching: {
			modelsPerSession: [], totalSessions: 0, averageModelsPerSession: 0,
			maxModelsPerSession: 0, minModelsPerSession: 0, switchingFrequency: 0,
			autoSessions: 0, foundryWindowsSessions: 0, unknownProviderSessions: 0,
			selectedModelExtensions: [], unknownProviderModels: [],
			standardModels: [], premiumModels: [], unknownModels: [], mixedTierSessions: 0,
			standardRequests: 0, premiumRequests: 0, unknownRequests: 0, totalRequests: 0,
			lowCostModels: [], mediumCostModels: [], highCostModels: [], mixedCostSessions: 0,
			lowCostRequests: 0, mediumCostRequests: 0, highCostRequests: 0
		},
		repositories: [],
		repositoriesWithCustomization: [],
		editScope: { singleFileEdits: 0, multiFileEdits: 0, totalEditedFiles: 0, avgFilesPerSession: 0 },
		applyUsage: { totalApplies: 0, totalCodeBlocks: 0, applyRate: 0 },
		sessionDuration: { totalDurationMs: 0, avgDurationMs: 0, avgFirstProgressMs: 0, avgTotalElapsedMs: 0, avgWaitTimeMs: 0, activeDurationMs: 0 },
		conversationPatterns: { multiTurnSessions: 0, singleTurnSessions: 0, avgTurnsPerSession: 0, maxTurnsInSession: 0 },
		agentTypes: { defaultAgent: 0, workspaceAgent: 0, other: 0 },
		taskCategoryPrimarySessions: {},
		taskCategoryWeightedSessions: {},
	};
}

/**
 * Merge usage analysis data into period stats. Pass the session's editor display name so the
 * period records where the interactions happened.
 */
export function mergeUsageAnalysis(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis, editor?: string): void {
	_muaMergeEditorInteractions(period, analysis, editor);
	period.toolCalls.total += analysis.toolCalls.total;
	for (const [tool, count] of Object.entries(analysis.toolCalls.byTool)) {
		period.toolCalls.byTool[tool] = (period.toolCalls.byTool[tool] || 0) + count;
	}
	if (analysis.toolCalls.outputTokensByTool) {
		if (!period.toolCalls.outputTokensByTool) { period.toolCalls.outputTokensByTool = {}; }
		for (const [tool, tokens] of Object.entries(analysis.toolCalls.outputTokensByTool)) {
			period.toolCalls.outputTokensByTool[tool] = (period.toolCalls.outputTokensByTool[tool] || 0) + tokens;
		}
	}
	_muaMergeToolOutcomes(period, analysis);
	_muaMergeModeUsage(period, analysis);
	_muaMergeContextRefs(period, analysis);
	period.mcpTools.total += analysis.mcpTools.total;
	for (const [server, count] of Object.entries(analysis.mcpTools.byServer)) {
		period.mcpTools.byServer[server] = (period.mcpTools.byServer[server] || 0) + count;
	}
	for (const [tool, count] of Object.entries(analysis.mcpTools.byTool)) {
		period.mcpTools.byTool[tool] = (period.mcpTools.byTool[tool] || 0) + count;
	}
	if (analysis.skillCalls) {
		if (!period.skillCalls) { period.skillCalls = { total: 0, byName: {} }; }
		period.skillCalls.total += analysis.skillCalls.total;
		for (const [name, count] of Object.entries(analysis.skillCalls.byName)) {
			period.skillCalls.byName[name] = (period.skillCalls.byName[name] || 0) + count;
		}
	}
	_muaMergeModelSwitching(period, analysis);
	_muaMergeEnhancedMetrics(period, analysis);
	_muaMergeTaskCategories(period, analysis);
	_muaMergeCorrections(period, analysis);
	_muaMergeCacheBreakage(period, analysis);
	_muaMergeHydraFusion(period, analysis);
	_muaMergeVendorStats(period, analysis);
}

/** Sum the session's Copilot Fusion routing rollup into the period (additive; absent for sessions that never routed). */
function _muaMergeHydraFusion(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	if (!analysis.hydraFusion) { return; }
	period.hydraFusion = addHydraFusionRollup(period.hydraFusion ?? createEmptyHydraFusionRollup(), analysis.hydraFusion);
}

/** Fold per-tool / per-MCP-server failure counts and latency histograms into the period (all optional, all additive). */
function _muaMergeToolOutcomes(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	const { toolCalls, mcpTools } = analysis;
	if (toolCalls.completedByTool) {
		period.toolCalls.completedByTool = _muaSumCounts(period.toolCalls.completedByTool, toolCalls.completedByTool);
	}
	if (mcpTools.completedByServer) {
		period.mcpTools.completedByServer = _muaSumCounts(period.mcpTools.completedByServer, mcpTools.completedByServer);
	}
	if (toolCalls.failuresByTool) {
		period.toolCalls.failuresByTool = _muaSumCounts(period.toolCalls.failuresByTool, toolCalls.failuresByTool);
	}
	if (toolCalls.latencyByTool) {
		period.toolCalls.latencyByTool = _muaMergeHistograms(period.toolCalls.latencyByTool, toolCalls.latencyByTool);
	}
	if (mcpTools.failuresByServer) {
		period.mcpTools.failuresByServer = _muaSumCounts(period.mcpTools.failuresByServer, mcpTools.failuresByServer);
	}
	if (mcpTools.latencyByServer) {
		period.mcpTools.latencyByServer = _muaMergeHistograms(period.mcpTools.latencyByServer, mcpTools.latencyByServer);
	}
}

/** Add a per-key count map into an (optional) period map, creating it on first use. */
function _muaSumCounts(into: { [key: string]: number } | undefined, from: { [key: string]: number }): { [key: string]: number } {
	const target = into ?? {};
	for (const [key, count] of Object.entries(from)) {
		target[key] = (target[key] || 0) + count;
	}
	return target;
}

/** Merge a per-key latency histogram map into an (optional) period map, creating it on first use. */
function _muaMergeHistograms(
	into: { [key: string]: LatencyHistogram } | undefined,
	from: { [key: string]: LatencyHistogram },
): { [key: string]: LatencyHistogram } {
	const target = into ?? {};
	for (const [key, histogram] of Object.entries(from)) {
		mergeLatencyHistogram(target[key] ??= createLatencyHistogram(), histogram);
	}
	return target;
}

/** Fold a session's vendor-reported stats into the period (all fields optional and additive; absent stays absent). */
function _muaMergeVendorStats(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	const from = analysis.vendorStats;
	if (!from) { return; }
	const into: VendorSessionStats = period.vendorStats ??= {};
	for (const key of ['tokensPerSecond', 'lastTurnDurationMs'] as const) {
		const add = from[key];
		if (add) { into[key] = { samples: (into[key]?.samples ?? 0) + add.samples, sum: (into[key]?.sum ?? 0) + add.sum }; }
	}
	for (const key of ['reportedCostDollars', 'steps'] as const) {
		const add = from[key];
		if (add !== undefined) { into[key] = (into[key] ?? 0) + add; }
	}
	if (from.toolOutcomes) { _muaMergeToolOutcomeCounters(into.toolOutcomes ??= {}, from.toolOutcomes); }
}

function _muaMergeToolOutcomeCounters(out: VendorToolOutcomes, from: VendorToolOutcomes): void {
	for (const key of ['succeeded', 'failed', 'rejected', 'agreed', 'hookDenied'] as const) {
		const add = from[key];
		if (add !== undefined) { out[key] = (out[key] ?? 0) + add; }
	}
}

/** Fold a session's cache-breakage result into the period's aggregated stats. */
function _muaMergeCacheBreakage(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	if (!analysis.cacheBreakage) { return; }
	if (!period.cacheBreakage) { period.cacheBreakage = createEmptyCacheBreakagePeriodStats(); }
	mergeCacheBreakageIntoPeriod(period.cacheBreakage, analysis.cacheBreakage);
}

/** Fold a session's correction moments into the period's aggregated counters. */
function _muaMergeCorrections(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis): void {
	if (!analysis.correctionMoments || analysis.correctionMoments.length === 0) { return; }
	if (!period.corrections) {
		period.corrections = { userCorrections: 0, editRetries: 0, editSelfCorrections: 0, toolErrors: 0, toolErrorsRetried: 0, agentSelfCorrections: 0, escalatedUserCorrections: 0, sessionsWithMoments: 0, sessionsWithUserCorrections: 0, sessionsWithEscalations: 0 };
	}
	const counts = analysis.correctionCounts ?? summarizeCorrectionMoments(analysis.correctionMoments);
	mergeCorrectionCounts(period.corrections, counts);
	period.corrections.sessionsWithMoments++;
	if (counts.userCorrections > 0) { period.corrections.sessionsWithUserCorrections!++; }
	if (counts.escalatedUserCorrections > 0) { period.corrections.sessionsWithEscalations!++; }
}

