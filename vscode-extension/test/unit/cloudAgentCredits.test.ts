import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { PeriodStats } from '../../../src/types';
import {
	addMonthCredits,
	cloudAgentCreditsForMonth,
	mergeCreditsByMonth,
	utcMonthKey,
	withCloudAgentCost,
} from '../../src/cloudAgentCredits';

function period(overrides: Partial<PeriodStats> = {}): PeriodStats {
	return { tokens: 0, sessions: 0, ...overrides } as PeriodStats;
}

test('utcMonthKey: uses the UTC month, not the local one', () => {
	assert.equal(utcMonthKey('2026-11-30T23:59:59Z'), '2026-11');
	assert.equal(utcMonthKey('2026-12-01T00:00:00Z'), '2026-12');
	assert.equal(utcMonthKey(new Date(Date.UTC(2026, 0, 31, 23, 30))), '2026-01');
	assert.equal(utcMonthKey(Date.UTC(2026, 5, 1)), '2026-06');
});

test('utcMonthKey: missing or unparseable timestamps have no month', () => {
	for (const bad of [undefined, null, '', 'not a date', Number.NaN]) {
		assert.equal(utcMonthKey(bad as never), undefined, String(bad));
	}
});

test('addMonthCredits / mergeCreditsByMonth: sum buckets and ignore junk', () => {
	const target: Record<string, number> = {};
	addMonthCredits(target, '2026-11', 2.5);
	addMonthCredits(target, '2026-11', 1);
	addMonthCredits(target, undefined, 9);
	addMonthCredits(target, '2026-10', 0);
	addMonthCredits(target, '2026-10', -4);
	addMonthCredits(target, '2026-10', Number.NaN);
	assert.deepEqual(target, { '2026-11': 3.5 });

	mergeCreditsByMonth(target, { '2026-11': 1.5, '2026-12': 2 });
	mergeCreditsByMonth(target, undefined);
	assert.deepEqual(target, { '2026-11': 5, '2026-12': 2 });
});

test('cloudAgentCreditsForMonth: 0 without a snapshot, a bucket, or a sane value', () => {
	assert.equal(cloudAgentCreditsForMonth(undefined, '2026-11'), 0);
	assert.equal(cloudAgentCreditsForMonth({}, '2026-11'), 0);
	assert.equal(cloudAgentCreditsForMonth({ '2026-11': -3 }, '2026-11'), 0);
	assert.equal(cloudAgentCreditsForMonth({ '2026-11': Number.NaN }, '2026-11'), 0);
	assert.equal(cloudAgentCreditsForMonth({ '2026-10': 8, '2026-11': 7 }, '2026-11'), 7);
});

test('withCloudAgentCost: adds credits at $0.01 to the Copilot figures and records the share', () => {
	const result = withCloudAgentCost(period({
		estimatedCostCopilot: 10,
		billingGroupCosts: { 'GitHub Copilot': 10, Anthropic: 4 },
	}), 750);
	assert.equal(result.cloudAgentCostUsd, 7.5);
	assert.equal(result.estimatedCostCopilot, 17.5);
	assert.deepEqual(result.billingGroupCosts, { 'GitHub Copilot': 17.5, Anthropic: 4 });
});

test('withCloudAgentCost: creates the Copilot group when there was no local Copilot usage', () => {
	const result = withCloudAgentCost(period({ billingGroupCosts: { Anthropic: 4 } }), 100);
	assert.deepEqual(result.billingGroupCosts, { Anthropic: 4, 'GitHub Copilot': 1 });
	assert.equal(result.estimatedCostCopilot, 1);
});

test('withCloudAgentCost: does not mutate the input, and returns it unchanged for no credits', () => {
	const input = period({ estimatedCostCopilot: 2, billingGroupCosts: { 'GitHub Copilot': 2 } });
	const out = withCloudAgentCost(input, 50);
	assert.notEqual(out, input);
	assert.deepEqual(input.billingGroupCosts, { 'GitHub Copilot': 2 });
	assert.equal(input.cloudAgentCostUsd, undefined);

	for (const none of [0, -5, Number.NaN]) {
		assert.equal(withCloudAgentCost(input, none), input, String(none));
	}
});

const sumGroups = (p: PeriodStats) => Object.values(p.billingGroupCosts ?? {}).reduce((a, b) => a + b, 0);

test('withCloudAgentCost: adds the cloud-agent cost to the month total exactly once (#3006)', () => {
	const input = period({
		estimatedCost: 14,
		estimatedCostCopilot: 10,
		billingGroupCosts: { 'GitHub Copilot': 10, Anthropic: 4 },
	});
	assert.equal(input.estimatedCost, sumGroups(input));
	const result = withCloudAgentCost(input, 750);
	assert.equal(result.estimatedCost, 21.5);
	assert.equal(result.estimatedCost, sumGroups(result));
	assert.equal(input.estimatedCost, 14);
});

test('withCloudAgentCost: total grows by the cloud-agent cost even with no local usage', () => {
	const result = withCloudAgentCost(period({ estimatedCost: 0 }), 100);
	assert.equal(result.estimatedCost, 1);
	assert.equal(result.estimatedCost, sumGroups(result));
	assert.equal(withCloudAgentCost(period({}), 100).estimatedCost, 1);
});
