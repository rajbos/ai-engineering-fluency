import test from 'node:test';
import * as assert from 'node:assert/strict';

import { getVendorBrand, renderVendorBadgeSvg, VENDOR_BRANDS } from '../vendorBrands';
import { getModelBillingProvider } from '../chartDataBuilder';

test('every vendor brand has a distinct hex colour except the neutral ones', () => {
	const colors = Object.entries(VENDOR_BRANDS).filter(([name]) => name !== 'Other' && name !== 'xAI').map(([, b]) => b.color);
	for (const color of colors) { assert.match(color, /^#[0-9A-F]{6}$/i); }
	assert.equal(new Set(colors).size, colors.length);
});

test('GitHub Copilot and OpenAI no longer share a colour', () => {
	assert.notEqual(getVendorBrand('GitHub Copilot').color, getVendorBrand('OpenAI').color);
});

test('every vendor the classifier can return renders a badge', () => {
	for (const model of ['claude-opus-5', 'gpt-5', 'gemini-2', 'mistral-large', 'grok-2', 'qwen3', 'mai-1', 'glm-5-2', 'hydrafusion', 'unknown-x']) {
		assert.ok(VENDOR_BRANDS[getModelBillingProvider(model)], `no brand for ${model}`);
	}
});

test('unknown vendors get a stable colour and their initial', () => {
	const a = getVendorBrand('Mistral (Custom)');
	assert.equal(a.color, getVendorBrand('Mistral (Custom)').color);
	assert.match(a.glyph, />M</);
});

test('badge markup is a self-contained aria-hidden svg using the brand colour', () => {
	const svg = renderVendorBadgeSvg('Anthropic', 20);
	assert.match(svg, /^<svg /);
	assert.match(svg, /aria-hidden="true"/);
	assert.match(svg, /width="20"/);
	assert.ok(svg.includes(VENDOR_BRANDS.Anthropic.color));
});
