import test from 'node:test';
import * as assert from 'node:assert/strict';

import modelPricingData from '../modelPricing.json';
import { buildWrappedData, isWrappedSeason, pickArchetype, wrappedPeriodWindows, TOKENS_PER_NOVEL, type WrappedBuildOptions, type WrappedSessionInput } from '../wrappedBuilder';
import type { SessionFileCache, SessionUsageAnalysis } from '../types';

const NOW = new Date(2026, 11, 9, 12, 0, 0);
const PRICING = { 'model-a': { inputCostPerMillion: 1, outputCostPerMillion: 10 } };
const OPTIONS: WrappedBuildOptions = {
	now: NOW,
	modelPricing: PRICING,
	toolNameMap: { read_file: 'Read File' },
	localHour: ms => new Date(ms).getUTCHours(),
};

function analysis(overrides: Partial<SessionUsageAnalysis> = {}): SessionUsageAnalysis {
	return {
		toolCalls: { total: 0, byTool: {} },
		modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0 },
		contextReferences: {
			file: 0, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0, workspace: 0, terminal: 0, vscode: 0,
			terminalLastCommand: 0, terminalSelection: 0, clipboard: 0, changes: 0, outputPanel: 0, problemsPanel: 0, pullRequest: 0,
			byKind: {}, copilotInstructions: 0, agentsMd: 0, byPath: {},
		},
		mcpTools: { total: 0, byServer: {}, byTool: {} },
		...overrides,
	} as SessionUsageAnalysis;
}

/** A usage analysis with the given prompts per mode and none in the others. */
function promptsIn(modeUsage: Partial<SessionUsageAnalysis['modeUsage']>): SessionUsageAnalysis {
	return analysis({ modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0, ...modeUsage } });
}

/** A session with one rollup per given day; tokens split evenly between input and output. */
function session(days: Record<string, number>, extra: Partial<SessionFileCache> = {}, model = 'model-a'): SessionFileCache {
	const total = Object.values(days).reduce((sum, tokens) => sum + tokens, 0);
	const usage = (tokens: number) => ({ [model]: { inputTokens: tokens / 2, outputTokens: tokens / 2, sessions: 1 } });
	const dailyRollups: NonNullable<SessionFileCache['dailyRollups']> = {};
	for (const [day, tokens] of Object.entries(days)) {
		dailyRollups[day] = { tokens, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: usage(tokens) };
	}
	return { tokens: total, interactions: 2 * Object.keys(days).length, modelUsage: usage(total), mtime: NOW.getTime(), dailyRollups, ...extra };
}

function input(sessionData: SessionFileCache, editor = 'VS Code', sessionFile?: string): WrappedSessionInput {
	return { editor, session: sessionData, sessionFile };
}

test('wrappedPeriodWindows: in December the year runs from January 1 to today', () => {
	const [year, last90, last30] = wrappedPeriodWindows(NOW);
	assert.deepEqual(year, { id: 'year', year: 2026, startDay: '2026-01-01', endDay: '2026-12-09' });
	assert.deepEqual(last90, { id: 'last90', startDay: '2026-09-11', endDay: '2026-12-09' });
	assert.deepEqual(last30, { id: 'last30', startDay: '2026-11-10', endDay: '2026-12-09' });
});

test('wrappedPeriodWindows: in January the year that just ended is reviewed, in full', () => {
	const [year] = wrappedPeriodWindows(new Date(2027, 0, 5, 9, 0, 0));
	assert.deepEqual(year, { id: 'year', year: 2026, startDay: '2026-01-01', endDay: '2026-12-31' });
});

test('wrappedPeriodWindows: the year that ended stays under review until December 1', () => {
	const ended = { id: 'year', year: 2026, startDay: '2026-01-01', endDay: '2026-12-31' };
	for (const now of [new Date(2027, 0, 1, 0, 0, 0), new Date(2027, 0, 31, 23, 59, 59), new Date(2027, 1, 1, 0, 0, 0), new Date(2027, 10, 30, 23, 59, 59)]) {
		assert.deepEqual(wrappedPeriodWindows(now)[0], ended, now.toString());
	}
	assert.deepEqual(wrappedPeriodWindows(new Date(2027, 11, 1, 0, 0, 0))[0], { id: 'year', year: 2027, startDay: '2027-01-01', endDay: '2027-12-01' });
});

test('isWrappedSeason: December and January only', () => {
	const inSeason = Array.from({ length: 12 }, (_, month) => month).filter(month => isWrappedSeason(new Date(2027, month, 15)));
	assert.deepEqual(inSeason, [0, 11]);
	assert.equal(isWrappedSeason(new Date(2027, 0, 31, 23, 59, 59)), true);
	assert.equal(isWrappedSeason(new Date(2027, 1, 1, 0, 0, 0)), false);
	assert.equal(isWrappedSeason(new Date(2027, 10, 30, 23, 59, 59)), false);
	assert.equal(isWrappedSeason(new Date(2027, 11, 1, 0, 0, 0)), true);
});

test('buildWrappedData: no sessions gives empty periods and defaults to the year', () => {
	const data = buildWrappedData([], OPTIONS);
	assert.equal(data.defaultPeriod, 'year');
	const year = data.periods.year;
	assert.equal(year.totals.tokens, 0);
	assert.equal(year.totals.sessions, 0);
	assert.equal(year.peakDay, null);
	assert.equal(year.streak, null);
	assert.equal(year.journey, null);
	assert.equal(year.rhythm.topWeekday, -1);
	assert.equal(year.rhythm.peakHour, -1);
	assert.equal(year.rhythm.chronotype, null);
	assert.equal(year.archetype.id, 'pairProgrammer');
	assert.equal(year.dailyTokens.length, 343, 'one entry per day from January 1 to December 9');
	assert.equal(data.periods.last30.dailyTokens.length, 30);
	assert.equal(data.periods.last90.dailyTokens.length, 90);
});

test('buildWrappedData: totals, per-day series, peak day and period membership', () => {
	const data = buildWrappedData([
		input(session({ '2026-03-02': 1000, '2026-03-03': 3000 }), 'VS Code', '/logs/a.json'),
		input(session({ '2026-12-01': 2000 }), 'Claude Code', '/logs/b.jsonl'),
		input(session({ '2025-12-31': 9000 }), 'VS Code', '/logs/old.json'),
	], OPTIONS);
	const year = data.periods.year;
	assert.equal(year.totals.tokens, 6000, 'last year\'s session is outside the window');
	assert.equal(year.totals.sessions, 2, 'a two-day session counts once');
	assert.equal(year.totals.activeDays, 3);
	assert.equal(year.totals.novels, 6000 / TOKENS_PER_NOVEL);
	assert.deepEqual(year.peakDay, { date: '2026-03-03', tokens: 3000 });
	assert.equal(year.dailyTokens[60], 1000, 'March 2 is day index 60');
	assert.equal(year.dailyTokens[61], 3000);
	assert.equal(year.dailyTokens.reduce((sum, tokens) => sum + tokens, 0), 6000);
	// 3,000 input at $1/M + 3,000 output at $10/M.
	assert.ok(Math.abs(year.totals.costUsd - 0.033) < 1e-9);
	assert.ok(year.totals.co2Grams > 0);
	assert.equal(data.periods.last30.totals.tokens, 2000);
	assert.equal(data.periods.last30.totals.sessions, 1);
	assert.equal(data.defaultPeriod, 'year');
});

test('buildWrappedData: actual tokens win over the estimate, per day', () => {
	const cache = session({ '2026-05-04': 100 });
	cache.actualTokens = 500;
	cache.dailyRollups!['2026-05-04'].actualTokens = 500;
	const year = buildWrappedData([input(cache)], OPTIONS).periods.year;
	assert.equal(year.totals.tokens, 500);
});

test('buildWrappedData: a session without rollups lands on its last activity day', () => {
	const cache: SessionFileCache = {
		tokens: 700, interactions: 3, mtime: NOW.getTime(), lastInteraction: new Date(2026, 5, 10, 15, 0, 0).toISOString(),
		modelUsage: { 'model-a': { inputTokens: 350, outputTokens: 350, sessions: 1 } },
	};
	const year = buildWrappedData([input(cache)], OPTIONS).periods.year;
	assert.deepEqual(year.peakDay, { date: '2026-06-10', tokens: 700 });
});

test('buildWrappedData: sessions with no tokens or no interactions are left out', () => {
	const empty = session({ '2026-04-01': 0 });
	const noTurns = session({ '2026-04-02': 400 }, { interactions: 0 });
	const year = buildWrappedData([input(empty), input(noTurns)], OPTIONS).periods.year;
	assert.equal(year.totals.tokens, 0);
	assert.equal(year.totals.sessions, 0);
});

test('buildWrappedData: a sub-agent transcript adds tokens but is not a session', () => {
	const parent = session({ '2026-04-01': 1000 });
	const child = session({ '2026-04-01': 500 }, { interactions: 0 });
	const year = buildWrappedData([
		input(parent, 'Claude Code', '/p/s1.jsonl'),
		input(child, 'Claude Code', '/p/s1/subagents/agent-1.jsonl'),
	], OPTIONS).periods.year;
	assert.equal(year.totals.tokens, 1500);
	assert.equal(year.totals.sessions, 1);
});

test('buildWrappedData: rankings are sorted, share the period total and merge display names', () => {
	const year = buildWrappedData([
		input(session({ '2026-02-02': 3000 }, { repository: 'https://github.com/acme/api.git' }, 'model-a'), 'VS Code', '/a'),
		input(session({ '2026-02-03': 1000 }, { repository: 'git@github.com:acme/api.git' }, 'model-b'), 'Claude Code', '/b'),
		input(session({ '2026-02-04': 1000 }, {}, 'model-b'), 'Claude Code', '/c'),
		input(session({ '2026-02-05': 500 }, { repository: 'api' }, 'model-b'), 'Copilot App', '/d'),
	], OPTIONS).periods.year;
	assert.deepEqual(year.models.map(m => [m.name, m.value]), [['model-a', 3000], ['model-b', 2500]]);
	assert.equal(year.models[0].share, 3000 / 5500);
	assert.equal(year.modelCount, 2);
	assert.deepEqual(year.editors.map(e => [e.name, e.value]), [['VS Code', 3000], ['Claude Code', 2000], ['Copilot App', 500]]);
	assert.deepEqual(year.repositories.map(r => [r.name, r.value]), [['acme/api', 4500]], 'remote spellings and the bare folder name are one repository; Unknown is not ranked');
	assert.equal(year.repositories[0].share, 1);
	assert.equal(year.repositoryCount, 1);
});

test('buildWrappedData: model families and products group the detailed rankings', () => {
	const year = buildWrappedData([
		input(session({ '2026-02-02': 3000 }, {}, 'claude-opus-4.5'), 'VS Code', '/a'),
		input(session({ '2026-02-03': 1000 }, {}, 'claude-opus-4.6'), 'Copilot CLI', '/b'),
		input(session({ '2026-02-04': 2000 }, {}, 'claude-sonnet-4.5'), 'Claude Code', '/c'),
	], OPTIONS).periods.year;
	assert.deepEqual(year.modelFamilies?.map(m => [m.name, m.value]), [['Claude Opus', 4000], ['Claude Sonnet', 2000]]);
	assert.equal(year.models.length, 3, 'the version list stays as it was');
	assert.deepEqual(year.products?.map(p => [p.name, p.value]), [['GitHub Copilot', 4000], ['Claude', 2000]]);
	assert.deepEqual(year.editors.map(e => e.name), ['VS Code', 'Claude Code', 'Copilot CLI']);
});

test('buildWrappedData: models are ranked by friendly name, with two spellings of one model as one entry', () => {
	const year = buildWrappedData([
		input(session({ '2026-02-02': 3000 }, {}, 'claude-opus-4.6'), 'VS Code', '/a'),
		input(session({ '2026-02-03': 1000 }, {}, 'claude-opus-4-6'), 'Claude Code', '/b'),
		input(session({ '2026-02-04': 2000 }, {}, 'gpt-4o'), 'VS Code', '/c'),
		input(session({ '2026-02-05': 500 }, {}, 'acme-private-model'), 'VS Code', '/d'),
	], { ...OPTIONS, modelPricing: modelPricingData.pricing as WrappedBuildOptions['modelPricing'] }).periods.year;
	assert.deepEqual(year.models.map(m => [m.name, m.value]), [['Claude Opus 4.6', 4000], ['GPT-4o', 2000], ['acme-private-model', 500]]);
	assert.equal(year.modelCount, 3);
	// The shareable card drops names by comparing them with `models`, so both must use the same spelling.
	assert.deepEqual(year.unlistedModelNames, ['Acme Private Model', 'acme-private-model']);
});

test('buildWrappedData: a family that took off in the last 90 days of the year is the rising one', () => {
	const year = buildWrappedData([
		input(session({ '2026-03-02': 9000, '2026-10-01': 1000 }, {}, 'claude-sonnet-4.5'), 'VS Code', '/a'),
		input(session({ '2026-03-03': 1000 }, {}, 'claude-opus-4.5'), 'VS Code', '/b'),
		input(session({ '2026-11-02': 3000 }, {}, 'claude-opus-4.6'), 'VS Code', '/c'),
	], OPTIONS).periods.year;
	// Before 2026-09-11: Sonnet 9000, Opus 1000. From then on: Sonnet 1000, Opus 3000.
	assert.deepEqual(year.modelHighlights?.rising, { name: 'Claude Opus', earlierShare: 0.1, recentShare: 0.75, recentDays: 90 });
	assert.equal(year.modelFamilyCount, 2);
	assert.equal(year.modelCount, 3);
});

test('buildWrappedData: a family first used in the closing stretch is rising from zero; none without earlier usage', () => {
	const year = buildWrappedData([
		input(session({ '2026-03-02': 5000 }, {}, 'claude-sonnet-4.5'), 'VS Code', '/a'),
		input(session({ '2026-12-01': 5000 }, {}, 'gpt-5.1-codex'), 'VS Code', '/b'),
	], OPTIONS).periods.year;
	assert.equal(year.modelHighlights?.rising?.name, 'GPT Codex');
	assert.equal(year.modelHighlights?.rising?.earlierShare, 0);
	const recentOnly = buildWrappedData([input(session({ '2026-12-01': 5000 }, {}, 'claude-sonnet-4.5'), 'VS Code', '/a')], OPTIONS).periods.year;
	assert.equal(recentOnly.modelHighlights?.rising, null, 'nothing before the stretch, nothing to compare');
});

test('buildWrappedData: a small family used on a few days is the one tried, counted by sessions and days', () => {
	const year = buildWrappedData([
		input(session({ '2026-02-02': 50_000, '2026-04-04': 50_000 }, {}, 'claude-sonnet-4.5'), 'VS Code', '/a'),
		input(session({ '2026-05-10': 500 }, {}, 'deepseek-v3'), 'VS Code', '/b'),
		input(session({ '2026-05-10': 500, '2026-05-12': 500 }, {}, 'deepseek-v3.1'), 'VS Code', '/c'),
		input(session({ '2026-06-01': 300 }, {}, 'gemini-2.5-pro'), 'VS Code', '/d'),
	], OPTIONS).periods.year;
	assert.deepEqual(year.modelHighlights?.tried, { name: 'DeepSeek', sessions: 2, days: 2, firstDay: '2026-05-10', lastDay: '2026-05-12' });
	assert.notEqual(year.modelHighlights?.tried?.name, 'Claude Sonnet', 'the top family is never a side quest');
});

test('buildWrappedData: no family is "tried" when every one is a big share or used on many days', () => {
	const days = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`2026-03-${String(i + 1).padStart(2, '0')}`, 100]));
	const year = buildWrappedData([
		input(session({ '2026-02-02': 10_000 }, {}, 'claude-sonnet-4.5'), 'VS Code', '/a'),
		input(session(days, {}, 'deepseek-v3'), 'VS Code', '/b'),
		input(session({ '2026-05-10': 5000 }, {}, 'gemini-2.5-pro'), 'VS Code', '/c'),
	], OPTIONS).periods.year;
	assert.equal(year.modelHighlights?.tried, null);
});

test('buildWrappedData: spend per product and editor uses API list prices and adds up to the total', () => {
	const pricing = {
		'model-a': { inputCostPerMillion: 1, outputCostPerMillion: 10, copilotPricing: { inputCostPerMillion: 100, outputCostPerMillion: 100 } },
	};
	const year = buildWrappedData([
		input(session({ '2026-03-01': 2_000_000 }), 'VS Code', '/a'),
		input(session({ '2026-03-02': 1_000_000 }), 'Copilot CLI', '/b'),
		input(session({ '2026-03-03': 2_000_000 }), 'Claude Code', '/c'),
	], { ...OPTIONS, modelPricing: pricing }).periods.year;
	const spend = year.spend;
	assert.ok(spend);
	// 1M in + 1M out at $1 / $10 is $11, at API rates even on Copilot surfaces.
	assert.deepEqual(spend.editors.map(e => [e.name, e.value]), [['Claude Code', 11], ['VS Code', 11], ['Copilot CLI', 5.5]]);
	assert.deepEqual(spend.products.map(p => [p.name, p.value]), [['GitHub Copilot', 16.5], ['Claude', 11]]);
	assert.equal(spend.products[0].share, 0.6);
	assert.equal(year.totals.costUsd, 27.5);
});

test('buildWrappedData: editors whose models have no price are left out of spend', () => {
	const year = buildWrappedData([
		input(session({ '2026-03-01': 1000 }), 'VS Code', '/a'),
		input(session({ '2026-03-02': 1000 }, {}, 'model-without-a-price'), 'Cursor', '/b'),
	], OPTIONS).periods.year;
	assert.deepEqual(year.spend?.editors.map(e => e.name), ['VS Code']);
});

test('buildWrappedData: tasks rank classified tokens by share, splitting mixed sessions and skipping unclassified ones', () => {
	const year = buildWrappedData([
		input(session({ '2026-04-01': 3000 }, { taskCategory: 'Debugging' }), 'VS Code', '/a'),
		input(session({ '2026-04-02': 2000 }, { taskCategoryShares: { 'Feature Dev': 3, Testing: 1 } as never }), 'VS Code', '/b'),
		input(session({ '2026-04-03': 9000 }), 'VS Code', '/c'),
	], OPTIONS).periods.year;
	assert.deepEqual(year.tasks?.map(t => [t.name, t.value]), [['Debugging', 3000], ['Feature Dev', 1500], ['Testing', 500]]);
	assert.equal(year.tasks?.[0].share, 0.6, 'the unclassified session is not guessed into a category');
});

test('buildWrappedData: context-window truncations and the biggest request are counted', () => {
	const year = buildWrappedData([
		input(session({ '2026-04-01': 1000 }, { truncationCount: 3, maxRequestInputTokens: 150_000 }), 'VS Code', '/a'),
		input(session({ '2026-04-02': 1000 }, { truncationCount: 1, maxRequestInputTokens: 90_000 }), 'VS Code', '/b'),
		input(session({ '2026-04-03': 1000 }), 'VS Code', '/c'),
	], OPTIONS).periods.year;
	assert.equal(year.habits.truncations, 4);
	assert.equal(year.habits.truncatedSessions, 2);
	assert.equal(year.habits.biggestRequestTokens, 150_000);
});

test('buildWrappedData: skills are ranked by calls and edit scope is summed', () => {
	const withAnalysis = (skills: Record<string, number>, single: number, multi: number, files: number, file: string) => input(
		session({ '2026-04-01': 1000 }, {
			usageAnalysis: analysis({
				skillCalls: { total: Object.values(skills).reduce((a, b) => a + b, 0), byName: skills },
				editScope: { singleFileEdits: single, multiFileEdits: multi, totalEditedFiles: files, avgFilesPerSession: 0 },
			}),
		}), 'VS Code', file);
	const year = buildWrappedData([
		withAnalysis({ 'pr-review': 4, deploy: 1 }, 1, 0, 1, '/a'),
		withAnalysis({ 'pr-review': 2 }, 0, 1, 5, '/b'),
	], OPTIONS).periods.year;
	assert.deepEqual(year.habits.skills?.map(s => [s.name, s.value]), [['pr-review', 6], ['deploy', 1]]);
	assert.deepEqual(year.habits.editScope, { singleFileSessions: 1, multiFileSessions: 1, editedFiles: 6 });
});

test('buildWrappedData: trees are the CO2 estimate in mature-tree years', () => {
	const totals = buildWrappedData([input(session({ '2026-04-01': 1_000_000 }))], OPTIONS).periods.year.totals;
	assert.ok(totals.co2Grams > 0);
	assert.equal(totals.treesEquivalent, totals.co2Grams / 21000);
});

test('buildWrappedData: lines of code and languages are summed over the period', () => {
	const cache = session({ '2026-02-02': 1000 }, {
		linesAdded: 40, linesRemoved: 10,
		languageUsage: { '.ts': { linesAdded: 30, linesRemoved: 10 }, '.md': { linesAdded: 10, linesRemoved: 0 } },
	});
	const year = buildWrappedData([input(cache)], OPTIONS).periods.year;
	assert.equal(year.totals.linesAdded, 40);
	assert.equal(year.totals.linesRemoved, 10);
	assert.deepEqual(year.languages.map(l => [l.name, l.value]), [['.ts', 40], ['.md', 10]]);
});

test('buildWrappedData: streak is the longest run of consecutive days, across month ends', () => {
	const year = buildWrappedData([
		input(session({ '2026-01-05': 100 }), 'VS Code', '/a'),
		input(session({ '2026-01-30': 100, '2026-01-31': 100, '2026-02-01': 100 }), 'VS Code', '/b'),
		input(session({ '2026-02-10': 100, '2026-02-11': 100 }), 'VS Code', '/c'),
	], OPTIONS).periods.year;
	assert.deepEqual(year.streak, { days: 3, start: '2026-01-30', end: '2026-02-01' });
});

test('buildWrappedData: rhythm buckets tokens by weekday and session starts by local hour', () => {
	// 2026-03-02 is a Monday, 2026-03-07 a Saturday.
	const year = buildWrappedData([
		input(session({ '2026-03-02': 500 }, { firstInteraction: '2026-03-02T23:10:00.000Z' }), 'VS Code', '/a'),
		input(session({ '2026-03-07': 900 }, { firstInteraction: '2026-03-07T23:40:00.000Z' }), 'VS Code', '/b'),
		input(session({ '2026-03-09': 100 }, { firstInteraction: '2026-03-09T07:00:00.000Z' }), 'VS Code', '/c'),
	], OPTIONS).periods.year;
	assert.deepEqual(year.rhythm.weekdayTokens, [600, 0, 0, 0, 0, 900, 0]);
	assert.equal(year.rhythm.topWeekday, 5);
	assert.equal(year.rhythm.hourSessions[23], 2);
	assert.equal(year.rhythm.hourSessions[7], 1);
	assert.equal(year.rhythm.peakHour, 23);
	assert.equal(year.rhythm.chronotype, 'nightOwl');
});

test('buildWrappedData: chronotype follows the peak hour', () => {
	const at = (hour: number) => buildWrappedData([
		input(session({ '2026-03-02': 500 }, { firstInteraction: `2026-03-02T${String(hour).padStart(2, '0')}:00:00.000Z` })),
	], OPTIONS).periods.year.rhythm.chronotype;
	assert.equal(at(6), 'earlyBird');
	assert.equal(at(14), 'daytime');
	assert.equal(at(20), 'evening');
	assert.equal(at(2), 'nightOwl');
});

test('buildWrappedData: habits come from analysed sessions and use friendly tool names', () => {
	const analysed = session({ '2026-06-01': 1000 }, {
		subAgentCalls: 2,
		usageAnalysis: analysis({
			toolCalls: { total: 7, byTool: { read_file: 5, run_in_terminal: 2 } },
			mcpTools: { total: 3, byServer: { github: 3 }, byTool: {} },
			modeUsage: { ask: 2, agent: 6, plan: 1, customAgent: 0, cli: 1 },
			autonomyUsage: { autonomous: 3, supervised: 1, plan: 0, other: 0 },
			correctionCounts: { userCorrections: 4, editRetries: 0, editSelfCorrections: 0, toolErrors: 0, toolErrorsRetried: 0, agentSelfCorrections: 0, escalatedUserCorrections: 0 },
			sessionDuration: { totalDurationMs: 9_000_000, avgDurationMs: 0, avgFirstProgressMs: 0, avgTotalElapsedMs: 0, avgWaitTimeMs: 0, activeDurationMs: 3_600_000 },
		}),
	});
	const retained = session({ '2026-06-02': 5000 });
	const habits = buildWrappedData([input(analysed, 'VS Code', '/a'), input(retained, 'VS Code', '/b')], OPTIONS).periods.year.habits;
	assert.equal(habits.analyzedSessions, 1);
	assert.equal(habits.toolCalls, 7);
	assert.equal(habits.distinctTools, 2);
	assert.deepEqual(habits.tools.map(t => [t.name, t.value]), [['Read File', 5], ['run_in_terminal', 2]]);
	assert.deepEqual(habits.mcpServers.map(s => [s.name, s.value]), [['github', 3]]);
	assert.equal(habits.askInteractions, 2);
	assert.equal(habits.agenticInteractions, 8);
	assert.equal(habits.autonomousShare, 0.75);
	assert.equal(habits.userCorrections, 4);
	assert.equal(habits.subAgentCalls, 2);
	assert.equal(habits.longestSessionMs, 3_600_000, 'active time, not wall clock');
	assert.equal(habits.biggestSessionTokens, 5000);
});

test('buildWrappedData: prompts in the Copilot app, Claude Desktop and Claude Code in an IDE are agent-mode prompts', () => {
	// Questions in VS Code, agent work on the three surfaces that are counted apart from `cli`.
	const year = buildWrappedData([
		input(session({ '2026-06-01': 1000 }, { usageAnalysis: promptsIn({ ask: 40 }) }), 'VS Code', '/ask'),
		input(session({ '2026-06-02': 1000 }, { usageAnalysis: promptsIn({ cliApp: 40 }) }), 'Copilot CLI', '/copilot-app'),
		input(session({ '2026-06-03': 1000 }, { usageAnalysis: promptsIn({ claudeDesktop: 100 }) }), 'Claude Desktop', '/claude-desktop'),
		input(session({ '2026-06-04': 1000 }, { usageAnalysis: promptsIn({ claudeVsCode: 20 }) }), 'Claude Code', '/claude-ide'),
	], OPTIONS).periods.year;
	assert.equal(year.habits.askInteractions, 40);
	assert.equal(year.habits.agenticInteractions, 160);
	assert.equal(year.archetype.agenticShare, 0.8);
	assert.equal(year.archetype.id, 'pairProgrammer', 'a fifth of the prompts in ask mode is not a Conversationalist');
});

test('buildWrappedData: only prompts in a terminal make a Terminal Native', () => {
	const archetypeOf = (modeUsage: Partial<SessionUsageAnalysis['modeUsage']>) => buildWrappedData([
		input(session({ '2026-06-01': 1000 }, { usageAnalysis: promptsIn(modeUsage) })),
	], OPTIONS).periods.year.archetype;
	assert.equal(archetypeOf({ ask: 10, cli: 90 }).id, 'terminalNative');
	const apps = archetypeOf({ ask: 10, cliApp: 30, claudeDesktop: 30, claudeVsCode: 30 });
	assert.equal(apps.agenticShare, 0.9);
	assert.equal(apps.id, 'pairProgrammer', 'a desktop app or an IDE is not a terminal');
	// Those prompts are in the denominator: half of all prompts in a terminal scores 0.75 × 0.5, under the 0.4 it takes.
	assert.equal(archetypeOf({ cli: 50, claudeDesktop: 50 }).id, 'pairProgrammer');
	assert.equal(archetypeOf({ cli: 60, claudeDesktop: 40 }).id, 'terminalNative');
});

test('buildWrappedData: habits belong to the period of the session\'s last active day', () => {
	const cache = session({ '2026-10-01': 100, '2026-12-05': 100 }, { usageAnalysis: analysis({ toolCalls: { total: 9, byTool: { edit: 9 } } }) });
	const data = buildWrappedData([input(cache)], OPTIONS);
	assert.equal(data.periods.last30.habits.toolCalls, 9);
	assert.equal(data.periods.last30.totals.tokens, 100, 'only the December day is in the window');
});

test('buildWrappedData: autonomy share is null when no surface reported it', () => {
	const cache = session({ '2026-06-01': 1000 }, { usageAnalysis: analysis() });
	assert.equal(buildWrappedData([input(cache)], OPTIONS).periods.year.habits.autonomousShare, null);
});

test('buildWrappedData: cache read share is cached reads over input tokens', () => {
	const cache = session({ '2026-06-01': 1000 });
	cache.dailyRollups!['2026-06-01'].modelUsage = { 'model-a': { inputTokens: 800, outputTokens: 200, cachedReadTokens: 600, sessions: 1 } };
	cache.modelUsage = cache.dailyRollups!['2026-06-01'].modelUsage;
	assert.equal(buildWrappedData([input(cache)], OPTIONS).periods.year.totals.cacheReadShare, 0.75);
});

test('buildWrappedData: unpriced share is the share of tokens through models with no price entry', () => {
	const mixed = session({ '2026-06-01': 1000 });
	mixed.dailyRollups!['2026-06-01'].modelUsage = {
		'model-a': { inputTokens: 300, outputTokens: 100, sessions: 1 },
		'model-without-a-price': { inputTokens: 450, outputTokens: 150, sessions: 1 },
	};
	mixed.modelUsage = mixed.dailyRollups!['2026-06-01'].modelUsage;
	mixed.tokens = 1000;
	const totals = buildWrappedData([input(mixed)], OPTIONS).periods.year.totals;
	assert.equal(totals.unpricedShare, 0.6);
	assert.ok(totals.costUsd > 0, 'the priced model still counts');
	assert.equal(buildWrappedData([input(session({ '2026-06-01': 1000 }))], OPTIONS).periods.year.totals.unpricedShare, 0);
});

test('buildWrappedData: journey compares the first and latest month with enough active days', () => {
	const month = (prefix: string, tokens: number, modes: { ask: number; agent: number }, file: string) => input(
		session({ [`${prefix}-01`]: tokens, [`${prefix}-02`]: tokens, [`${prefix}-03`]: tokens }, {
			usageAnalysis: analysis({ modeUsage: { ...modes, plan: 0, customAgent: 0, cli: 0 }, toolCalls: { total: modes.agent, byTool: {} } }),
		}), 'VS Code', file);
	const year = buildWrappedData([
		month('2026-02', 100, { ask: 9, agent: 1 }, '/feb'),
		input(session({ '2026-05-01': 100 }), 'VS Code', '/may'),
		month('2026-11', 400, { ask: 2, agent: 8 }, '/nov'),
	], OPTIONS).periods.year;
	assert.ok(year.journey);
	assert.deepEqual(year.journey.first, { month: '2026-02', tokensPerActiveDay: 100, agenticShare: 0.1, toolCallsPerSession: 1 });
	assert.deepEqual(year.journey.last, { month: '2026-11', tokensPerActiveDay: 400, agenticShare: 0.8, toolCallsPerSession: 8 });
});

test('buildWrappedData: journey counts desktop-app and IDE agent prompts as prompts in agent modes', () => {
	const month = (prefix: string, modeUsage: Partial<SessionUsageAnalysis['modeUsage']>, file: string) => input(
		session({ [`${prefix}-01`]: 100, [`${prefix}-02`]: 100, [`${prefix}-03`]: 100 }, { usageAnalysis: promptsIn(modeUsage) }), 'VS Code', file);
	const { journey } = buildWrappedData([
		month('2026-02', { ask: 9, claudeDesktop: 1 }, '/feb'),
		month('2026-11', { ask: 2, cliApp: 4, claudeVsCode: 4 }, '/nov'),
	], OPTIONS).periods.year;
	assert.ok(journey);
	assert.equal(journey.first.agenticShare, 0.1);
	assert.equal(journey.last.agenticShare, 0.8);
});

test('buildWrappedData: journey is null with a single qualifying month', () => {
	const year = buildWrappedData([input(session({ '2026-02-01': 1, '2026-02-02': 1, '2026-02-03': 1 }))], OPTIONS).periods.year;
	assert.equal(year.journey, null);
});

test('buildWrappedData: the default period is the longest one with activity', () => {
	const januaryNow = { ...OPTIONS, now: new Date(2027, 0, 5, 9, 0, 0) };
	// Reviewing 2026 in January 2027: activity only in the new year is outside the year window.
	const data = buildWrappedData([input(session({ '2027-01-03': 100 }))], januaryNow);
	assert.equal(data.periods.year.totals.tokens, 0);
	assert.equal(data.defaultPeriod, 'last90');
});

test('buildWrappedData: unsafe object keys in tool names are ignored', () => {
	const cache = session({ '2026-06-01': 1000 }, { usageAnalysis: analysis({ toolCalls: { total: 2, byTool: JSON.parse('{"__proto__": 1, "edit": 1}') } }) });
	const habits = buildWrappedData([input(cache)], OPTIONS).periods.year.habits;
	assert.deepEqual(habits.tools.map(t => t.name), ['edit']);
	assert.equal(({} as Record<string, unknown>).edit, undefined);
});

const BASE = { ask: 0, agentic: 0, cli: 0, customAgent: 0, autonomous: 0, autonomyTotal: 0, mcpCalls: 0, toolCalls: 0, skillCalls: 0, contextReferences: 0, subAgentCalls: 0, sessions: 10, analyzedSessions: 10 };

test('pickArchetype: balanced usage is the pair programmer', () => {
	const archetype = pickArchetype({ ...BASE, ask: 50, agentic: 50, toolCalls: 40 });
	assert.equal(archetype.id, 'pairProgrammer');
	assert.equal(archetype.agenticShare, 0.5);
	assert.equal(archetype.autonomousShare, null);
	assert.equal(archetype.toolCallsPerSession, 4);
});

test('pickArchetype: each pronounced pattern is recognised', () => {
	assert.equal(pickArchetype({ ...BASE, ask: 90, agentic: 10 }).id, 'conversationalist');
	assert.equal(pickArchetype({ ...BASE, ask: 10, agentic: 90, cli: 80 }).id, 'terminalNative');
	assert.equal(pickArchetype({ ...BASE, ask: 20, agentic: 80, autonomous: 70, autonomyTotal: 80 }).id, 'delegator');
	assert.equal(pickArchetype({ ...BASE, ask: 50, agentic: 50, toolCalls: 60, mcpCalls: 40 }).id, 'toolsmith');
	assert.equal(pickArchetype({ ...BASE, ask: 50, agentic: 50, contextReferences: 70 }).id, 'contextCurator');
});

test('pickArchetype: no interactions at all is the pair programmer, without dividing by zero', () => {
	const archetype = pickArchetype({ ...BASE, sessions: 0, analyzedSessions: 0 });
	assert.equal(archetype.id, 'pairProgrammer');
	assert.equal(archetype.agenticShare, 0);
	assert.equal(archetype.toolCallsPerSession, 0);
});
