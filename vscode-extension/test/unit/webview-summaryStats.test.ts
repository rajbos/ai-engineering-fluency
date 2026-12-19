import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';

import {
	aggregateActualUsageStats,
	aggregateModeStats,
	aggregateTokenStats,
	buildSummaryStats,
	getEffortDisplayName,
	getModeTextColor,
	getWallTimeMs,
	formatWallTime,
	getCacheHitRate,
	getSessionTokenTotal,
	getTokensPerTurn,
	getTurnTokenTotal,
	getTopEntries,
	type SummaryStatsSource,
	type SummaryStatsTurn,
} from '../../src/webview/logviewer/summaryStats';

const noRefs = () => ({
	file: 0, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0, workspace: 0, terminal: 0, vscode: 0,
	terminalLastCommand: 0, terminalSelection: 0, clipboard: 0, changes: 0, outputPanel: 0, problemsPanel: 0,
	pullRequest: 0, byKind: {}, copilotInstructions: 0, agentsMd: 0, byPath: {},
});

function turn(overrides: Partial<SummaryStatsTurn> = {}): SummaryStatsTurn {
	return {
		mode: 'agent', toolCalls: [], mcpTools: [],
		inputTokensEstimate: 0, outputTokensEstimate: 0, thinkingTokensEstimate: 0,
		...overrides,
	};
}

function session(turns: SummaryStatsTurn[], overrides: Partial<SummaryStatsSource> = {}): SummaryStatsSource {
	return { turns, contextReferences: noRefs(), ...overrides };
}

describe('getTopEntries / getEffortDisplayName', () => {
	test('sorts descending and truncates to the limit', () => {
		assert.deepEqual(getTopEntries({ a: 1, b: 5, c: 3, d: 4 }, 2), [{ key: 'b', value: 5 }, { key: 'd', value: 4 }]);
	});
	test('handles undefined map', () => {
		assert.deepEqual(getTopEntries(undefined), []);
	});
	test('maps xhigh to a friendly name and passes others through', () => {
		assert.equal(getEffortDisplayName('xhigh'), 'Extra High');
		assert.equal(getEffortDisplayName('medium'), 'medium');
	});
});

describe('aggregateTokenStats', () => {
	test('empty session yields zeros and an em-dash effort label', () => {
		const s = aggregateTokenStats(session([]));
		assert.equal(s.totalTokens, 0);
		assert.equal(s.totalSubAgentCalls, 0);
		assert.equal(s.turnsWithThinking, 0);
		assert.equal(s.usageToolTotal, 0);
		assert.deepEqual(s.usageTopTools, []);
		assert.equal(s.usageContextTotal, 0);
		assert.equal(s.effortDefaultLabel, '—');
		assert.equal(s.effortSummary, '');
		assert.equal(s.sessionEffort, undefined);
	});

	test('sums input+output+thinking and counts thinking turns and sub-agents', () => {
		const s = aggregateTokenStats(session([
			turn({ inputTokensEstimate: 10, outputTokensEstimate: 5, thinkingTokensEstimate: 3, toolCalls: [{}, { isSubAgent: true }] }),
			turn({ inputTokensEstimate: 1, outputTokensEstimate: 1, mcpTools: [{}, {}] }),
		]));
		assert.equal(s.totalTokens, 20);
		assert.equal(s.totalThinkingTokens, 3);
		assert.equal(s.turnsWithThinking, 1);
		assert.equal(s.totalSubAgentCalls, 1);
		// Without usageAnalysis, tool total excludes sub-agents and MCP falls back to per-turn counts.
		assert.equal(s.usageToolTotal, 1);
		assert.equal(s.usageMcpTotal, 2);
		assert.deepEqual(s.usageTopTools, []);
	});

	test('prefers usageAnalysis totals, limits top lists to 3, and uses its context refs', () => {
		const refs = { ...noRefs(), file: 2, symbol: 1, copilotInstructions: 4 };
		const s = aggregateTokenStats(session([turn()], {
			contextReferences: { ...noRefs(), file: 99 },
			usageAnalysis: {
				toolCalls: { total: 12, byTool: { a: 1, b: 2, c: 3, d: 4 } },
				mcpTools: { total: 7, byServer: {}, byTool: { x: 7 } },
				contextReferences: refs,
			},
		}));
		assert.equal(s.usageToolTotal, 12);
		assert.deepEqual(s.usageTopTools.map(t => t.key), ['d', 'c', 'b']);
		assert.equal(s.usageMcpTotal, 7);
		assert.deepEqual(s.usageTopMcpTools, [{ key: 'x', value: 7 }]);
		assert.equal(s.usageContextTotal, 7);
		assert.equal(s.usageContextImplicit, 4);
		assert.equal(s.usageContextExplicit, 3);
	});

	test('derives effort labels from thinkingEffort, falling back to the first key', () => {
		const base = {
			toolCalls: { total: 0, byTool: {} }, mcpTools: { total: 0, byServer: {}, byTool: {} }, contextReferences: noRefs(),
		};
		const withDefault = aggregateTokenStats(session([], { usageAnalysis: { ...base, thinkingEffort: { byEffort: { xhigh: 2, low: 1 }, switchCount: 1, defaultEffort: 'low' } } }));
		assert.equal(withDefault.effortDefaultLabel, 'low');
		assert.equal(withDefault.effortSummary, 'Extra High: 2, low: 1');
		const noDefault = aggregateTokenStats(session([], { usageAnalysis: { ...base, thinkingEffort: { byEffort: { xhigh: 2 }, switchCount: 0, defaultEffort: null } } }));
		assert.equal(noDefault.effortDefaultLabel, 'Extra High');
	});
});

describe('aggregateActualUsageStats', () => {
	test('session with no actual usage at all', () => {
		const s = aggregateActualUsageStats(session([turn(), turn()]));
		assert.equal(s.hasAnyActualUsage, false);
		assert.equal(s.hasSessionActualOnly, false);
		assert.equal(s.actualTotal, 0);
		assert.deepEqual(s.turnsWithActual, []);
		assert.deepEqual(s.aggregatedBreakdown, {});
	});

	test('session-level actual tokens only (no per-turn usage)', () => {
		const s = aggregateActualUsageStats(session([turn()], { actualTokens: 500 }));
		assert.equal(s.hasAnyActualUsage, false);
		assert.equal(s.hasSessionActualOnly, true);
		assert.equal(s.sessionActualTokens, 500);
		assert.equal(s.actualTotal, 0);
	});

	test('per-turn usage suppresses the session-only flag and sums prompt/completion', () => {
		const s = aggregateActualUsageStats(session([
			turn({ actualUsage: { promptTokens: 100, completionTokens: 20 } }),
			turn(),
			turn({ actualUsage: { promptTokens: 50, completionTokens: 5 } }),
		], { actualTokens: 999 }));
		assert.equal(s.hasAnyActualUsage, true);
		assert.equal(s.hasSessionActualOnly, false);
		assert.equal(s.turnsWithActual.length, 2);
		assert.equal(s.actualPromptTotal, 150);
		assert.equal(s.actualCompletionTotal, 25);
		assert.equal(s.actualTotal, 175);
		assert.equal(s.sessionActualTokens, 999);
	});

	test('aggregates prompt-token breakdown by category|label with rounded token deduction', () => {
		const s = aggregateActualUsageStats(session([
			turn({ actualUsage: { promptTokens: 101, completionTokens: 0, promptTokenDetails: [{ category: 'system', label: 'Instructions', percentageOfPrompt: 50 }] } }),
			turn({ actualUsage: { promptTokens: 200, completionTokens: 0, promptTokenDetails: [
				{ category: 'system', label: 'Instructions', percentageOfPrompt: 25 },
				{ category: 'user', label: 'Files', percentageOfPrompt: 10 },
			] } }),
		]));
		assert.deepEqual(Object.keys(s.aggregatedBreakdown).sort(), ['system|Instructions', 'user|Files']);
		assert.deepEqual(s.aggregatedBreakdown['system|Instructions'], {
			category: 'system', label: 'Instructions', totalTokens: Math.round(50.5) + 50, totalPct: 75, count: 2,
		});
		assert.equal(s.aggregatedBreakdown['user|Files'].totalTokens, 20);
	});
});

describe('aggregateModeStats', () => {
	test('empty session has no entries and an em-dash primary mode', () => {
		const s = aggregateModeStats(session([]));
		assert.deepEqual(s.modeEntries, []);
		assert.equal(s.totalModeTurns, 0);
		assert.equal(s.primaryModeLabel, '—');
		assert.equal(s.modeSubLabel, '0 turns');
	});

	test('single turn uses the singular label', () => {
		const s = aggregateModeStats(session([turn({ mode: 'ask' })]));
		assert.equal(s.primaryModeLabel, '💬 Ask');
		assert.equal(s.modeSubLabel, '1 turn');
	});

	test('single mode across several turns is not "mixed"', () => {
		const s = aggregateModeStats(session([turn({ mode: 'plan' }), turn({ mode: 'plan' })]));
		assert.equal(s.primaryModeLabel, '📋 Plan');
		assert.equal(s.modeSubLabel, '2 turns');
	});

	test('mixed modes are sorted by count descending with the top one as primary', () => {
		const s = aggregateModeStats(session([
			turn({ mode: 'agent' }), turn({ mode: 'customAgent' }), turn({ mode: 'customAgent' }), turn({ mode: 'ask' }),
		]));
		assert.deepEqual(s.modeEntries[0], ['customAgent', 2]);
		assert.equal(s.modeEntries.length, 3);
		assert.equal(s.totalModeTurns, 4);
		assert.equal(s.primaryModeLabel, '⚡ Custom Agent');
		assert.equal(s.modeSubLabel, 'mixed across 4 turns');
	});
});

describe('buildSummaryStats', () => {
	test('maps every field of the three aggregates onto SummaryStats', () => {
		const data = session([
			turn({ mode: 'agent', inputTokensEstimate: 10, outputTokensEstimate: 5, thinkingTokensEstimate: 2, toolCalls: [{ isSubAgent: true }],
				actualUsage: { promptTokens: 30, completionTokens: 4 } }),
			turn({ mode: 'ask' }),
		], { actualTokens: 77 });
		const tokenStats = aggregateTokenStats(data);
		const actualStats = aggregateActualUsageStats(data);
		const modeStats = aggregateModeStats(data);
		const stats = buildSummaryStats(tokenStats, actualStats, modeStats);

		assert.equal(stats.totalTokens, 17);
		assert.equal(stats.totalThinkingTokens, 2);
		assert.equal(stats.totalSubAgentCalls, 1);
		assert.equal(stats.turnsWithThinking, 1);
		assert.equal(stats.hasAnyActualUsage, true);
		assert.equal(stats.hasSessionActualOnly, false);
		assert.equal(stats.actualTotal, 34);
		assert.equal(stats.actualPromptTotal, 30);
		assert.equal(stats.actualCompletionTotal, 4);
		assert.equal(stats.sessionActualTokens, 77);
		assert.equal(stats.totalModeTurns, 2);
		assert.equal(stats.modeSubLabel, 'mixed across 2 turns');
		assert.equal(stats.effortDefaultLabel, '—');
		assert.equal(stats.usageToolTotal, tokenStats.usageToolTotal);
		assert.deepEqual(stats.modeEntries, modeStats.modeEntries);
		// Only the declared SummaryStats fields are carried over, not the heavier aggregate payloads.
		assert.equal('aggregatedBreakdown' in stats, false);
		assert.equal('turnsWithActual' in stats, false);
	});

	test('empty / no-actual-usage session produces a fully zeroed stats object', () => {
		const data = session([]);
		const stats = buildSummaryStats(aggregateTokenStats(data), aggregateActualUsageStats(data), aggregateModeStats(data));
		assert.equal(stats.totalTokens, 0);
		assert.equal(stats.hasAnyActualUsage, false);
		assert.equal(stats.hasSessionActualOnly, false);
		assert.equal(stats.actualTotal, 0);
		assert.deepEqual(stats.modeEntries, []);
		assert.equal(stats.primaryModeLabel, '—');
		assert.equal(stats.sessionEffort, undefined);
	});
});

describe('getModeTextColor', () => {
	test('uses dark text on the light cli and plan badges', () => {
		for (const mode of ['cli', 'plan']) {
			assert.equal(getModeTextColor(mode), '#0b1220');
		}
	});

	test('uses white text on the darker badges and unknown modes', () => {
		for (const mode of ['ask', 'agent', 'customAgent', 'unknown']) {
			assert.equal(getModeTextColor(mode), '#ffffff');
		}
	});
});

describe('wall time', () => {
	test('is the span between first and last interaction', () => {
		assert.equal(getWallTimeMs('2026-03-14T09:10:00Z', '2026-03-14T09:22:00Z'), 12 * 60_000);
	});

	test('is null when a timestamp is missing, invalid or the span is negative', () => {
		assert.equal(getWallTimeMs(null, '2026-03-14T09:22:00Z'), null);
		assert.equal(getWallTimeMs('2026-03-14T09:10:00Z', undefined), null);
		assert.equal(getWallTimeMs('nope', '2026-03-14T09:22:00Z'), null);
		assert.equal(getWallTimeMs('2026-03-14T09:22:00Z', '2026-03-14T09:10:00Z'), null);
	});

	test('formats seconds, minutes and hours', () => {
		assert.equal(formatWallTime(null), '—');
		assert.equal(formatWallTime(45_000), '45s');
		assert.equal(formatWallTime(12 * 60_000), '12m');
		assert.equal(formatWallTime(64 * 60_000), '1h 04m');
	});
});

describe('getCacheHitRate', () => {
	test('is cached tokens as a percentage of prompt tokens', () => {
		assert.equal(getCacheHitRate(2_100, 10_000), 21);
	});

	test('is null without cached tokens or a prompt total', () => {
		assert.equal(getCacheHitRate(0, 100), null);
		assert.equal(getCacheHitRate(undefined, 100), null);
		assert.equal(getCacheHitRate(50, 0), null);
		assert.equal(getCacheHitRate(50, undefined), null);
	});

	test('is capped at 100', () => {
		assert.equal(getCacheHitRate(150, 100), 100);
	});
});

describe('getTokensPerTurn', () => {
	test('rounds the average', () => {
		assert.equal(getTokensPerTurn(10, 3), 3);
		assert.equal(getTokensPerTurn(9_840, 3), 3_280);
	});

	test('is null with no tokens or no turns', () => {
		assert.equal(getTokensPerTurn(0, 3), null);
		assert.equal(getTokensPerTurn(100, 0), null);
	});
});

describe('getTurnTokenTotal', () => {
	test('a partly recorded session adds the estimates of turns without actual usage', () => {
		const turns = [
			turn({ inputTokensEstimate: 1, outputTokensEstimate: 1, actualUsage: { promptTokens: 500, completionTokens: 50 } }),
			turn({ inputTokensEstimate: 30, outputTokensEstimate: 20, thinkingTokensEstimate: 4 }),
		];
		assert.deepEqual(getTurnTokenTotal(turns), { total: 604, allActual: false });
	});

	test('fully recorded turns stay actual; a turn with no tokens at all does not count as an estimate', () => {
		const turns = [
			turn({ actualUsage: { promptTokens: 500, completionTokens: 50 } }),
			turn(),
		];
		assert.deepEqual(getTurnTokenTotal(turns), { total: 550, allActual: true });
	});
});

describe('getSessionTokenTotal', () => {
	const recordedThenUnanswered = [
		turn({ actualUsage: { promptTokens: 500, completionTokens: 50 } }),
		turn({ inputTokensEstimate: 30 }),
	];
	const stats = { hasAnyActualUsage: true, actualTotal: 550, hasSessionActualOnly: false, sessionActualTokens: 0, totalTokens: 30 };

	test('Claude: an unanswered prompt\'s estimate is not added, and the total stays actual', () => {
		assert.deepEqual(getSessionTokenTotal({ editorName: 'Claude Code', turns: recordedThenUnanswered }, stats), { total: 550, actual: true });
	});

	test('Antigravity: turns without actual usage add their estimates and the total is estimated', () => {
		assert.deepEqual(getSessionTokenTotal({ editorName: 'Antigravity', turns: recordedThenUnanswered }, stats), { total: 580, actual: false });
	});

	test('debug-log counts win over turn usage', () => {
		assert.deepEqual(getSessionTokenTotal({ editorName: 'Antigravity', turns: recordedThenUnanswered, debugLogInputTokens: 900, debugLogOutputTokens: 100 }, stats), { total: 1000, actual: true });
	});
});
