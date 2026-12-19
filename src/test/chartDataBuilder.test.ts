import test from 'node:test';
import * as assert from 'node:assert/strict';

import { buildChartData, getModelBillingProvider, getBillingGroup, COPILOT_EDITOR_NAMES } from '../chartDataBuilder';
import type { DailyTokenStats, ModelUsage } from '../types';
import { getBundledModelDisplayName } from '../modelDisplayNames';

// ── getModelBillingProvider ───────────────────────────────────────────────────

test('getModelBillingProvider: claude maps to Anthropic', () => {
	assert.equal(getModelBillingProvider('claude-3-5-sonnet'), 'Anthropic');
});

test('getModelBillingProvider: anthropic prefix maps to Anthropic', () => {
	assert.equal(getModelBillingProvider('anthropic-some-model'), 'Anthropic');
});

test('getModelBillingProvider: gemini maps to Google', () => {
	assert.equal(getModelBillingProvider('gemini-2.0-flash'), 'Google');
});

test('getModelBillingProvider: google prefix maps to Google', () => {
	assert.equal(getModelBillingProvider('google-something'), 'Google');
});

test('getModelBillingProvider: glm maps to Z.ai rather than falling through to Other', () => {
	// Mistral Vibe routes to GLM models, and they are priced in modelPricing.json — so
	// without a prefix entry their real cost would land in the generic "Other" bucket.
	assert.equal(getModelBillingProvider('glm-5-2'), 'Z.ai');
	assert.equal(getModelBillingProvider('glm-4.6'), 'Z.ai');
});

test('getModelBillingProvider: mistral maps to Mistral AI', () => {
	assert.equal(getModelBillingProvider('mistral-large'), 'Mistral AI');
});

test('getModelBillingProvider: codestral maps to Mistral AI', () => {
	assert.equal(getModelBillingProvider('codestral-latest'), 'Mistral AI');
});

test('getModelBillingProvider: magistral maps to Mistral AI', () => {
	assert.equal(getModelBillingProvider('magistral-medium'), 'Mistral AI');
});

test('getModelBillingProvider: gpt maps to OpenAI', () => {
	assert.equal(getModelBillingProvider('gpt-4o'), 'OpenAI');
});

test('getModelBillingProvider: o1 maps to OpenAI', () => {
	assert.equal(getModelBillingProvider('o1-mini'), 'OpenAI');
});

test('getModelBillingProvider: o3 maps to OpenAI', () => {
	assert.equal(getModelBillingProvider('o3'), 'OpenAI');
});

test('getModelBillingProvider: o4 maps to OpenAI', () => {
	assert.equal(getModelBillingProvider('o4-mini'), 'OpenAI');
});

test('getModelBillingProvider: grok maps to xAI', () => {
	assert.equal(getModelBillingProvider('grok-2'), 'xAI');
});

test('getModelBillingProvider: qwen maps to Alibaba', () => {
	assert.equal(getModelBillingProvider('qwen2.5-coder'), 'Alibaba');
});

test('getModelBillingProvider: custom endpoint model maps to the user-chosen provider group', () => {
	assert.equal(getModelBillingProvider('customendpoint/Mistral/mistral-medium-latest'), 'Mistral (Custom)');
});

test('getModelBillingProvider: two-part model IDs are not treated as custom endpoints', () => {
	assert.equal(getModelBillingProvider('mistral/mistral-medium-latest'), 'Mistral AI');
});

test('getModelBillingProvider: mai- maps to Microsoft', () => {
	assert.equal(getModelBillingProvider('mai-ds-r1'), 'Microsoft');
});

test('getModelBillingProvider: Copilot Fusion belongs to GitHub Copilot, not to any model vendor', () => {
	// The models behind hydrafusion vary per turn, so the only honest provider is
	// the one running the router — and the Efficiency view's vendor filter must
	// not file it under "Other".
	assert.equal(getModelBillingProvider('hydrafusion'), 'GitHub Copilot');
});

test('getModelBillingProvider: the bare auto id is not claimed for Copilot', () => {
	// Kiro CLI records every session under `auto` as well; without editor
	// context this helper cannot tell the two apart, so it stays unclassified.
	assert.equal(getModelBillingProvider('auto'), 'Other');
});

test('getModelBillingProvider: unknown model maps to Other', () => {
	assert.equal(getModelBillingProvider('some-unknown-model'), 'Other');
});

test('getModelBillingProvider: case insensitive', () => {
	assert.equal(getModelBillingProvider('Claude-3-Opus'), 'Anthropic');
	assert.equal(getModelBillingProvider('GPT-4O'), 'OpenAI');
});

test('getModelBillingProvider: classifies prefixed catalog model IDs', () => {
	assert.equal(getModelBillingProvider('copilot/claude-sonnet-4.6'), 'Anthropic');
	assert.equal(
		getModelBillingProvider('83a386ed-9f05-4fd9-83d4-f453d20c994c/mistral-medium-latest'),
		'Mistral AI'
	);
});

// ── getBillingGroup ───────────────────────────────────────────────────────────

test('getBillingGroup: VS Code editor returns GitHub Copilot', () => {
	assert.equal(getBillingGroup('VS Code', 'gpt-4o'), 'GitHub Copilot');
});

test('getBillingGroup: Visual Studio editor returns GitHub Copilot', () => {
	assert.equal(getBillingGroup('Visual Studio', 'claude-3-5-sonnet'), 'GitHub Copilot');
});

test('getBillingGroup: JetBrains editor returns GitHub Copilot', () => {
	assert.equal(getBillingGroup('JetBrains', 'gemini-2.0-flash'), 'GitHub Copilot');
});

test('getBillingGroup: Copilot CLI editor returns GitHub Copilot', () => {
	assert.equal(getBillingGroup('Copilot CLI', 'claude-sonnet-4-5'), 'GitHub Copilot');
});

test('getBillingGroup: Claude Code editor returns Anthropic from model', () => {
	assert.equal(getBillingGroup('Claude Code', 'claude-3-5-sonnet'), 'Anthropic');
});

test('getBillingGroup: Gemini CLI editor returns Google from model', () => {
	assert.equal(getBillingGroup('Gemini CLI', 'gemini-2.0-flash'), 'Google');
});

test('getBillingGroup: unknown editor with OpenAI model returns OpenAI', () => {
	assert.equal(getBillingGroup('Some Editor', 'gpt-4o'), 'OpenAI');
});

test('getBillingGroup: custom endpoint model keeps its own group on a Copilot surface', () => {
	// BYOK endpoints are billed by the user's own provider, not through Copilot credits.
	assert.equal(getBillingGroup('VS Code', 'customendpoint/Mistral/mistral-medium-latest'), 'Mistral (Custom)');
	assert.equal(getBillingGroup('VS Code', 'customendpoint/Mistral/MistralMedium3.5'), 'Mistral (Custom)');
});

test('getBillingGroup: custom endpoint model on a non-Copilot surface uses the same group', () => {
	assert.equal(getBillingGroup('Some Editor', 'unify-chat-provider/OpenCode%20Go/qwen3.7-max'), 'OpenCode Go (Custom)');
});

// ── COPILOT_EDITOR_NAMES ─────────────────────────────────────────────────────

test('COPILOT_EDITOR_NAMES includes VS Code', () => {
	assert.ok(COPILOT_EDITOR_NAMES.has('VS Code'));
});

test('COPILOT_EDITOR_NAMES includes Visual Studio', () => {
	assert.ok(COPILOT_EDITOR_NAMES.has('Visual Studio'));
});

test('COPILOT_EDITOR_NAMES includes JetBrains', () => {
	assert.ok(COPILOT_EDITOR_NAMES.has('JetBrains'));
});

test('buildChartData: includes task-category token/session/cost datasets', () => {
	const modelUsage: ModelUsage = {
		'gpt-4o': { inputTokens: 800, outputTokens: 200, sessions: 1 },
	};
	const daily: DailyTokenStats[] = [{
		date: '2026-08-30',
		tokens: 1000,
		sessions: 2,
		interactions: 4,
		modelUsage,
		editorUsage: { 'VS Code': { tokens: 1000, sessions: 2 } },
		repositoryUsage: { 'https://github.com/a/b': { tokens: 1000, sessions: 2 } },
		taskCategoryTokens: { Coding: 600, Testing: 400 },
		taskCategorySessions: { Coding: 1.25, Testing: 0.75 },
		taskCategoryModelUsage: {
			Coding: { 'gpt-4o': { inputTokens: 480, outputTokens: 120, sessions: 1 } },
			Testing: { 'gpt-4o': { inputTokens: 320, outputTokens: 80, sessions: 1 } },
		},
	}];
	const payload = buildChartData(daily, {
		getRepoDisplayName: (url) => url.split('/').slice(-2).join('/'),
		calculateEstimatedCost: (usage) => Object.values(usage).reduce((sum, u) => sum + (u.inputTokens + u.outputTokens) / 1_000_000, 0),
		backendConfigured: false,
		compactNumbers: false,
		now: new Date('2026-08-31T00:00:00.000Z'),
	});
	const taskTokenSets = payload.periods.day.taskCategoryTokenDatasets as Array<{ label: string; data: number[] }>;
	const taskSessionSets = payload.periods.day.taskCategorySessionDatasets as Array<{ label: string; data: number[] }>;
	const taskCostSets = payload.periods.day.taskCategoryCostDatasets as Array<{ label: string; data: number[] }>;
	assert.ok(taskTokenSets.some(ds => ds.label === 'Coding' && ds.data.some(v => v === 600)));
	assert.ok(taskSessionSets.some(ds => ds.label === 'Testing' && ds.data.some(v => v === 0.75)));
	assert.ok(taskCostSets.some(ds => ds.label === 'Coding' && ds.data.some(v => v > 0)));
});

// ── buildChartData sessions splits ────────────────────────────────────────────

const testDailyStats: DailyTokenStats[] = [
	{
		date: '2025-01-01',
		tokens: 1000,
		sessions: 2,
		interactions: 10,
		modelUsage: {
			'gpt-4o': { inputTokens: 400, outputTokens: 100, sessions: 1 },
			'claude-3-5-sonnet': { inputTokens: 300, outputTokens: 200, sessions: 1 },
		},
		editorUsage: { 'VS Code': { tokens: 1000, sessions: 2 } },
		repositoryUsage: { 'owner/repo': { tokens: 1000, sessions: 2 } },
		editorModelUsage: {
			'VS Code': {
				'gpt-4o': { inputTokens: 400, outputTokens: 100, sessions: 1 },
				'claude-3-5-sonnet': { inputTokens: 300, outputTokens: 200, sessions: 1 },
			},
		},
	},
	{
		date: '2025-01-02',
		tokens: 500,
		sessions: 1,
		interactions: 5,
		modelUsage: { 'gpt-4o': { inputTokens: 300, outputTokens: 200, sessions: 1 } },
		editorUsage: { 'VS Code': { tokens: 500, sessions: 1 } },
		repositoryUsage: { 'owner/repo': { tokens: 500, sessions: 1 } },
		editorModelUsage: {
			'VS Code': { 'gpt-4o': { inputTokens: 300, outputTokens: 200, sessions: 1 } },
		},
	},
];

const testDeps = {
	getRepoDisplayName: (url: string) => url,
	calculateEstimatedCost: () => 0,
	backendConfigured: false,
	compactNumbers: false,
	now: new Date('2025-01-15T12:00:00Z'),
};

test('buildChartData builds non-empty model session datasets', () => {
	const data = buildChartData(testDailyStats, testDeps);
	assert.ok(data.periods.day.modelSessionsDatasets);
	assert.equal(data.periods.day.modelSessionsDatasets.length, 2);
	const totals = data.periods.day.modelSessionsDatasets.map((d: any) => d.data.reduce((a: number, b: number) => a + b, 0)).sort((a: number, b: number) => a - b);
	assert.deepEqual(totals, [1, 2]);
});

test('buildChartData builds non-empty editor session datasets', () => {
	const data = buildChartData(testDailyStats, testDeps);
	const vsCodeDataset = data.periods.day.editorSessionsDatasets?.find((d: any) => d.label === 'VS Code');
	assert.ok(vsCodeDataset, 'expected VS Code session dataset');
	assert.equal((vsCodeDataset as any).data.reduce((a: number, b: number) => a + b, 0), 3);
});

test('buildChartData builds non-empty provider session datasets', () => {
	const data = buildChartData(testDailyStats, testDeps);
	assert.ok(data.periods.day.providerSessionsDatasets);
	assert.ok(data.periods.day.providerSessionsDatasets!.length > 0);
	const copilotDataset = data.periods.day.providerSessionsDatasets!.find((d: any) => d.label === 'GitHub Copilot');
	assert.ok(copilotDataset, 'expected GitHub Copilot provider session dataset');
	assert.equal((copilotDataset as any).data.reduce((a: number, b: number) => a + b, 0), 3);
});

// ── modelCostDatasets ─────────────────────────────────────────────────────────

/** Test cost stub: $1 per input token + $2 per output token, doubled for 'provider' pricing source. */
const costPerModelDeps = {
	...testDeps,
	calculateEstimatedCost: (usage: Record<string, { inputTokens: number; outputTokens: number }>, pricingSource: 'provider' | 'copilot') => {
		const multiplier = pricingSource === 'provider' ? 2 : 1;
		return Object.values(usage).reduce((sum, u) => sum + (u.inputTokens * 1 + u.outputTokens * 2) * multiplier, 0);
	},
};

test('buildChartData builds non-empty model cost datasets', () => {
const data = buildChartData(testDailyStats, costPerModelDeps);
assert.ok(data.periods.day.modelCostDatasets && data.periods.day.modelCostDatasets.length > 0);
const total = data.periods.day.modelCostDatasets.reduce((sum, ds: any) => sum + (ds.data ?? []).reduce((a: number, b: number) => a + b, 0), 0);
assert.ok(total > 0);
});

test('buildChartData model cost datasets include GPT-4o totals matching the daily usage', () => {
const data = buildChartData(testDailyStats, costPerModelDeps);
assert.ok(data.periods.day.modelCostDatasets);
const gptDataset = data.periods.day.modelCostDatasets!.find((d: any) => d.label.toLowerCase().includes('gpt-4o') || d.label.toLowerCase().includes('4o'));
assert.ok(gptDataset, 'expected a GPT-4o model cost dataset');
// Both days' gpt-4o usage is via VS Code (Copilot pricing, multiplier 1):
// day1: 400*1 + 100*2 = 600, day2: 300*1 + 200*2 = 700
assert.equal((gptDataset as any).data.reduce((a: number, b: number) => a + b, 0), 1300);
});

test('buildChartData model cost datasets sum to same total as billing group cost datasets', () => {
const data = buildChartData(testDailyStats, costPerModelDeps);
const modelTotal = (data.periods.day.modelCostDatasets ?? []).reduce((sum: number, ds: any) => sum + ds.data.reduce((a: number, b: number) => a + b, 0), 0);
const providerTotal = (data.periods.day.billingGroupCostDatasets ?? []).reduce((sum: number, ds: any) => sum + ds.data.reduce((a: number, b: number) => a + b, 0), 0);
assert.equal(modelTotal, providerTotal);
});

// ── providerTokensDatasets ────────────────────────────────────────────────────

test('buildChartData builds non-empty provider token datasets', () => {
const data = buildChartData(testDailyStats, testDeps);
assert.ok(data.periods.day.providerTokensDatasets);
assert.ok(data.periods.day.providerTokensDatasets!.length > 0);
const copilotDataset = data.periods.day.providerTokensDatasets!.find((d: any) => d.label === 'GitHub Copilot');
assert.ok(copilotDataset, 'expected GitHub Copilot provider token dataset');
// All usage in testDailyStats comes from VS Code (a Copilot surface):
// day1: (400+100)+(300+200)=1000, day2: 300+200=500
assert.equal((copilotDataset as any).data.reduce((a: number, b: number) => a + b, 0), 1500);
});

test('buildChartData ignores prototype-polluting usage keys from cached daily stats', () => {
	// Daily stats can come back from a JSON cache, where JSON.parse creates an own "__proto__"
	// key; such a key must not reach the plain-object accumulators (see protoGuard.ts).
	const today = new Date();
	const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
	const day = JSON.parse(JSON.stringify({
		date, tokens: 10, sessions: 1, interactions: 1, modelUsage: {}, taskCategoryUsage: {},
		editorUsage: { 'VS Code': { tokens: 10, sessions: 1 } },
		repositoryUsage: { 'https://github.com/o/r': { tokens: 10, sessions: 1 } },
	})) as DailyTokenStats;
	(day.editorUsage as Record<string, unknown>) = JSON.parse('{"__proto__": {"tokens": 5, "sessions": 1}, "VS Code": {"tokens": 10, "sessions": 1}}');
	(day.repositoryUsage as Record<string, unknown>) = JSON.parse('{"__proto__": {"tokens": 5, "sessions": 1}, "git@host:__proto__": {"tokens": 3, "sessions": 1}, "https://github.com/o/r": {"tokens": 10, "sessions": 1}}');
	const payload = buildChartData([day], {
		getRepoDisplayName: (url: string) => (url.endsWith('/r') ? 'o/r' : '__proto__'),
		calculateEstimatedCost: () => 0, backendConfigured: false, compactNumbers: false, now: today,
	});
	assert.deepEqual(Object.keys(payload.editorTotalsMap), ['VS Code']);
	assert.deepEqual(Object.keys(payload.repositoryTotalsMap), ['o/r']);
	assert.equal(({} as Record<string, unknown>).tokens, undefined, 'Object.prototype must not gain a tokens field');
});

test('buildChartData ignores unsafe language, editor-model and task keys from cached daily stats', () => {
	const today = new Date();
	const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
	// JSON.parse, as a cache read does, creates own "__proto__" keys in every one of these maps.
	const day = JSON.parse(`{
		"date": "${date}", "tokens": 10, "sessions": 1, "interactions": 1, "modelUsage": {},
		"editorUsage": {}, "repositoryUsage": {}, "taskCategoryUsage": {},
		"linesAdded": 2, "linesRemoved": 0,
		"languageUsage": { "__proto__": { "linesAdded": 7, "linesRemoved": 1 }, "toString": { "linesAdded": 4, "linesRemoved": 0 }, "ts": { "linesAdded": 2, "linesRemoved": 0 } },
		"editorModelUsage": { "__proto__": { "gpt-4o": { "inputTokens": 1, "outputTokens": 1, "sessions": 0 } } },
		"taskCategoryTokens": { "__proto__": 5, "Coding": 10 },
		"taskCategorySessions": { "__proto__": 1, "Coding": 1 },
		"taskCategoryModelUsage": { "__proto__": { "gpt-4o": { "inputTokens": 1, "outputTokens": 1, "sessions": 0 } } }
	}`) as DailyTokenStats;
	const payload = buildChartData([day], {
		getRepoDisplayName: (url: string) => url, calculateEstimatedCost: () => 0,
		backendConfigured: false, compactNumbers: false, now: today,
	});
	// "__proto__" is skipped; an inherited name such as "toString" gets its own entry instead of
	// resolving to (and mutating) the shared built-in.
	const languages = (payload.periods.day.languageDatasets as Array<{ label: string }>).map(d => d.label).sort();
	assert.deepEqual(languages, ['toString', 'ts']);
	assert.equal(typeof Object.prototype.toString, 'function');
	assert.equal((Object.prototype.toString as unknown as Record<string, unknown>).linesAdded, undefined);
	const proto = Object.prototype as Record<string, unknown>;
	for (const field of ['linesAdded', 'linesRemoved', 'gpt-4o', 'tokens']) {
		assert.equal(proto[field], undefined, `Object.prototype must not gain "${field}"`);
	}
});

// ── buildChartData per-period lines-of-code, editor and repository datasets ───

test('buildChartData: per-period datasets cover LOC, languages, editors and repositories', () => {
	const daily: DailyTokenStats[] = [
		{
			date: '2025-01-14',
			tokens: 300,
			sessions: 1,
			interactions: 2,
			modelUsage: { 'gpt-4o': { inputTokens: 200, outputTokens: 100, sessions: 1 } },
			editorUsage: { 'VS Code': { tokens: 300, sessions: 1, linesAdded: 10, linesRemoved: 2 } },
			repositoryUsage: {
				'owner/repo': { tokens: 200, sessions: 1, linesAdded: 8, linesRemoved: 1 },
				Unknown: { tokens: 100, sessions: 1 },
			},
			linesAdded: 10,
			linesRemoved: 2,
			languageUsage: { TypeScript: { linesAdded: 7, linesRemoved: 2 }, Markdown: { linesAdded: 3, linesRemoved: 0 } },
			taskCategoryUsage: { Coding: { tokens: 300, sessions: 1 } },
		} as DailyTokenStats,
		{
			date: '2025-01-15',
			tokens: 100,
			sessions: 1,
			interactions: 1,
			modelUsage: { 'gpt-4o': { inputTokens: 50, outputTokens: 50, sessions: 1 } },
			editorUsage: { Cursor: { tokens: 100, sessions: 1 } },
			repositoryUsage: {},
		},
	];
	const data = buildChartData(daily, { ...testDeps, getRepoDisplayName: (r: string) => `display:${r}`, calculateEstimatedCost: (u) => Object.keys(u).length });
	const day = data.periods.day as any;
	const n = day.labels.length;
	const last2 = (arr: (number | null)[]) => arr.slice(n - 2);

	assert.equal(day.periodCount, n);
	assert.equal(day.totalTokens, 400);
	assert.equal(day.totalSessions, 2);
	assert.equal(day.avgPerPeriod, Math.round(400 / n));
	assert.equal(day.totalCost, 2);
	assert.equal(day.avgCostPerPeriod, 2 / n);
	// A bar nobody measured lines for is null ("not measured"), never 0.
	assert.deepEqual(last2(day.locData), [12, null]);
	assert.deepEqual(last2(day.linesAddedData), [10, null]);
	assert.deepEqual(last2(day.linesRemovedData), [2, null]);
	assert.equal(day.totalLinesAdded, 10);
	assert.equal(day.totalLinesRemoved, 2);
	assert.equal(day.avgLocPerPeriod, 12, 'averaged over the one bar that measured lines');

	assert.deepEqual(day.editorDatasets.map((d: any) => d.label), ['VS Code', 'Cursor']);
	assert.deepEqual(last2(day.editorDatasets[0].data), [300, 0]);
	assert.deepEqual(last2(day.locEditorDatasets[0].data), [12, 0]);
	assert.deepEqual(day.locEditorDatasets.map((d: any) => d.label), ['VS Code'], 'an editor that never measured lines has no Output series');
	assert.deepEqual(data.locCoverage, { measured: ['VS Code'], unmeasured: ['Cursor'] });

	// "Unknown" is never charted as a repository.
	assert.deepEqual(day.repositoryDatasets.map((d: any) => [d.label, d.fullRepo]), [['display:owner/repo', 'owner/repo']]);
	assert.deepEqual(last2(day.repositoryDatasets[0].data), [200, 0]);
	assert.deepEqual(last2(day.locRepositoryDatasets[0].data), [9, 0]);

	assert.deepEqual(day.languageDatasets.map((d: any) => d.label), ['TypeScript', 'Markdown']);
	assert.deepEqual(last2(day.languageDatasets[0].data), [9, 0]);
	assert.deepEqual(last2(day.languageDatasets[1].data), [3, 0]);

	assert.deepEqual(day.taskCategoryDatasets.map((d: any) => d.label), ['Coding']);
	assert.deepEqual(last2(day.taskCategoryDatasets[0].data), [300, 0]);
	for (const ds of [...day.editorDatasets, ...day.locRepositoryDatasets, ...day.languageDatasets]) {
		assert.equal(ds.borderWidth, 1);
		assert.ok(ds.backgroundColor && ds.borderColor);
	}
});

// ── By Model split: friendly names and model families ─────────────────────────

const familyDailyStats: DailyTokenStats[] = [{
	date: '2025-01-10',
	tokens: 3600,
	sessions: 4,
	interactions: 8,
	modelUsage: {
		'claude-opus-4.6': { inputTokens: 800, outputTokens: 200, sessions: 1 },
		'claude-opus-4-7': { inputTokens: 400, outputTokens: 100, sessions: 1 },
		'claude-sonnet-4.6': { inputTokens: 600, outputTokens: 100, sessions: 1 },
		'claude-sonnet-4-6': { inputTokens: 300, outputTokens: 100, sessions: 1 },
		'gemini-2.5-pro': { inputTokens: 500, outputTokens: 0, sessions: 1 },
		'gemini-3.1-pro': { inputTokens: 500, outputTokens: 0, sessions: 1 },
	},
	editorUsage: { 'VS Code': { tokens: 3600, sessions: 4 } },
	repositoryUsage: {},
}];

const familyDeps = { ...testDeps, getModelDisplayName: getBundledModelDisplayName };

function seriesTotals(datasets: Array<{ label: string; data: number[] }> | undefined): Record<string, number> {
	return Object.fromEntries((datasets ?? []).map(ds => [ds.label, ds.data.reduce((a, b) => a + b, 0)]));
}

test('buildChartData: model series use friendly names from the bundled pricing data', () => {
	const data = buildChartData(familyDailyStats, familyDeps);
	const totals = seriesTotals(data.periods.day.modelDatasets);
	assert.equal(totals['Claude Opus 4.6'], 1000);
	assert.equal(totals['Gemini 2.5 Pro'], 500);
	assert.ok(!('claude-opus-4.6' in totals), 'raw model ids must not be used as labels');
});

test('buildChartData: model ids with the same friendly name are one series, not two', () => {
	// claude-sonnet-4.6 and claude-sonnet-4-6 are the same model in two id spellings.
	const data = buildChartData(familyDailyStats, familyDeps);
	const labels = data.periods.day.modelDatasets.map(ds => ds.label);
	assert.equal(labels.filter(l => l === 'Claude Sonnet 4.6').length, 1);
	assert.equal(seriesTotals(data.periods.day.modelDatasets)['Claude Sonnet 4.6'], 1100);
});

test('buildChartData: family datasets group every release of a model line', () => {
	const data = buildChartData(familyDailyStats, familyDeps);
	const day = data.periods.day;
	assert.deepEqual(seriesTotals(day.modelFamilyDatasets), { 'Claude Opus': 1500, 'Claude Sonnet': 1100, 'Gemini Pro': 1000 });
	assert.deepEqual(seriesTotals(day.modelFamilySessionsDatasets), { 'Claude Opus': 2, 'Claude Sonnet': 2, 'Gemini Pro': 2 });
	assert.deepEqual(Object.keys(seriesTotals(day.modelFamilyCostDatasets)).sort(), ['Claude Opus', 'Claude Sonnet', 'Gemini Pro']);
	// Weekly and monthly periods carry the same family series.
	assert.equal(seriesTotals(data.periods.week.modelFamilyDatasets)['Claude Opus'], 1500);
	assert.equal(seriesTotals(data.periods.month.modelFamilyDatasets)['Claude Opus'], 1500);
});

test('buildChartData: family series beyond the top five fold into "Other model families"', () => {
	const modelUsage: ModelUsage = {};
	['claude-opus-4.6', 'claude-sonnet-4.6', 'claude-haiku-4.5', 'gemini-2.5-pro', 'gemini-2.5-flash', 'grok-4.5', 'gpt-5.1-codex'].forEach((model, i) => {
		modelUsage[model] = { inputTokens: (7 - i) * 100, outputTokens: 0, sessions: 1 };
	});
	const data = buildChartData([{ ...familyDailyStats[0], modelUsage }], familyDeps);
	const totals = seriesTotals(data.periods.day.modelFamilyDatasets);
	assert.equal(Object.keys(totals).length, 6);
	assert.equal(totals['Other model families'], 200 + 100);
});

test('buildChartData: one session that used two models of a family counts once in the family series', () => {
	// Session s1 used Opus 4.6 and Opus 4.7; s2 used only Opus 4.7. The model series
	// count each model's sessions (2 bars, 1 + 2), the family series counts 2 sessions, not 3.
	const day: DailyTokenStats = {
		...familyDailyStats[0],
		modelUsage: {
			'claude-opus-4.6': { inputTokens: 100, outputTokens: 0, sessions: 1 },
			'claude-opus-4.7': { inputTokens: 100, outputTokens: 0, sessions: 2 },
		},
		modelSessionIds: { 'claude-opus-4.6': ['s1'], 'claude-opus-4.7': ['s1', 's2'] },
	};
	const data = buildChartData([day], familyDeps);
	assert.deepEqual(seriesTotals(data.periods.day.modelSessionsDatasets), { 'Claude Opus 4.6': 1, 'Claude Opus 4.7': 2 });
	assert.deepEqual(seriesTotals(data.periods.day.modelFamilySessionsDatasets), { 'Claude Opus': 2 });
});

test('buildChartData: id spellings of one model merged into one series count a session once', () => {
	const day: DailyTokenStats = {
		...familyDailyStats[0],
		modelUsage: {
			'claude-sonnet-4.6': { inputTokens: 100, outputTokens: 0, sessions: 1 },
			'claude-sonnet-4-6': { inputTokens: 100, outputTokens: 0, sessions: 1 },
		},
		modelSessionIds: { 'claude-sonnet-4.6': ['s1'], 'claude-sonnet-4-6': ['s1'] },
	};
	const data = buildChartData([day], familyDeps);
	assert.deepEqual(seriesTotals(data.periods.day.modelSessionsDatasets), { 'Claude Sonnet 4.6': 1 });
});

test('buildChartData: a model session active on several days of one week counts once in the weekly series', () => {
	const mk = (date: string): DailyTokenStats => ({
		...familyDailyStats[0],
		date,
		modelUsage: { 'claude-opus-4.6': { inputTokens: 100, outputTokens: 0, sessions: 1 } },
		modelSessionIds: { 'claude-opus-4.6': ['s1'] },
	});
	// 2025-01-07 and 2025-01-08 fall in the same Monday-based week.
	const data = buildChartData([mk('2025-01-07'), mk('2025-01-08')], familyDeps);
	assert.equal(seriesTotals(data.periods.week.modelSessionsDatasets)['Claude Opus 4.6'], 1);
	assert.equal(seriesTotals(data.periods.week.modelFamilySessionsDatasets)['Claude Opus'], 1);
	assert.equal(seriesTotals(data.periods.day.modelSessionsDatasets)['Claude Opus 4.6'], 2, 'one per day in the daily view');
});

test('buildChartData: weekly and monthly buckets keep untracked sessions next to tracked ones', () => {
	// 2025-01-07 has one session from older stats (no id); 2025-01-08 has one tracked session.
	// Same week and month: 2 sessions, not 1.
	const legacy: DailyTokenStats = {
		...familyDailyStats[0],
		date: '2025-01-07',
		modelUsage: { 'claude-opus-4.6': { inputTokens: 100, outputTokens: 0, sessions: 1 } },
	};
	const tracked: DailyTokenStats = {
		...familyDailyStats[0],
		date: '2025-01-08',
		modelUsage: { 'claude-opus-4.6': { inputTokens: 100, outputTokens: 0, sessions: 1 } },
		modelSessionIds: { 'claude-opus-4.6': ['s1'] },
	};
	const data = buildChartData([legacy, tracked], familyDeps);
	for (const period of ['week', 'month'] as const) {
		assert.equal(seriesTotals(data.periods[period].modelSessionsDatasets)['Claude Opus 4.6'], 2, `${period} model series`);
		assert.equal(seriesTotals(data.periods[period].modelFamilySessionsDatasets)['Claude Opus'], 2, `${period} family series`);
	}
});

test('buildChartData: a day mixing a tracked and an untracked session of one model counts both', () => {
	const day: DailyTokenStats = {
		...familyDailyStats[0],
		modelUsage: { 'claude-opus-4.6': { inputTokens: 100, outputTokens: 0, sessions: 2 } },
		modelSessionIds: { 'claude-opus-4.6': ['s1'] },
	};
	const data = buildChartData([day], familyDeps);
	assert.equal(seriesTotals(data.periods.day.modelSessionsDatasets)['Claude Opus 4.6'], 2);
	assert.equal(seriesTotals(data.periods.week.modelFamilySessionsDatasets)['Claude Opus'], 2);
});
