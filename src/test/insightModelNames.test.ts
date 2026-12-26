import test from 'node:test';
import * as assert from 'node:assert/strict';

import { INSIGHT_CATALOG, type InsightContext } from '../insightsEngine';
import type { TodaySessionSummary } from '../types';

// Insights are built in host code, where there is no `window.__MODEL_PRICING__`. These tests live
// here rather than in vscode-extension/test, whose shim defines that global and hides a raw id.

/** Renders a body as its translated arguments, so a test sees exactly what the text is given. */
const translate = (key: string, ...args: unknown[]): string => key === 'insight.shared.listSeparator' ? ', ' : args.join('|');

const counters = (retries: number, editTurns: number) => ({ retries, editTurns });

function bodyOf(id: string, over: { last30Days?: object; todaySessions?: Partial<TodaySessionSummary>[] }): string {
	const insight = INSIGHT_CATALOG.find(d => d.id === id);
	assert.ok(insight, id);
	const ctx = { translate, missedPotential: [], today: {}, last30Days: {}, ...over } as unknown as InsightContext;
	assert.ok(insight.appliesTo(ctx), `${id} applies`);
	return insight.buildBody(ctx);
}

test('high-cost-model-usage: names models by display name, once per model', () => {
	const body = bodyOf('high-cost-model-usage', { last30Days: { modelSwitching: {
		totalRequests: 100, highCostRequests: 90, highCostModels: ['claude-opus-4.6', 'claude-opus-4-6', 'gpt-4o', 'some-unknown-model'],
	} } });
	assert.ok(body.includes('Claude Opus 4.6, GPT-4o, some-unknown-model'), body);
});

test('model-edit-retries: resolves spelling variants a plain pricing-key lookup misses', () => {
	const body = bodyOf('model-edit-retries', { last30Days: { modelEfficiency: {
		'claude-opus-4-6': counters(20, 20), 'copilot/gpt-4o': counters(1, 20),
	} } });
	assert.ok(body.includes('Claude Opus 4.6') && body.includes('GPT-4o'), body);
	assert.ok(!body.includes('claude-opus') && !body.includes('gpt-4o'), body);
});

test('retry-price-mismatch: names both models by display name', () => {
	const body = bodyOf('retry-price-mismatch', { last30Days: { modelEfficiency: {
		'gpt-5': counters(15, 30), 'gpt-5-mini': counters(2, 30),
	} } });
	assert.ok(body.startsWith('GPT-5|') && body.includes('|GPT-5 Mini|'), body);
});

const LONG_CONTEXT_CASES: Array<[string, Partial<TodaySessionSummary>]> = [
	['long-context-pricing-crossed', { maxRequestInputTokens: 210_000 }],
	['large-context-window-unused', { contextTier: 'long-context', contextWindowLimit: 400_000, contextReachedTokens: 80_000 }],
	['long-context-headroom', { maxRequestInputTokens: 150_000 }],
];
for (const [id, session] of LONG_CONTEXT_CASES) {
	test(`${id}: names the model by display name`, () => {
		const body = bodyOf(id, { todaySessions: [{ models: ['gpt-5.6-luna'], ...session }] });
		assert.ok(body.includes('GPT-5.6 Luna'), body);
		assert.ok(!body.includes('gpt-5.6-luna'), body);
	});
}
