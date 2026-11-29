import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { INSIGHT_CATALOG, evaluateInsights, insightToastMessage, insightTooltipTitle, pickToastInsight, reopenFailingAutomationInsight } from '../../../src/insightsEngine';
import type { InsightContext, InsightStateBag } from '../../../src/insightsEngine';
import { createTranslator } from '../../src/l10nCore';
import type { ToolCurationAnalysis, UsageAnalysisPeriod, MemoryFilesAnalysis } from '../../../src/types';

/**
 * Real English resolution against the shipped `package.nls.json`, not a stub —
 * so these tests fail if an insight references a key that was never added to
 * the bundle, which a `key => key` identity stub would happily let through.
 */
const EN = createTranslator('en');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emptyPeriod(): UsageAnalysisPeriod {
	return {
		sessions: 0,
		toolCalls: { total: 0, byTool: {} },
		modeUsage: { ask: 0, edit: 0, agent: 0, plan: 0, customAgent: 0, cli: 0 },
		contextReferences: {
			file: 0, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0,
			workspace: 0, terminal: 0, vscode: 0, terminalLastCommand: 0,
			terminalSelection: 0, clipboard: 0, changes: 0, outputPanel: 0,
			problemsPanel: 0, pullRequest: 0, byKind: {}, byPath: {}, copilotInstructions: 0, agentsMd: 0,
		},
		mcpTools: { total: 0, byServer: {}, byTool: {} },
		modelSwitching: {
			modelsPerSession: [], totalSessions: 0, averageModelsPerSession: 0,
			maxModelsPerSession: 0, minModelsPerSession: 0, switchingFrequency: 0,
			standardModels: [], premiumModels: [], unknownModels: [], mixedTierSessions: 0,
			standardRequests: 0, premiumRequests: 0, unknownRequests: 0, totalRequests: 0,
			lowCostModels: [], mediumCostModels: [], highCostModels: [], mixedCostSessions: 0,
			lowCostRequests: 0, mediumCostRequests: 0, highCostRequests: 0,
			autoSessions: 0, foundryWindowsSessions: 0, unknownProviderSessions: 0,
			selectedModelExtensions: [], unknownProviderModels: [],
		},
		repositories: [], repositoriesWithCustomization: [],
		editScope: { singleFileEdits: 0, multiFileEdits: 0, totalEditedFiles: 0, avgFilesPerSession: 0 },
		applyUsage: { totalApplies: 0, totalCodeBlocks: 0, applyRate: 0 },
		sessionDuration: { totalDurationMs: 0, avgDurationMs: 0, avgFirstProgressMs: 0, avgTotalElapsedMs: 0, avgWaitTimeMs: 0, activeDurationMs: 0 },
		conversationPatterns: { multiTurnSessions: 0, singleTurnSessions: 0, avgTurnsPerSession: 0, maxTurnsInSession: 0 },
		agentTypes: { editsAgent: 0, defaultAgent: 0, workspaceAgent: 0, other: 0 },
	};
}

function makeCtx(overrides?: { autoCompact?: number; manualCompact?: number }): InsightContext {
	const last30Days = emptyPeriod();
	last30Days.sessions = 20;
	if (overrides?.manualCompact) {
		last30Days.toolCalls.byTool['__slash__compact'] = overrides.manualCompact;
	}
	return {
		translate: EN,
		today: emptyPeriod(),
		last30Days,
		...(overrides?.autoCompact !== undefined ? {
			autoCompactionsLast7Days: {
				total: overrides.autoCompact,
				bySource: { copilotCli: overrides.autoCompact, claude: 0 },
			},
		} : {}),
		missedPotential: [],
	};
}

// ---------------------------------------------------------------------------
// auto-compaction-pattern insight tests
// ---------------------------------------------------------------------------

const AUTO_COMPACT_ID = 'auto-compaction-pattern';

test('auto-compaction-pattern: insight exists in INSIGHT_CATALOG', () => {
	const def = INSIGHT_CATALOG.find(d => d.id === AUTO_COMPACT_ID);
	assert.ok(def, 'auto-compaction-pattern should be in INSIGHT_CATALOG');
});

test('auto-compaction-pattern: does NOT fire when seven-day data is absent', () => {
	const ctx = makeCtx();
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === AUTO_COMPACT_ID);
	assert.equal(insight, undefined);
});

test('auto-compaction-pattern: does NOT fire at five weekly compactions', () => {
	const ctx = makeCtx({ autoCompact: 5 });
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === AUTO_COMPACT_ID);
	assert.equal(insight, undefined);
});

test('auto-compaction-pattern: fires at six weekly compactions', () => {
	const ctx = makeCtx({ autoCompact: 6 });
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === AUTO_COMPACT_ID);
	assert.ok(insight, 'insight should fire at count = 6');
});

test('auto-compaction-pattern: fires above the weekly threshold', () => {
	const ctx = makeCtx({ autoCompact: 7 });
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === AUTO_COMPACT_ID);
	assert.ok(insight, 'insight should fire when count > 2');
});

test('auto-compaction-pattern: body includes auto-compact count', () => {
	const ctx = makeCtx({ autoCompact: 6 });
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === AUTO_COMPACT_ID);
	assert.ok(insight);
	assert.ok(insight!.body.includes('6'), 'body should mention the count (6)');
});

test('auto-compaction-pattern: names all contributing session formats', () => {
	const ctx = makeCtx();
	ctx.autoCompactionsLast7Days = {
		total: 6,
		bySource: { copilotCli: 4, claude: 2 },
	};
	const insight = evaluateInsights(ctx, {}, 7, null).find(i => i.id === AUTO_COMPACT_ID);
	assert.ok(insight);
	assert.match(insight.body, /GitHub Copilot CLI: 4/);
	assert.match(insight.body, /Claude: 2/);
});

test('auto-compaction-pattern: has severity=opportunity', () => {
	const def = INSIGHT_CATALOG.find(d => d.id === AUTO_COMPACT_ID);
	assert.equal(def?.severity, 'opportunity');
});

test('auto-compaction-pattern: has allowToast=true', () => {
	const def = INSIGHT_CATALOG.find(d => d.id === AUTO_COMPACT_ID);
	assert.equal(def?.allowToast, true);
});

test('auto-compaction-pattern: has category=consistency', () => {
	const def = INSIGHT_CATALOG.find(d => d.id === AUTO_COMPACT_ID);
	assert.equal(def?.category, 'consistency');
});

test('auto-compaction-pattern: body mentions /compact and /new', () => {
	const ctx = makeCtx({ autoCompact: 6 });
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === AUTO_COMPACT_ID);
	assert.ok(insight);
	assert.ok(insight!.body.includes('/compact'), 'body should mention /compact');
	assert.ok(insight!.body.includes('/new'), 'body should mention /new');
});

// ---------------------------------------------------------------------------
// context-window-near-limit / context-window-healthy insight tests
// ---------------------------------------------------------------------------

const NEAR_LIMIT_ID = 'context-window-near-limit';
const HEALTHY_ID = 'context-window-healthy';

function makePressureCtx(pressure: {
	sessionsConsidered: number; sessionsCompacted: number;
	sessionsNearLimit: number; sessionsWithFillData: number; worstFillPercent?: number;
}, autoCompact?: number): InsightContext {
	const ctx = makeCtx(autoCompact !== undefined ? { autoCompact } : undefined);
	ctx.last30Days.contextPressure = pressure;
	return ctx;
}

test('context-window-near-limit: insight exists in INSIGHT_CATALOG with category=context', () => {
	const def = INSIGHT_CATALOG.find(d => d.id === NEAR_LIMIT_ID);
	assert.ok(def, 'context-window-near-limit should be in INSIGHT_CATALOG');
	assert.equal(def!.category, 'context');
	assert.equal(def!.severity, 'tip');
});

test('context-window-near-limit: does NOT fire without contextPressure data', () => {
	const results = evaluateInsights(makeCtx(), {}, 7, null);
	assert.equal(results.find(i => i.id === NEAR_LIMIT_ID), undefined);
});

test('context-window-near-limit: does NOT fire at a single near-limit session', () => {
	const ctx = makePressureCtx({ sessionsConsidered: 8, sessionsCompacted: 0, sessionsNearLimit: 1, sessionsWithFillData: 8 });
	assert.equal(evaluateInsights(ctx, {}, 7, null).find(i => i.id === NEAR_LIMIT_ID), undefined);
});

test('context-window-near-limit: fires at two near-limit sessions and reports the counts', () => {
	const ctx = makePressureCtx({
		sessionsConsidered: 12, sessionsCompacted: 1, sessionsNearLimit: 2,
		sessionsWithFillData: 9, worstFillPercent: 94,
	});
	const insight = evaluateInsights(ctx, {}, 7, null).find(i => i.id === NEAR_LIMIT_ID);
	assert.ok(insight, 'insight should fire at two near-limit sessions');
	assert.match(insight!.body, /2 of your 9 sessions/);
	assert.match(insight!.body, /94% of its window/);
	assert.match(insight!.body, /Separately, 1 session compacted automatically/);
	// The compaction signal does not establish that the session crossed the
	// near-limit threshold, so the wording must not imply that it did.
	assert.doesNotMatch(insight!.body, /went past that point/);
});

test('context-window-near-limit: offers a button that opens the matching session list', () => {
	const ctx = makePressureCtx({
		sessionsConsidered: 12, sessionsCompacted: 0, sessionsNearLimit: 3, sessionsWithFillData: 9,
	});
	const insight = evaluateInsights(ctx, {}, 7, null).find(i => i.id === NEAR_LIMIT_ID);
	assert.ok(insight, 'insight should fire');
	assert.equal(insight!.actionCommand, 'aiEngineeringFluency.showContextPressureSessions');
	// The label carries the same count as the body, so the button plainly leads to those sessions.
	assert.equal(insight!.actionLabel, 'Show these 3 sessions');
});

test('context-window-near-limit: yields to auto-compaction-pattern when that already fires', () => {
	const ctx = makePressureCtx({
		sessionsConsidered: 12, sessionsCompacted: 4, sessionsNearLimit: 3, sessionsWithFillData: 9,
	}, 6);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.ok(results.find(i => i.id === AUTO_COMPACT_ID), 'auto-compaction insight should fire');
	assert.equal(results.find(i => i.id === NEAR_LIMIT_ID), undefined);
});

test('auto-compaction-pattern: body reports the per-session share when available', () => {
	const ctx = makePressureCtx({
		sessionsConsidered: 20, sessionsCompacted: 5, sessionsNearLimit: 0, sessionsWithFillData: 20,
	}, 6);
	const insight = evaluateInsights(ctx, {}, 7, null).find(i => i.id === AUTO_COMPACT_ID);
	assert.ok(insight);
	assert.match(insight!.body, /5 of the 20 sessions with context data over the last 30 days \(25%\)/);
});

test('context-window-healthy: fires only when nothing came close', () => {
	const clean = makePressureCtx({
		sessionsConsidered: 15, sessionsCompacted: 0, sessionsNearLimit: 0,
		sessionsWithFillData: 15, worstFillPercent: 31,
	}, 0);
	const insight = evaluateInsights(clean, {}, 7, null).find(i => i.id === HEALTHY_ID);
	assert.ok(insight, 'healthy insight should fire on a clean 30-day window');
	assert.match(insight!.body, /only 31% of its window/);

	const dirty = makePressureCtx({
		sessionsConsidered: 15, sessionsCompacted: 1, sessionsNearLimit: 0, sessionsWithFillData: 15,
	}, 0);
	assert.equal(evaluateInsights(dirty, {}, 7, null).find(i => i.id === HEALTHY_ID), undefined);
});

test('context-window-healthy: does NOT fire without enough measured sessions', () => {
	const ctx = makePressureCtx({
		sessionsConsidered: 4, sessionsCompacted: 0, sessionsNearLimit: 0, sessionsWithFillData: 4,
	}, 0);
	assert.equal(evaluateInsights(ctx, {}, 7, null).find(i => i.id === HEALTHY_ID), undefined);
});

// ---------------------------------------------------------------------------
// high-prompt-bloat insight tests
// ---------------------------------------------------------------------------

const HIGH_PROMPT_BLOAT_ID = 'high-prompt-bloat';

function makeCurationAnalysis(totalTokens: number, unusedToolCount: number): ToolCurationAnalysis {
	return {
		windowDays: 30,
		availableTools: [],
		usedTools: [],
		unusedTools: Array.from({ length: unusedToolCount }, (_, i) => ({
			name: `tool-${i}`,
			description: 'test tool',
			source: 'mcp' as const,
		})),
		underusedMcpServers: [],
		underusedAgentPlugins: [],
		estimatedPromptBloat: { totalTokens, byServer: {} },
		recommendations: [],
	};
}

test('high-prompt-bloat: insight exists in INSIGHT_CATALOG', () => {
	const def = INSIGHT_CATALOG.find(d => d.id === HIGH_PROMPT_BLOAT_ID);
	assert.ok(def, 'high-prompt-bloat should be in INSIGHT_CATALOG');
});

test('high-prompt-bloat: does NOT fire when curationAnalysis is absent', () => {
	const ctx = makeCtx();
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === HIGH_PROMPT_BLOAT_ID);
	assert.equal(insight, undefined);
});

test('high-prompt-bloat: does NOT fire when totalTokens <= 2500', () => {
	const ctx: InsightContext = { ...makeCtx(), curationAnalysis: makeCurationAnalysis(2500, 3) };
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === HIGH_PROMPT_BLOAT_ID);
	assert.equal(insight, undefined);
});

test('high-prompt-bloat: fires when totalTokens > 2500', () => {
	const ctx: InsightContext = { ...makeCtx(), curationAnalysis: makeCurationAnalysis(2501, 3) };
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === HIGH_PROMPT_BLOAT_ID);
	assert.ok(insight, 'insight should fire when totalTokens > 2500');
});

test('high-prompt-bloat: body includes token count', () => {
	const ctx: InsightContext = { ...makeCtx(), curationAnalysis: makeCurationAnalysis(5000, 2) };
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === HIGH_PROMPT_BLOAT_ID);
	assert.ok(insight);
	assert.ok(insight!.body.includes('5'), 'body should mention the token count (5000)');
	assert.ok(/extra tokens/.test(insight!.body), 'body should mention extra tokens');
});

test('high-prompt-bloat: has severity=opportunity', () => {
	const def = INSIGHT_CATALOG.find(d => d.id === HIGH_PROMPT_BLOAT_ID);
	assert.equal(def?.severity, 'opportunity');
});

test('high-prompt-bloat: has category=tools', () => {
	const def = INSIGHT_CATALOG.find(d => d.id === HIGH_PROMPT_BLOAT_ID);
	assert.equal(def?.category, 'tools');
});

// ---------------------------------------------------------------------------
// stale-skills insight tests
// ---------------------------------------------------------------------------

const STALE_SKILLS_ID = 'stale-skills';

test('stale-skills: fires when exactly one unused skill exists', () => {
	const ctx: InsightContext = {
		translate: EN,
		today: emptyPeriod(),
		last30Days: emptyPeriod(),
		missedPotential: [],
		curationAnalysis: {
			windowDays: 30,
			availableTools: [
				{ name: 'my-skill', description: 'Skill', source: 'skill', skillPath: '.github/skills/my-skill/SKILL.md' },
			],
			usedTools: [],
			unusedTools: [
				{ name: 'my-skill', description: 'Skill', source: 'skill', skillPath: '.github/skills/my-skill/SKILL.md' },
			],
			underusedMcpServers: [],
			underusedAgentPlugins: [],
			estimatedPromptBloat: { totalTokens: 0, byServer: {} },
			recommendations: [],
		},
	};

	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === STALE_SKILLS_ID);
	assert.ok(insight, 'stale-skills should trigger with one unused skill');
});

test('stale-skills: does not fire when no unused skills exist', () => {
	const ctx: InsightContext = {
		translate: EN,
		today: emptyPeriod(),
		last30Days: emptyPeriod(),
		missedPotential: [],
		curationAnalysis: {
			windowDays: 30,
			availableTools: [],
			usedTools: [],
			unusedTools: [],
			underusedMcpServers: [],
			underusedAgentPlugins: [],
			estimatedPromptBloat: { totalTokens: 0, byServer: {} },
			recommendations: [],
		},
	};

	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === STALE_SKILLS_ID);
	assert.equal(insight, undefined);
});

// ---------------------------------------------------------------------------
// stale-memory-files insight tests
// ---------------------------------------------------------------------------

const STALE_MEMORY_FILES_ID = 'stale-memory-files';

function makeMemoryFilesCtx(overrides: Partial<MemoryFilesAnalysis>): InsightContext {
	return {
		translate: EN,
		today: emptyPeriod(),
		last30Days: emptyPeriod(),
		missedPotential: [],
		memoryFilesAnalysis: {
			staleDays: 90,
			largeFileBytes: 10 * 1024,
			files: [],
			byWorkspace: [],
			totalFiles: 0,
			totalBytes: 0,
			staleFileCount: 0,
			largeFileCount: 0,
			...overrides,
		},
	};
}

test('stale-memory-files: fires when there are stale memory files', () => {
	const ctx = makeMemoryFilesCtx({ staleFileCount: 2, totalFiles: 2 });
	const insight = evaluateInsights(ctx, {}, 7, null).find(i => i.id === STALE_MEMORY_FILES_ID);
	assert.ok(insight, 'stale-memory-files should trigger with stale files present');
});

test('stale-memory-files: fires when there are unusually large memory files', () => {
	const ctx = makeMemoryFilesCtx({ largeFileCount: 1, totalFiles: 1 });
	const insight = evaluateInsights(ctx, {}, 7, null).find(i => i.id === STALE_MEMORY_FILES_ID);
	assert.ok(insight, 'stale-memory-files should trigger with a large file present');
});

test('stale-memory-files: does not fire when analysis is clean', () => {
	const ctx = makeMemoryFilesCtx({ totalFiles: 3 });
	const insight = evaluateInsights(ctx, {}, 7, null).find(i => i.id === STALE_MEMORY_FILES_ID);
	assert.equal(insight, undefined);
});

test('stale-memory-files: does not fire without memoryFilesAnalysis in context', () => {
	const insight = evaluateInsights(makeCtx(), {}, 7, null).find(i => i.id === STALE_MEMORY_FILES_ID);
	assert.equal(insight, undefined);
});

test('stale-memory-files: has category=customization', () => {
	const def = INSIGHT_CATALOG.find(d => d.id === STALE_MEMORY_FILES_ID);
	assert.equal(def?.category, 'customization');
});

// ---------------------------------------------------------------------------
// long-context pricing tier insights
// ---------------------------------------------------------------------------

import type { TodaySessionSummary } from '../../../src/types';

const LC_CROSSED_ID = 'long-context-pricing-crossed';
const LC_HEADROOM_ID = 'long-context-headroom';

function makeTodaySession(overrides: Partial<TodaySessionSummary>): TodaySessionSummary {
	return {
		title: null, filePath: '/tmp/session.jsonl', interactions: 5, toolCalls: 2,
		inputTokens: 1000, outputTokens: 500, thinkingTokens: 0, cachedTokens: 0,
		totalTokens: 1500, estimatedCost: 0.01, editor: 'VS Code',
		models: ['gpt-5.6-luna'], lastActivity: new Date().toISOString(),
		...overrides,
	};
}

function makeLcCtx(sessions: TodaySessionSummary[]): InsightContext {
	return {
		translate: EN,
		today: emptyPeriod(),
		last30Days: emptyPeriod(),
		missedPotential: [],
		todaySessions: sessions,
	};
}

test('long-context insights exist in INSIGHT_CATALOG', () => {
	assert.ok(INSIGHT_CATALOG.find(d => d.id === LC_CROSSED_ID));
	assert.ok(INSIGHT_CATALOG.find(d => d.id === LC_HEADROOM_ID));
});

test('long-context-pricing-crossed: fires when a request exceeds the model threshold', () => {
	// gpt-5.6-luna default tier is <= 200K in modelPricing.json
	const ctx = makeLcCtx([makeTodaySession({ maxRequestInputTokens: 210_000 })]);
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === LC_CROSSED_ID);
	assert.ok(insight, 'should fire above 200K for gpt-5.6-luna');
	assert.ok(insight!.body.includes('210K'), 'body should show the max request size');
	assert.ok(insight!.body.includes('200K'), 'body should show the threshold');
	assert.ok(insight!.body.includes('gpt-5.6-luna'), 'body should name the model');
});

test('long-context-pricing-crossed: fires for a non-default CLI context tier', () => {
	const ctx = makeLcCtx([makeTodaySession({ models: ['claude-sonnet-4.5'], contextTier: 'long-context' })]);
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === LC_CROSSED_ID);
	assert.ok(insight, 'should fire for non-default contextTier');
	assert.ok(insight!.body.includes('long-context'), 'body should name the tier');
});

test('long-context-pricing-crossed: does NOT fire for default tier under the threshold', () => {
	const ctx = makeLcCtx([makeTodaySession({ maxRequestInputTokens: 120_000, contextTier: 'default' })]);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === LC_CROSSED_ID), undefined);
});

test('long-context-pricing-crossed: does NOT fire for non-tiered models over 200K', () => {
	// claude-sonnet-4.5 has no longContext block, so no threshold to cross
	const ctx = makeLcCtx([makeTodaySession({ models: ['claude-sonnet-4.5'], maxRequestInputTokens: 500_000 })]);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === LC_CROSSED_ID), undefined);
});

test('long-context-headroom: fires at >= 70% of the threshold', () => {
	const ctx = makeLcCtx([makeTodaySession({ maxRequestInputTokens: 150_000 })]); // 75% of 200K
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === LC_HEADROOM_ID);
	assert.ok(insight, 'should fire at 75% of threshold');
	assert.ok(insight!.body.includes('75%'), 'body should show percentage of the window');
	assert.ok(insight!.body.includes('150K'), 'body should show the max request size');
	assert.ok(insight!.body.includes('MB of code'), 'body should show the max repo size that fits the default tier');
});

test('long-context-headroom: does NOT fire below 70% of the threshold', () => {
	const ctx = makeLcCtx([makeTodaySession({ maxRequestInputTokens: 120_000 })]); // 60% of 200K
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === LC_HEADROOM_ID), undefined);
});

test('long-context-headroom: suppressed when the crossed insight fires', () => {
	const ctx = makeLcCtx([
		makeTodaySession({ maxRequestInputTokens: 210_000 }),
		makeTodaySession({ maxRequestInputTokens: 150_000 }),
	]);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.ok(results.find(i => i.id === LC_CROSSED_ID), 'crossed insight should fire');
	assert.equal(results.find(i => i.id === LC_HEADROOM_ID), undefined, 'headroom tip should be suppressed');
});

test('long-context insights: no todaySessions means neither fires', () => {
	const ctx = makeLcCtx([]);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === LC_CROSSED_ID), undefined);
	assert.equal(results.find(i => i.id === LC_HEADROOM_ID), undefined);
});

// ---------------------------------------------------------------------------
// large-context-window-unused tip
// ---------------------------------------------------------------------------

const LC_UNUSED_ID = 'large-context-window-unused';

test('large-context-window-unused: fires when a non-default tier session stayed under the model threshold', () => {
	// gpt-5.6-luna default-tier threshold is 200K; session only reached 80K
	const ctx = makeLcCtx([makeTodaySession({ contextTier: 'long-context', contextWindowLimit: 400_000, contextReachedTokens: 80_000 })]);
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === LC_UNUSED_ID);
	assert.ok(insight, 'should fire when the big window was never needed');
	assert.ok(insight!.body.includes('80K'), 'body should show the reached context size');
	assert.ok(insight!.body.includes('long-context'), 'body should name the selected tier');
});

test('large-context-window-unused: fires for non-tiered models under 60% of the selected window', () => {
	const ctx = makeLcCtx([makeTodaySession({ models: ['claude-sonnet-4.5'], contextTier: 'xl', contextWindowLimit: 400_000, contextReachedTokens: 100_000 })]);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.ok(results.find(i => i.id === LC_UNUSED_ID), 'should fire at 25% window usage');
});

test('large-context-window-unused: suppresses the generic crossed insight for the same session', () => {
	const ctx = makeLcCtx([makeTodaySession({ contextTier: 'long-context', contextWindowLimit: 400_000, contextReachedTokens: 80_000 })]);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.ok(results.find(i => i.id === LC_UNUSED_ID), 'unused tip should fire');
	assert.equal(results.find(i => i.id === LC_CROSSED_ID), undefined, 'generic tier warning should not double up');
});

test('large-context-window-unused: does NOT fire for the default tier', () => {
	const ctx = makeLcCtx([makeTodaySession({ contextTier: 'default', contextWindowLimit: 200_000, contextReachedTokens: 80_000 })]);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === LC_UNUSED_ID), undefined);
});

test('large-context-window-unused: does NOT fire when window usage is unknown (crossed generic fires instead)', () => {
	const ctx = makeLcCtx([makeTodaySession({ contextTier: 'long-context' })]);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === LC_UNUSED_ID), undefined, 'no usage data — cannot claim unused');
	assert.ok(results.find(i => i.id === LC_CROSSED_ID), 'generic tier warning still applies');
});

test('large-context-window-unused: does NOT fire when the context actually exceeded the threshold', () => {
	const ctx = makeLcCtx([makeTodaySession({ contextTier: 'long-context', contextWindowLimit: 400_000, contextReachedTokens: 250_000 })]);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === LC_UNUSED_ID), undefined, 'window was genuinely used past the threshold');
	assert.ok(results.find(i => i.id === LC_CROSSED_ID), 'crossed/tier warning applies instead');
});

// ---------------------------------------------------------------------------
// model-edit-retries insight tests (issue #1649)
// ---------------------------------------------------------------------------

const RETRIES_ID = 'model-edit-retries';

function effCounters(retries: number, editTurns: number) {
	return {
		calls: editTurns, editTurns, oneShotEditTurns: Math.max(0, editTurns - retries),
		retries, selfCorrections: 0, editToolCalls: editTurns + retries,
		inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0,
	};
}

function makeRetryCtx(modelEfficiency: NonNullable<UsageAnalysisPeriod['modelEfficiency']>): InsightContext {
	const ctx = makeCtx();
	ctx.last30Days.modelEfficiency = modelEfficiency;
	return ctx;
}

test('model-edit-retries: insight exists in INSIGHT_CATALOG', () => {
	const def = INSIGHT_CATALOG.find(d => d.id === RETRIES_ID);
	assert.ok(def, 'model-edit-retries should be in INSIGHT_CATALOG');
	assert.equal(def!.severity, 'tip');
	assert.equal(def!.category, 'agentic');
});

test('model-edit-retries: does NOT fire without model efficiency data', () => {
	const results = evaluateInsights(makeCtx(), {}, 7, null);
	assert.equal(results.find(i => i.id === RETRIES_ID), undefined);
});

test('model-edit-retries: does NOT fire when models have too few edit turns', () => {
	// High rate but only 5 edit turns — below the 10-turn minimum
	const ctx = makeRetryCtx({ 'gpt-4o': effCounters(4, 5) });
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === RETRIES_ID), undefined);
});

test('model-edit-retries: fires when a single model has a high retry rate', () => {
	const ctx = makeRetryCtx({ 'gpt-4o': effCounters(10, 20) }); // 0.5 retries/edit
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === RETRIES_ID);
	assert.ok(insight, 'should fire at 0.5 retries per edit turn');
	assert.ok(insight!.body.includes('10 retries across 20 edit turns'), `body should carry the counts, got: ${insight!.body}`);
});

test('model-edit-retries: does NOT fire for a single model with a modest retry rate', () => {
	const ctx = makeRetryCtx({ 'gpt-4o': effCounters(6, 20) }); // 0.3 retries/edit, no comparison model
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === RETRIES_ID), undefined);
});

test('model-edit-retries: fires on a clear gap between two models and names both', () => {
	const ctx = makeRetryCtx({
		'model-worst': effCounters(6, 20),  // 0.3 retries/edit
		'model-best': effCounters(1, 20),   // 0.05 retries/edit
	});
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === RETRIES_ID);
	assert.ok(insight, 'should fire when the worst model retries 2x+ more than the best');
	assert.ok(insight!.body.includes('model-worst'), 'body should name the high-retry model');
	assert.ok(insight!.body.includes('model-best'), 'body should name the comparison model');
});

test('model-edit-retries: does NOT fire when models retry at similar modest rates', () => {
	const ctx = makeRetryCtx({
		'model-a': effCounters(6, 20),  // 0.3
		'model-b': effCounters(5, 20),  // 0.25 — no 2x gap, neither >= 0.5
	});
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === RETRIES_ID), undefined);
});

test('model-edit-retries: action opens the model efficiency section', () => {
	const ctx = makeRetryCtx({ 'gpt-4o': effCounters(10, 20) });
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === RETRIES_ID);
	assert.equal(insight!.actionCommand, 'aiEngineeringFluency.openModelEfficiency');
});

// ---------------------------------------------------------------------------
// multi-agent-orchestration / subagent-delegation insight tests
// ---------------------------------------------------------------------------

const MULTI_AGENT_ID = 'multi-agent-orchestration';
const SUBAGENT_DELEGATION_ID = 'subagent-delegation';

test('multi-agent-orchestration: fires when multiAgentParentSessions >= 3', () => {
	const ctx = makeCtx();
	(ctx.last30Days as UsageAnalysisPeriod & { multiAgentParentSessions?: number }).multiAgentParentSessions = 3;
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === MULTI_AGENT_ID);
	assert.ok(insight, 'should fire at 3 multi-agent parent sessions');
	assert.ok(insight!.body.includes('3'));
});

test('multi-agent-orchestration: does NOT fire below threshold', () => {
	const ctx = makeCtx();
	(ctx.last30Days as UsageAnalysisPeriod & { multiAgentParentSessions?: number }).multiAgentParentSessions = 2;
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === MULTI_AGENT_ID), undefined);
});

test('subagent-delegation: fires when delegationSessions >= 5 and no multi-agent hierarchy signal', () => {
	const ctx = makeCtx();
	(ctx.last30Days as UsageAnalysisPeriod & { delegationSessions?: number }).delegationSessions = 5;
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === SUBAGENT_DELEGATION_ID);
	assert.ok(insight, 'should fire at 5 delegation sessions');
	assert.ok(insight!.body.includes('5'));
});

test('subagent-delegation: does NOT fire below threshold', () => {
	const ctx = makeCtx();
	(ctx.last30Days as UsageAnalysisPeriod & { delegationSessions?: number }).delegationSessions = 4;
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === SUBAGENT_DELEGATION_ID), undefined);
});

test('subagent-delegation: does NOT fire when multi-agent-orchestration already covers the signal', () => {
	const ctx = makeCtx();
	const period = ctx.last30Days as UsageAnalysisPeriod & { delegationSessions?: number; multiAgentParentSessions?: number };
	period.delegationSessions = 5;
	period.multiAgentParentSessions = 3;
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === SUBAGENT_DELEGATION_ID), undefined, 'should defer to the richer multi-agent-orchestration insight');
	assert.ok(results.find(i => i.id === MULTI_AGENT_ID), 'multi-agent-orchestration should still fire');
});

// ---------------------------------------------------------------------------
// Efficiency trend insight tests
// ---------------------------------------------------------------------------

const LEANER_ID = 'trend-leaner-sessions';
const HEAVIER_ID = 'trend-sessions-getting-heavier';
const RETRY_PRICE_ID = 'retry-price-mismatch';

function periodWithTurns(sessions: number, avgTurns: number): UsageAnalysisPeriod {
	const p = emptyPeriod();
	p.sessions = sessions;
	p.conversationPatterns = { multiTurnSessions: sessions, singleTurnSessions: 0, avgTurnsPerSession: avgTurns, maxTurnsInSession: avgTurns };
	return p;
}

test('trend-leaner-sessions: fires when turns/session drops >=15% month over month', () => {
	const ctx = makeCtx();
	ctx.lastMonth = periodWithTurns(20, 10);
	ctx.month = periodWithTurns(15, 7);
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === LEANER_ID);
	assert.ok(insight, 'should fire on a 30% drop in turns per session');
	assert.ok(insight!.body.includes('7.0'));
});

test('trend-leaner-sessions: does NOT fire on a small drop', () => {
	const ctx = makeCtx();
	ctx.lastMonth = periodWithTurns(20, 10);
	ctx.month = periodWithTurns(15, 9.5);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === LEANER_ID), undefined);
});

test('trend-leaner-sessions: does NOT fire without month periods in context', () => {
	const ctx = makeCtx();
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === LEANER_ID), undefined);
});

test('trend-leaner-sessions: does NOT fire when retry rate regressed alongside the drop', () => {
	const ctx = makeCtx();
	ctx.lastMonth = periodWithTurns(20, 10);
	ctx.lastMonth.modelEfficiency = { m: { calls: 20, editTurns: 20, oneShotEditTurns: 19, retries: 1, selfCorrections: 0, editToolCalls: 20, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0 } };
	ctx.month = periodWithTurns(15, 7);
	ctx.month.modelEfficiency = { m: { calls: 20, editTurns: 20, oneShotEditTurns: 10, retries: 10, selfCorrections: 0, editToolCalls: 20, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0 } };
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === LEANER_ID), undefined, 'a 10x retry regression should suppress the celebration');
});

test('trend-sessions-getting-heavier: fires when turns/session rises >=25%', () => {
	const ctx = makeCtx();
	ctx.lastMonth = periodWithTurns(20, 6);
	ctx.month = periodWithTurns(15, 9);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.ok(results.find(i => i.id === HEAVIER_ID));
});

test('trend-sessions-getting-heavier: does NOT fire below the sample-size floor', () => {
	const ctx = makeCtx();
	ctx.lastMonth = periodWithTurns(20, 6);
	ctx.month = periodWithTurns(5, 9);
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === HEAVIER_ID), undefined);
});

test('retry-price-mismatch: fires when the priciest model retries most', () => {
	const ctx = makeCtx();
	// gpt-5 ($10/M output) retries heavily; gpt-5-mini ($2/M) barely retries.
	ctx.last30Days.modelEfficiency = {
		'gpt-5': { calls: 30, editTurns: 30, oneShotEditTurns: 15, retries: 15, selfCorrections: 0, editToolCalls: 45, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0 },
		'gpt-5-mini': { calls: 30, editTurns: 30, oneShotEditTurns: 28, retries: 2, selfCorrections: 0, editToolCalls: 32, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0 },
	};
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === RETRY_PRICE_ID);
	assert.ok(insight, 'should fire on a 7.5x retry gap with a 5x price gap');
	assert.ok(insight!.body.includes('5.0'), 'body should mention the price ratio');
});

test('retry-price-mismatch: does NOT fire when the cheap model retries most', () => {
	const ctx = makeCtx();
	ctx.last30Days.modelEfficiency = {
		'gpt-5-mini': { calls: 30, editTurns: 30, oneShotEditTurns: 15, retries: 15, selfCorrections: 0, editToolCalls: 45, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0 },
		'gpt-5': { calls: 30, editTurns: 30, oneShotEditTurns: 28, retries: 2, selfCorrections: 0, editToolCalls: 32, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0 },
	};
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === RETRY_PRICE_ID), undefined, 'worst retrier is the cheaper model — no mismatch');
});

test('retry-price-mismatch: does NOT fire with a single model', () => {
	const ctx = makeCtx();
	ctx.last30Days.modelEfficiency = {
		'gpt-5': { calls: 30, editTurns: 30, oneShotEditTurns: 15, retries: 15, selfCorrections: 0, editToolCalls: 45, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0 },
	};
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === RETRY_PRICE_ID), undefined);
});

// ---------------------------------------------------------------------------
// mode-diversity-low insight tests
// ---------------------------------------------------------------------------

const MODE_DIVERSITY_ID = 'mode-diversity-low';

test('mode-diversity-low: fires when usage is mostly Ask mode', () => {
	const ctx = makeCtx();
	ctx.last30Days.modeUsage.ask = 18;
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === MODE_DIVERSITY_ID);
	assert.ok(insight, 'should fire when ask dominates mode interactions');
	assert.ok(insight!.body.includes('mostly use Ask mode'));
});

test('mode-diversity-low: has an action button opening the Interaction Modes view', () => {
	const ctx = makeCtx();
	ctx.last30Days.modeUsage.ask = 18;
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === MODE_DIVERSITY_ID);
	assert.ok(insight);
	assert.equal(insight!.actionLabel, 'View Interaction Modes');
	assert.equal(insight!.actionCommand, 'aiEngineeringFluency.openActivityTab');
});

test('mode-diversity-low: does NOT fire for CLI-heavy users (CLI counts as agentic usage)', () => {
	const ctx = makeCtx();
	// Mirrors a heavy Copilot CLI user: few in-editor Ask interactions, mostly CLI.
	ctx.last30Days.modeUsage.ask = 268;
	ctx.last30Days.modeUsage.cli = 1123;
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === MODE_DIVERSITY_ID), undefined);
});

test('mode-diversity-low: does NOT fire when Copilot App CLI usage dominates (cliApp)', () => {
	const ctx = makeCtx();
	ctx.last30Days.modeUsage.ask = 100;
	ctx.last30Days.modeUsage.cliApp = 300;
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === MODE_DIVERSITY_ID), undefined);
});

test('mode-diversity-low: does NOT fire when Plan/Custom Agent usage is significant', () => {
	const ctx = makeCtx();
	ctx.last30Days.modeUsage.ask = 40;
	ctx.last30Days.modeUsage.plan = 30;
	ctx.last30Days.modeUsage.customAgent = 30;
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === MODE_DIVERSITY_ID), undefined,
		'plan and custom-agent interactions count as agentic — no false "haven\'t tried Agent mode" claim');
});

test('mode-diversity-low: fires with "haven\'t tried Agent mode" body when no agentic usage at all', () => {
	const ctx = makeCtx();
	ctx.last30Days.modeUsage.ask = 10;
	ctx.last30Days.modeUsage.edit = 8;
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === MODE_DIVERSITY_ID);
	assert.ok(insight, 'should fire when there is no agent/CLI usage and enough interactions');
	assert.ok(insight!.body.includes('haven\'t tried Agent mode'));
});

test('mode-diversity-low: still fires when agentic share is small', () => {
	const ctx = makeCtx();
	ctx.last30Days.modeUsage.ask = 90;
	ctx.last30Days.modeUsage.agent = 5;
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === MODE_DIVERSITY_ID);
	assert.ok(insight, 'should fire when agentic interactions are under 15% of mode interactions');
});

test('mode-diversity-low: does NOT fire with too little data', () => {
	const ctx = makeCtx();
	ctx.last30Days.sessions = 5;
	ctx.last30Days.modeUsage.ask = 5;
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.equal(results.find(i => i.id === MODE_DIVERSITY_ID), undefined);
});

// ---------------------------------------------------------------------------
// corrections insights tests
// ---------------------------------------------------------------------------

function emptyCorrections() {
	return { userCorrections: 0, editRetries: 0, editSelfCorrections: 0, toolErrors: 0, toolErrorsRetried: 0, agentSelfCorrections: 0, escalatedUserCorrections: 0, sessionsWithMoments: 0 };
}

test('corrections-user-pushback: fires at >= 3 user corrections', () => {
	const ctx = makeCtx();
	ctx.last30Days.corrections = { ...emptyCorrections(), userCorrections: 3, sessionsWithMoments: 9, sessionsWithUserCorrections: 2 };
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === 'corrections-user-pushback');
	assert.ok(insight, 'should fire at the threshold');
	assert.match(insight.body, /3 times/);
	assert.match(insight.body, /across 2 sessions/);
	assert.equal(insight.actionCommand, 'aiEngineeringFluency.openCorrectionsTab');
});

test('corrections-user-pushback: does NOT fire below the threshold or without data', () => {
	const below = makeCtx();
	below.last30Days.corrections = { ...emptyCorrections(), userCorrections: 2, sessionsWithMoments: 1 };
	assert.equal(evaluateInsights(below, {}, 7, null).find(i => i.id === 'corrections-user-pushback'), undefined);
	assert.equal(evaluateInsights(makeCtx(), {}, 7, null).find(i => i.id === 'corrections-user-pushback'), undefined);
});

test('corrections-tool-errors: fires at >= 5 tool errors', () => {
	const ctx = makeCtx();
	ctx.last30Days.corrections = { ...emptyCorrections(), toolErrors: 5, toolErrorsRetried: 4, sessionsWithMoments: 3 };
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.ok(results.find(i => i.id === 'corrections-tool-errors'), 'should fire at the threshold');
});

test('corrections-tool-errors: fires on edit retry volume even without tool errors', () => {
	const ctx = makeCtx();
	ctx.last30Days.corrections = { ...emptyCorrections(), editRetries: 7, editSelfCorrections: 3, sessionsWithMoments: 4 };
	const results = evaluateInsights(ctx, {}, 7, null);
	assert.ok(results.find(i => i.id === 'corrections-tool-errors'), 'edit retries + self-corrections >= 10 should fire');
});

test('corrections-tool-errors: does NOT fire on low volume or missing data', () => {
	const low = makeCtx();
	low.last30Days.corrections = { ...emptyCorrections(), toolErrors: 4, editRetries: 4, sessionsWithMoments: 2 };
	assert.equal(evaluateInsights(low, {}, 7, null).find(i => i.id === 'corrections-tool-errors'), undefined);
	assert.equal(evaluateInsights(makeCtx(), {}, 7, null).find(i => i.id === 'corrections-tool-errors'), undefined);
});

test('corrections-user-escalation: fires at >= 2 escalated corrections', () => {
	const ctx = makeCtx();
	ctx.last30Days.corrections = { ...emptyCorrections(), userCorrections: 3, escalatedUserCorrections: 2, sessionsWithMoments: 2, sessionsWithEscalations: 1 };
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === 'corrections-user-escalation');
	assert.ok(insight, 'should fire at the threshold');
	assert.match(insight.body, /2 corrections/);
	assert.match(insight.body, /across 1 session/);
	assert.equal(insight.actionCommand, 'aiEngineeringFluency.openCorrectionsTab');
});

test('corrections-user-escalation: does NOT fire below the threshold or without data', () => {
	const below = makeCtx();
	below.last30Days.corrections = { ...emptyCorrections(), userCorrections: 1, escalatedUserCorrections: 1, sessionsWithMoments: 1 };
	assert.equal(evaluateInsights(below, {}, 7, null).find(i => i.id === 'corrections-user-escalation'), undefined);
	assert.equal(evaluateInsights(makeCtx(), {}, 7, null).find(i => i.id === 'corrections-user-escalation'), undefined);
});

// ---------------------------------------------------------------------------
// repeated-task-skill-candidate insight tests
// ---------------------------------------------------------------------------

function rtReport(maxClusterSize: number) {
	return {
		minClusterSize: 2,
		sessionsScanned: 20,
		clusters: [{
			representativePrompt: 'run the tests and fix the failures',
			sessionCount: maxClusterSize,
			repositories: ['o/r1'],
			sessions: [],
			sharedKeywords: ['run', 'tests', 'fix', 'failures'],
		}],
	};
}

test('repeated-task-skill-candidate: fires when a cluster reaches 3 sessions', () => {
	const ctx = makeCtx();
	ctx.repeatedTasks = rtReport(3);
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === 'repeated-task-skill-candidate');
	assert.ok(insight, 'should fire at sessionCount = 3');
	assert.match(insight.body, /3 sessions/);
	assert.match(insight.body, /run the tests/);
	assert.equal(insight.actionCommand, 'aiEngineeringFluency.openSkillSuggestions');
});

function recurringReport(editors: string[] | undefined, recurrence: { cadence: 'daily' | 'weekly' | 'regular'; activeDays: number; typicalGapDays: number } | undefined) {
	const report = rtReport(4);
	return { ...report, clusters: [{ ...report.clusters[0], editors, recurrence }] };
}

test('repeated-task-automation-candidate: fires only for a recurring task and names the matching schedulers', () => {
	const none = makeCtx();
	none.repeatedTasks = rtReport(4);
	assert.equal(evaluateInsights(none, {}, 7, null).find(i => i.id === 'repeated-task-automation-candidate'), undefined);

	const ctx = makeCtx();
	ctx.repeatedTasks = recurringReport(['Claude Code', 'VS Code'], { cadence: 'weekly', activeDays: 4, typicalGapDays: 7 });
	const insight = evaluateInsights(ctx, {}, 7, null).find(i => i.id === 'repeated-task-automation-candidate');
	assert.ok(insight, 'should fire for a recurring cluster');
	assert.match(insight.body, /about weekly/);
	assert.match(insight.body, /4 different days/);
	assert.match(insight.body, /run the tests/);
	assert.match(insight.body, /Claude Code scheduled tasks or GitHub Copilot automations/);
	assert.equal(insight.actionCommand, 'aiEngineeringFluency.openSkillSuggestions');
});

test('repeated-task-automation-candidate: unknown editors fall back to a scheduled CLI job, with every-N-days phrasing', () => {
	const ctx = makeCtx();
	ctx.repeatedTasks = recurringReport(undefined, { cadence: 'regular', activeDays: 3, typicalGapDays: 3 });
	const insight = evaluateInsights(ctx, {}, 7, null).find(i => i.id === 'repeated-task-automation-candidate');
	assert.ok(insight);
	assert.match(insight.body, /about every 3 days/);
	assert.match(insight.body, /scheduled job that runs your agent's CLI/);
});

test('scheduled-tasks-running: celebrates tasks already on a schedule and names them per platform', () => {
	const none = makeCtx();
	none.repeatedTasks = rtReport(3);
	assert.equal(evaluateInsights(none, {}, 7, null).find(i => i.id === 'scheduled-tasks-running'), undefined);

	const ctx = makeCtx();
	ctx.repeatedTasks = {
		...rtReport(3),
		scheduledTasks: [
			{ name: 'repo-health-scan-daily', platform: 'claude', runCount: 30, activeDays: 30, lastRun: null },
			{ name: 'Dependabot review', platform: 'copilot', runCount: 10, activeDays: 10, lastRun: null },
			{ name: 'weekly-refactor', platform: 'claude', runCount: 4, activeDays: 4, lastRun: null },
			{ name: 'one-more', platform: 'copilot', runCount: 1, activeDays: 1, lastRun: null },
		],
	};
	const insight = evaluateInsights(ctx, {}, 7, null).find(i => i.id === 'scheduled-tasks-running');
	assert.ok(insight, 'should fire when scheduled tasks ran');
	assert.equal(insight.severity, 'celebration');
	assert.match(insight.body, /^4 scheduled tasks ran 45 times/);
	assert.match(insight.body, /"repo-health-scan-daily" \(Claude Code, 30×\)/);
	assert.match(insight.body, /"Dependabot review" \(GitHub Copilot automation, 10×\)/);
	assert.match(insight.body, /and 1 more/);
	assert.doesNotMatch(insight.body, /one-more/);

	const single = makeCtx();
	single.repeatedTasks = { minClusterSize: 2, sessionsScanned: 0, clusters: [], scheduledTasks: [{ name: 'nightly', platform: 'copilot', runCount: 2, activeDays: 2, lastRun: null }] };
	const one = evaluateInsights(single, {}, 7, null).find(i => i.id === 'scheduled-tasks-running');
	assert.match(one!.body, /^1 scheduled task ran 2 times/);
	assert.equal(evaluateInsights(single, {}, 7, null).find(i => i.id === 'repeated-task-skill-candidate'), undefined);
});

test('scheduled-automation-at-risk names stale automations; scheduled-automation-failing names failing ones with their cost', () => {
	const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
	const ctx = makeCtx();
	ctx.repeatedTasks = {
		minClusterSize: 2, sessionsScanned: 0, clusters: [],
		scheduledTasks: [
			{ name: 'stopped', platform: 'claude', runCount: 0, activeDays: 0, lastRun: daysAgo(45), health: 'stale' },
			{ name: 'never', platform: 'copilot', runCount: 0, activeDays: 0, lastRun: null, health: 'stale' },
			{ name: 'broken', platform: 'copilot', runCount: 3, activeDays: 3, lastRun: daysAgo(1), health: 'failing', recentRuns: [{ at: daysAgo(1), ok: false, sessionFile: '/s/a.jsonl', tokens: 1_200_000, costUsd: 3 }, { at: daysAgo(2), ok: false, sessionFile: '/s/b.jsonl', tokens: 300_000, costUsd: 1.25 }, { at: daysAgo(3), ok: true }] },
			{ name: 'flaky', platform: 'claude', runCount: 3, activeDays: 3, lastRun: daysAgo(1), health: 'failing', recentRuns: [{ at: daysAgo(1), ok: false }, { at: daysAgo(2), ok: false }, { at: daysAgo(3), ok: false }] },
			{ name: 'fine', platform: 'claude', runCount: 5, activeDays: 5, lastRun: daysAgo(1), health: 'healthy' },
			{ name: 'off', platform: 'claude', runCount: 0, activeDays: 0, lastRun: daysAgo(90), health: 'disabled' },
		],
	};
	const results = evaluateInsights(ctx, {}, 7, null);
	const insight = results.find(i => i.id === 'scheduled-automation-at-risk');
	assert.ok(insight);
	assert.match(insight.body, /^2 scheduled automations stopped running/);
	assert.match(insight.body, /"stopped" has not run for 45 days/);
	assert.match(insight.body, /"never" has never run/);
	assert.doesNotMatch(insight.body, /"broken"|"flaky"|"fine"|"off"/);

	const failing = results.find(i => i.id === 'scheduled-automation-failing');
	assert.ok(failing);
	assert.equal(failing.allowToast, true, 'a failing job is worth a toast');
	assert.ok(results.indexOf(failing) < results.indexOf(insight), 'ranked above the stale list');
	assert.match(failing.body, /^2 scheduled automations keep failing/);
	assert.match(failing.body, /"broken" failed 2 of its last 3 runs, using 1\.5M tokens \(about \$4\.25\)/);
	assert.match(failing.body, /"flaky" failed 3 of its last 3 runs(?!,)/, 'no cost when no failed run has a known session');
	// Only tasks that ran in the window are celebrated.
	assert.match(results.find(i => i.id === 'scheduled-tasks-running')!.body, /^3 scheduled tasks ran 11 times/);

	const healthy = makeCtx();
	healthy.repeatedTasks = { ...ctx.repeatedTasks, scheduledTasks: ctx.repeatedTasks.scheduledTasks!.filter(t => t.health === 'healthy') };
	assert.equal(evaluateInsights(healthy, {}, 7, null).find(i => i.id === 'scheduled-automation-at-risk'), undefined);
	assert.equal(evaluateInsights(healthy, {}, 7, null).find(i => i.id === 'scheduled-automation-failing'), undefined);
});

test('a scheduled automation that starts failing re-opens its insight once and toasts past the cadence', () => {
	const task = (name: string, health: 'failing' | 'healthy') => ({ name, platform: 'claude' as const, runCount: 3, activeDays: 3, lastRun: null, health, recentRuns: [{ at: '2026-11-20T00:00:00Z', ok: health !== 'failing' }] });
	const now = '2026-11-25T12:00:00.000Z';
	const justNudged = '2026-11-25T11:00:00.000Z';
	const bag: InsightStateBag = { 'scheduled-automation-failing': { status: 'dismissed', firstSurfacedAt: now, lastSurfacedAt: now } };

	// First detection: re-opened even though it was dismissed, and toasted although a toast was just shown.
	const first = reopenFailingAutomationInsight([task('nightly', 'failing'), task('ok', 'healthy')], bag, []);
	assert.deepEqual(first, { reopened: true, nextNotifiedKeys: ['claude:nightly'] });
	assert.equal(bag['scheduled-automation-failing'], undefined);
	const ctx = makeCtx();
	ctx.repeatedTasks = { minClusterSize: 2, sessionsScanned: 0, clusters: [], scheduledTasks: [task('nightly', 'failing')] };
	const evaluated = evaluateInsights(ctx, bag, 7, justNudged);
	const toast = pickToastInsight(evaluated, 7, justNudged, now, first.reopened);
	assert.equal(toast?.id, 'scheduled-automation-failing');
	assert.match(insightToastMessage(toast!), /^⚠️ A scheduled automation keeps failing — "nightly" failed 1 of its last 1 runs/);
	assert.match(insightTooltipTitle(toast!), /keeps failing\n\n"nightly" failed/);

	// Already told: nothing re-opened, and the cadence applies again.
	bag['scheduled-automation-failing'] = { status: 'dismissed', firstSurfacedAt: now, lastSurfacedAt: now };
	const again = reopenFailingAutomationInsight([task('nightly', 'failing')], bag, first.nextNotifiedKeys);
	assert.equal(again.reopened, false);
	assert.equal(bag['scheduled-automation-failing'].status, 'dismissed');
	assert.equal(pickToastInsight(evaluateInsights(ctx, bag, 7, justNudged), 7, justNudged, now, again.reopened), undefined);

	// A refresh with no inventory (read error, empty data.db) must not reset what was notified,
	// or the refresh after it re-opens and toasts the same failure again.
	const empty = reopenFailingAutomationInsight([], bag, again.nextNotifiedKeys);
	assert.deepEqual(empty, { reopened: false, nextNotifiedKeys: ['claude:nightly'] });
	assert.equal(reopenFailingAutomationInsight([task('nightly', 'failing')], bag, empty.nextNotifiedKeys).reopened, false);
	assert.equal(bag['scheduled-automation-failing'].status, 'dismissed');

	// Other insights keep their plain toast and tooltip.
	const plain = { id: 'x', title: 'Try skills', body: 'body' };
	assert.equal(insightToastMessage(plain), '💡 Try skills');
	assert.equal(insightTooltipTitle(plain), 'Try skills');
});

test('curation insights open Tool Curation on Workspace Health, and name the new Skill Suggestions location', () => {
	const stale = { name: 'old-skill', source: 'skill' };
	const curation = makeCtx();
	curation.curationAnalysis = {
		underusedMcpServers: [],
		unusedTools: [stale],
		estimatedPromptBloat: { totalTokens: 3000 },
		windowDays: 30,
	} as unknown as typeof curation.curationAnalysis;
	const results = evaluateInsights(curation, {}, 7, null);
	for (const id of ['high-prompt-bloat', 'stale-skills']) {
		assert.equal(results.find(i => i.id === id)?.actionCommand, 'aiEngineeringFluency.openToolCuration', id);
	}

	const repeated = makeCtx();
	repeated.repeatedTasks = rtReport(3);
	const body = evaluateInsights(repeated, {}, 7, null).find(i => i.id === 'repeated-task-skill-candidate')?.body ?? '';
	assert.doesNotMatch(body, /Tools & Integrations/);
});

test('insight deep-link commands land on the section their action label names', () => {
	// Compiled tests live at <ext>/out/vscode-extension/test/unit, so four levels up is <ext>.
	const source = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'src', 'extension.ts'), 'utf8');
	const registrationOf = (command: string): string => {
		const line = new RegExp(String.raw`"${command}",.*`).exec(source)?.[0];
		assert.ok(line, `${command} must be registered`);
		return line;
	};
	assert.match(registrationOf('aiEngineeringFluency.openSkillSuggestions'), /showUsageAnalysisOnTab\('insights', 'section-skill-suggestions'\)/);
	assert.match(registrationOf('aiEngineeringFluency.openToolCuration'), /showUsageAnalysisOnTab\('health', 'section-tool-curation'\)/);
	assert.match(registrationOf('aiEngineeringFluency.openModelEfficiency'), /showUsageAnalysisOnActivityTab\('section-model-efficiency'\)/);
	// These two name no section at the call site: Tools opens at the top, Activity on its parameter default.
	assert.match(registrationOf('aiEngineeringFluency.openToolsTab'), /showUsageAnalysisOnToolsTab\(\)/);
	assert.match(source, /showUsageAnalysisOnToolsTab\(anchor\?: string\)/);
	assert.match(registrationOf('aiEngineeringFluency.openActivityTab'), /showUsageAnalysisOnActivityTab\(\)/);
	assert.match(source, /showUsageAnalysisOnActivityTab\(anchor = 'section-interaction-modes'\)/);
});

test('insight navigation actions target their destination tabs and sections', () => {
	const missingInstructions = makeCtx();
	missingInstructions.missedPotential = [{
		workspaceName: 'repo',
		workspacePath: 'C:\\repo',
		sessionCount: 3,
		interactionCount: 10,
		nonCopilotFiles: [],
	}];
	assert.equal(
		evaluateInsights(missingInstructions, {}, 7, null).find(i => i.id === 'missing-instructions')?.actionCommand,
		'aiEngineeringFluency.openHealthTab',
	);

	const corrections = makeCtx();
	corrections.last30Days.corrections = { ...emptyCorrections(), userCorrections: 3, sessionsWithMoments: 2 };
	const pushbackInsight = evaluateInsights(corrections, {}, 7, null).find(i => i.id === 'corrections-user-pushback');
	assert.equal(pushbackInsight?.actionCommand, 'aiEngineeringFluency.openCorrectionsTab');
	assert.equal(pushbackInsight?.secondaryActionCommand, 'aiEngineeringFluency.askCopilotAboutCorrections');

	corrections.last30Days.corrections = { ...emptyCorrections(), toolErrors: 5, sessionsWithMoments: 2 };
	assert.equal(
		evaluateInsights(corrections, {}, 7, null).find(i => i.id === 'corrections-tool-errors')?.actionCommand,
		'aiEngineeringFluency.openCorrectionsTab',
	);
});

test('repeated-task-skill-candidate: does NOT fire below 3 sessions or without data', () => {
	const below = makeCtx();
	below.repeatedTasks = rtReport(2);
	assert.equal(evaluateInsights(below, {}, 7, null).find(i => i.id === 'repeated-task-skill-candidate'), undefined);
	assert.equal(evaluateInsights(makeCtx(), {}, 7, null).find(i => i.id === 'repeated-task-skill-candidate'), undefined);
	const empty = makeCtx();
	empty.repeatedTasks = { minClusterSize: 2, sessionsScanned: 20, clusters: [] };
	assert.equal(evaluateInsights(empty, {}, 7, null).find(i => i.id === 'repeated-task-skill-candidate'), undefined);
});

// ---------------------------------------------------------------------------
// Snooze status — the invariant the status-bar insight badge counts against
// ---------------------------------------------------------------------------
// The badge derives its count by filtering the evaluated list for status 'new', the same filter
// the Insights tab's own badge applies, so the two always agree. That only holds while an
// unexpired snooze evaluates to 'snoozed' rather than 'new'.

test('snoozed: an unexpired snooze never evaluates to new', () => {
	const ctx = makeCtx({ autoCompact: 6 });
	const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
	const state = {
		[AUTO_COMPACT_ID]: { status: 'snoozed' as const, firstSurfacedAt: '2026-01-01T00:00:00.000Z', lastSurfacedAt: '2026-01-01T00:00:00.000Z', snoozeUntil: future },
	};
	const insight = evaluateInsights(ctx, state, 7, null).find(i => i.id === AUTO_COMPACT_ID);
	assert.equal(insight?.status, 'snoozed');
});

test('snoozed: an expired snooze resurfaces as new when a toast is allowed', () => {
	const ctx = makeCtx({ autoCompact: 6 });
	const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
	const state = {
		[AUTO_COMPACT_ID]: { status: 'snoozed' as const, firstSurfacedAt: '2026-01-01T00:00:00.000Z', lastSurfacedAt: '2026-01-01T00:00:00.000Z', snoozeUntil: past },
	};
	const insight = evaluateInsights(ctx, state, 7, null).find(i => i.id === AUTO_COMPACT_ID);
	assert.equal(insight?.status, 'new');
});

// ---------------------------------------------------------------------------
// Surface-aware context insights: agent-first surfaces have no # references
// ---------------------------------------------------------------------------

test('context-reference nudges are not shown to a user who works agent-first', () => {
	const CONTEXT_NUDGES = ['no-context-refs', 'low-context-diversity', 'only-using-file-refs'];
	const nudgesFor = (byEditor: Record<string, number>, fileRefs: number) => {
		const ctx = makeCtx();
		ctx.last30Days.modeUsage.cliApp = 300;
		ctx.last30Days.interactionsByEditor = byEditor;
		ctx.last30Days.contextReferences.file = fileRefs;
		return evaluateInsights(ctx, {}, 7, null).map(r => r.id).filter(id => CONTEXT_NUDGES.includes(id));
	};
	// Entirely in the Copilot app: nothing to nudge, whatever the reference counts are.
	assert.deepEqual(nudgesFor({ 'Copilot CLI': 300 }, 0), []);
	assert.deepEqual(nudgesFor({ 'Copilot CLI': 300 }, 25), []);
	// Mostly in VS Code: the nudges still apply.
	assert.deepEqual(nudgesFor({ 'VS Code': 250, 'Copilot CLI': 50 }, 0).sort(), ['low-context-diversity', 'no-context-refs']);
	assert.deepEqual(nudgesFor({ 'VS Code': 250, 'Copilot CLI': 50 }, 25), ['only-using-file-refs']);
});
