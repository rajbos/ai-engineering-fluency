import test from 'node:test';
import * as assert from 'node:assert/strict';

import { withUntrackedCopilotCost } from '../copilotQuotaCost';
import { accumulateCopilotCost, type CopilotCostAccumulator } from '../statsHelpers';
import { hasKnownPrice } from '../tokenEstimation';
import type { ModelPricing, ModelUsage, PeriodStats } from '../types';
import { computeUnpricedTokens, unpricedTokensToShow } from '../unpricedUsage';

const pricing: Record<string, ModelPricing> = {
	'gpt-5': { inputCostPerMillion: 1, outputCostPerMillion: 2 },
	'claude-opus-4.8': { inputCostPerMillion: 5, outputCostPerMillion: 25 },
	'free-model': { inputCostPerMillion: 0, outputCostPerMillion: 0 },
};
const hasPrice = (model: string): boolean => hasKnownPrice(model, pricing);
const usage = (inputTokens: number, outputTokens = 0): ModelUsage[string] => ({ inputTokens, outputTokens, sessions: 0 });

/** Goes through the accumulator the hosts use, so exact billing is handled as in a real total. */
function unpriced(sessions: Array<{ editor: string; models: ModelUsage; exactUsd?: number }>): ReturnType<typeof computeUnpricedTokens> {
	const acc: CopilotCostAccumulator = { exactCopilotCostDollars: 0, modelUsageNoExact: {} };
	const editorModelUsage: { [editor: string]: ModelUsage } = {};
	for (const { editor, models, exactUsd } of sessions) {
		accumulateCopilotCost(acc, editor, models, exactUsd);
		editorModelUsage[editor] = { ...editorModelUsage[editor], ...models };
	}
	return computeUnpricedTokens(editorModelUsage, acc.modelUsageNoExact, hasPrice);
}

function period(overrides: Partial<PeriodStats>): PeriodStats {
	return { estimatedCost: 0, estimatedCostCopilot: 0, billingGroupCosts: {}, modelUsage: {}, ...overrides } as PeriodStats;
}

test('hasKnownPrice resolves ids like the cost calculation does, and only own keys', () => {
	assert.equal(hasPrice('copilot/gpt-5'), true);
	assert.equal(hasPrice('claude-opus-4-8'), true);
	assert.equal(hasPrice('free-model'), true, 'listed as free is a known price');
	for (const model of ['brand-new-model', 'auto', 'unknown', 'constructor']) { assert.equal(hasPrice(model), false, model); }
});

test('an exactly billed Copilot session is never left out, whatever its model', () => {
	assert.equal(unpriced([{ editor: 'VS Code', models: { 'brand-new-model': usage(1000) }, exactUsd: 0.5 }]), undefined);
});

test('estimated Copilot usage counts only for models without a price', () => {
	assert.equal(unpriced([{ editor: 'VS Code', models: { 'gpt-5': usage(1000), 'free-model': usage(500) } }]), undefined);
	assert.deepEqual(unpriced([{ editor: 'VS Code', models: { 'gpt-5': usage(1000), 'brand-new-model': usage(300, 20), auto: usage(5) } }]), { copilot: 325, other: 0 });
});

test('other providers and custom endpoints count once, apart from Copilot', () => {
	assert.deepEqual(unpriced([
		{ editor: 'Claude Code', models: { 'claude-next': usage(100, 10), 'claude-opus-4-8': usage(900) } },
		{ editor: 'VS Code', models: { 'customendpoint/Mistral/private-model': usage(40, 2) } },
	]), { copilot: 0, other: 152 });
});

test('a negative reconciled remainder does not lower the count', () => {
	assert.deepEqual(unpriced([{ editor: 'VS Code', models: { unknown: usage(-50), 'brand-new-model': usage(30) } }]), { copilot: 30, other: 0 });
	assert.equal(computeUnpricedTokens(undefined, {}, hasPrice), undefined);
});

test('the note appears from 1% of the period\'s tokens', () => {
	const modelUsage = { 'gpt-5': usage(1000) };
	assert.equal(unpricedTokensToShow(period({ modelUsage, unpricedTokens: { copilot: 9, other: 0 } })), 0);
	assert.equal(unpricedTokensToShow(period({ modelUsage, unpricedTokens: { copilot: 6, other: 4 } })), 10);
	assert.equal(unpricedTokensToShow(period({ modelUsage })), 0);
});

test('a GitHub quota top-up covers the Copilot part and leaves the other providers', () => {
	const month = period({ modelUsage: { 'gpt-5': usage(1000) }, unpricedTokens: { copilot: 500, other: 40 } });
	assert.equal(unpricedTokensToShow(month), 540);
	const toppedUp = withUntrackedCopilotCost(month, 12);
	assert.equal(toppedUp.untrackedCopilotCostUsd, 12);
	assert.equal(unpricedTokensToShow(toppedUp), 40);
	assert.equal(unpricedTokensToShow(withUntrackedCopilotCost(toppedUp, null)), 540, 'signing out brings it back');
});
