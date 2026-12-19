import test from 'node:test';
import * as assert from 'node:assert/strict';

import { computeBillingGroupCosts } from '../chartDataBuilder';
import type { ModelUsage } from '../types';

const copilotUsage: ModelUsage = {
	'gpt-4o': { inputTokens: 100, outputTokens: 20, sessions: 1 },
};
const anthropicUsage: ModelUsage = {
	'claude-sonnet-4.5': { inputTokens: 200, outputTokens: 40, sessions: 1 },
};

test('computeBillingGroupCosts groups editors by provider and selects the pricing source', () => {
	const sources: string[] = [];
	const result = computeBillingGroupCosts(
		{ 'VS Code': copilotUsage, 'Claude Code': anthropicUsage },
		undefined,
		(usage, source) => {
			sources.push(source);
			assert.ok(usage['gpt-4o'] || usage['claude-sonnet-4.5']);
			return source === 'copilot' ? 1.25 : 0.5;
		},
	);

	assert.deepEqual(result, { 'GitHub Copilot': 1.25, Anthropic: 0.5 });
	assert.deepEqual(sources.sort(), ['copilot', 'provider']);
});

test('computeBillingGroupCosts applies a host-provided Copilot total only to the Copilot group', () => {
	const result = computeBillingGroupCosts(
		{ 'VS Code': copilotUsage, 'Claude Code': anthropicUsage },
		2.75,
		(_usage, source) => source === 'copilot' ? 1 : 0.5,
	);

	assert.equal(result['GitHub Copilot'], 2.75);
	assert.equal(result.Anthropic, 0.5);
});

test('computeBillingGroupCosts returns no costs when editor model usage is unavailable', () => {
	assert.deepEqual(
		computeBillingGroupCosts(undefined, undefined, () => {
			throw new Error('cost calculation should not be called');
		}),
		{},
	);
});
