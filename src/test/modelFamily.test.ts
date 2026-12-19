import test from 'node:test';
import * as assert from 'node:assert/strict';

import modelPricingData from '../modelPricing.json';
import { getModelFamilyName, getModelDisplayName } from '../webview/shared/modelUtils';
import { getBundledModelDisplayName, getBundledModelFamilyName } from '../modelDisplayNames';

test('getModelFamilyName: drops versions, dates and qualifiers', () => {
	const cases: Array<[string, string]> = [
		['Claude Opus 4.6', 'Claude Opus'],
		['Claude Opus 4.6 (Fast Mode Preview)', 'Claude Opus'],
		['Claude Haiku 4.5 (2025-10-01)', 'Claude Haiku'],
		['Claude Haiku', 'Claude Haiku'],
		['Gemini 2.5 Pro', 'Gemini Pro'],
		['Gemini 3 Pro (Preview)', 'Gemini Pro'],
		['Gemini 2.0 Flash Lite', 'Gemini Flash Lite'],
		['GPT-5', 'GPT'],
		['GPT-5.1 Codex', 'GPT Codex'],
		['GPT-4o', 'GPT'],
		['GPT-5.4 mini', 'GPT Mini'],
		['GPT-4o Mini', 'GPT Mini'],
		['GPT-6.1 Sol', 'GPT Sol'],
		['o3-mini', 'OpenAI o-series'],
		['o1-preview', 'OpenAI o-series'],
		['Grok 4.5', 'Grok'],
		['Mistral Large 2.1', 'Mistral Large'],
		['Ministral 3B', 'Ministral'],
		['Kimi K3.1 Pro', 'Kimi Pro'],
		['DeepSeek V4 Flash (free)', 'DeepSeek Flash'],
		['Qwen2.5', 'Qwen'],
		['MAI-Code-1-Flash[^mai-code-1-flash]', 'MAI Code Flash'],
	];
	for (const [name, family] of cases) {
		assert.equal(getModelFamilyName(name), family, name);
	}
});

test('getModelFamilyName: a name that is only a version falls back to the name itself', () => {
	assert.equal(getModelFamilyName('4.6'), '4.6');
});

test('getModelFamilyName: every priced model gets a non-empty family', () => {
	for (const modelId of Object.keys(modelPricingData.pricing)) {
		assert.ok(getBundledModelFamilyName(modelId).trim().length > 0, modelId);
	}
});

test('getBundledModelDisplayName: resolves friendly names outside a webview', () => {
	// Host code has no window.__MODEL_PRICING__; the bundled lookup reads the pricing JSON instead.
	assert.equal(getBundledModelDisplayName('claude-opus-4.6'), 'Claude Opus 4.6');
	assert.equal(getBundledModelDisplayName('claude-opus-4-6'), 'Claude Opus 4.6');
	assert.equal(getBundledModelDisplayName('copilot/gpt-4o'), 'GPT-4o');
	assert.equal(getBundledModelDisplayName('auto'), 'Auto');
	assert.equal(getBundledModelDisplayName('some-unknown-model'), 'some-unknown-model');
});

test('getBundledModelFamilyName: groups model ids into families', () => {
	assert.equal(getBundledModelFamilyName('claude-opus-4.6'), 'Claude Opus');
	assert.equal(getBundledModelFamilyName('claude-opus-4.8-(fast-mode)-(preview)'), 'Claude Opus');
	assert.equal(getBundledModelFamilyName('gemini-3.1-pro'), 'Gemini Pro');
});

test('getModelDisplayName: an explicit empty name map falls back to the raw id', () => {
	assert.equal(getModelDisplayName('claude-opus-4.6', {}), 'claude-opus-4.6');
});
