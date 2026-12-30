import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelPricing } from '../types';
import modelPricingData from '../modelPricing.json';
import { calculateEstimatedCost, getLongContextInfo } from '../tokenEstimation';
import { getModelLookupCandidates } from '../webview/shared/modelUtils';

const PRICING = (modelPricingData as unknown as { pricing: Record<string, ModelPricing> }).pricing;

test('every Claude entry with a 5-minute cache-write rate also has the 1-hour rate', () => {
	const missing: string[] = [];
	for (const [id, p] of Object.entries(PRICING)) {
		if (!id.startsWith('claude-') || p.cacheCreationCostPerMillion === undefined) { continue; }
		if (p.cacheCreation1hCostPerMillion === undefined) { missing.push(id); }
	}
	assert.deepEqual(missing, [], 'Claude entries missing cacheCreation1hCostPerMillion');
});

test('Claude 5.x 1-hour cache-write rates match the published prices', () => {
	const expected: Record<string, number> = {
		'claude-opus-5': 10, 'claude-opus-5.5': 8, 'claude-opus-5.6': 8,
		'claude-sonnet-5.5': 4, 'claude-sonnet-5.6': 4,
		'claude-fable-5.1': 20, 'claude-fable-5.2': 16, 'claude-haiku-5.5': 0.2,
	};
	for (const [id, rate] of Object.entries(expected)) {
		assert.equal(PRICING[id].cacheCreation1hCostPerMillion, rate, id);
	}
});

test('Mistral GLM 5.3 entries are priced', () => {
	assert.equal(PRICING['zai-glm-5-3'].inputCostPerMillion, 1.4);
	assert.equal(PRICING['zai-glm-5-3'].cachedInputCostPerMillion, 0.14);
	assert.equal(PRICING['zai-glm-5-3'].outputCostPerMillion, 4.4);
	assert.equal(PRICING['zai-glm-5-3-flash'].inputCostPerMillion, 0.15);
	assert.equal(PRICING['zai-glm-5-3-flash'].cachedInputCostPerMillion, 0.03);
	assert.equal(PRICING['zai-glm-5-3-flash'].outputCostPerMillion, 0.5);
});

test('long-context tiers exist for Haiku 5.5 and every GPT-6 model', () => {
	const haiku = getLongContextInfo('claude-haiku-5.5', PRICING);
	assert.equal(haiku?.thresholdTokens, 100_000);
	assert.equal(haiku?.longContextInputCostPerMillion, 0.5);
	assert.equal(PRICING['claude-haiku-5.5'].copilotPricing?.longContext?.outputCostPerMillion, 2.5);
	for (const id of Object.keys(PRICING).filter(k => /^gpt-6/.test(k))) {
		const info = getLongContextInfo(id, PRICING);
		assert.equal(info?.thresholdTokens, 272_000, id);
		assert.equal(info?.longContextInputCostPerMillion, PRICING[id].inputCostPerMillion * 2, id);
		// The default Copilot tier must equal the top-level rates so 'copilot' costs do not change.
		assert.equal(PRICING[id].copilotPricing?.outputCostPerMillion, PRICING[id].outputCostPerMillion, id);
	}
	assert.equal(PRICING['gpt-6-luna'].copilotPricing?.longContext?.outputCostPerMillion, 0.75);
	assert.equal(PRICING['gpt-6.3-astra'].copilotPricing?.longContext?.outputCostPerMillion, 60);
	assert.equal(PRICING['gpt-6-astra'].copilotPricing?.longContext?.outputCostPerMillion, 75);
});

test('Antigravity Helium level suffixes (including -extra) resolve to a price', () => {
	for (const level of ['low', 'medium', 'high', 'extra']) {
		const cost = calculateEstimatedCost({ [`gemini-helium-${level}`]: { inputTokens: 1_000_000, outputTokens: 0, sessions: 0 } }, PRICING, 'provider');
		assert.equal(cost, PRICING['gemini-helium'].inputCostPerMillion, level);
	}
	assert.deepEqual(getModelLookupCandidates('gemini-helium-extra'), ['gemini-helium-extra', 'gemini-helium']);
});
