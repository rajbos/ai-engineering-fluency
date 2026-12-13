import test from 'node:test';
import * as assert from 'node:assert/strict';

import { buildTaskCategoryCostRows, mergeTaskCategoryCost } from '../taskCategoryCost';
import { mergeSessionSpend, createEmptyUsageAnalysisPeriod } from '../usageAnalysisMerge';
import { TASK_CATEGORIES, type TaskCategoryBreakdown } from '../taskClassification';
import type { ModelPricing, ModelUsage } from '../types';

// $1/M input, $2/M output: 1M input + 1M output costs exactly $3.
const pricing: { [key: string]: ModelPricing } = {
	'cheap-model': { inputCostPerMillion: 1, outputCostPerMillion: 2 } as ModelPricing,
	'pricey-model': { inputCostPerMillion: 10, outputCostPerMillion: 20 } as ModelPricing,
};
const cheapUsage: ModelUsage = { 'cheap-model': { inputTokens: 1_000_000, outputTokens: 1_000_000, sessions: 1 } };
const priceyUsage: ModelUsage = { 'pricey-model': { inputTokens: 1_000_000, outputTokens: 1_000_000, sessions: 1 } };

function shares(partial: Partial<TaskCategoryBreakdown>): TaskCategoryBreakdown {
	const zero = Object.fromEntries(TASK_CATEGORIES.map(c => [c, 0])) as TaskCategoryBreakdown;
	return { ...zero, ...partial };
}

function close(actual: number | undefined, expected: number, message?: string): void {
	assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${message ?? ''} expected ${expected}, got ${actual}`);
}

test('mergeTaskCategoryCost splits tokens, sessions and cost by the category shares', () => {
	const period = createEmptyUsageAnalysisPeriod();
	mergeTaskCategoryCost(period, {
		tokens: 2_000_000, modelUsage: cheapUsage, taskCategory: 'Coding',
		taskCategoryShares: shares({ Coding: 0.75, Debugging: 0.25 }), sessionWeight: 1,
	}, pricing);
	close(period.taskCategoryCost?.Coding?.tokens, 1_500_000);
	close(period.taskCategoryCost?.Coding?.sessions, 0.75);
	close(period.taskCategoryCost?.Coding?.costUsd, 2.25);
	close(period.taskCategoryCost?.Debugging?.costUsd, 0.75);
	assert.equal(period.taskCategoryCost?.Testing, undefined, 'zero-share categories get no entry');
});

test('mergeTaskCategoryCost falls back to the primary category, then Conversation', () => {
	const period = createEmptyUsageAnalysisPeriod();
	mergeTaskCategoryCost(period, { tokens: 100, modelUsage: cheapUsage, taskCategory: 'Git Ops', taskCategoryShares: shares({}), sessionWeight: 1 }, pricing);
	mergeTaskCategoryCost(period, { tokens: 50, modelUsage: {}, sessionWeight: 1 }, pricing);
	close(period.taskCategoryCost?.['Git Ops']?.costUsd, 3);
	close(period.taskCategoryCost?.Conversation?.tokens, 50);
});

test('mergeTaskCategoryCost prefers exact Copilot billing over the estimate', () => {
	const period = createEmptyUsageAnalysisPeriod();
	mergeTaskCategoryCost(period, { tokens: 10, modelUsage: priceyUsage, taskCategory: 'Coding', exactCostDollars: 0.5, sessionWeight: 1 }, pricing);
	close(period.taskCategoryCost?.Coding?.costUsd, 0.5);
});

test('mergeTaskCategoryCost counts a sub-agent transcript\'s spend but not as a session', () => {
	const period = createEmptyUsageAnalysisPeriod();
	mergeTaskCategoryCost(period, { tokens: 10, modelUsage: cheapUsage, taskCategory: 'Delegation', sessionWeight: 0 }, pricing);
	close(period.taskCategoryCost?.Delegation?.sessions, 0);
	close(period.taskCategoryCost?.Delegation?.costUsd, 3);
});

test('mergeTaskCategoryCost ignores empty sessions and unsafe category keys', () => {
	const period = createEmptyUsageAnalysisPeriod();
	mergeTaskCategoryCost(period, { tokens: 0, modelUsage: {}, taskCategory: 'Coding', sessionWeight: 1 }, pricing);
	assert.equal(period.taskCategoryCost, undefined);
	mergeTaskCategoryCost(period, {
		tokens: 10, modelUsage: {}, taskCategory: '__proto__' as never,
		taskCategoryShares: { __proto__: 1 } as never, sessionWeight: 1,
	}, pricing);
	assert.equal(({} as Record<string, unknown>).tokens, undefined, 'Object.prototype untouched');
	const totals = period.taskCategoryCost as Record<string, { tokens: number }> | undefined;
	close(totals?.Conversation?.tokens, 10, 'an unsafe primary category falls back to Conversation');
});

test('mergeSessionSpend fills both the model efficiency and the task-category cost', () => {
	const period = createEmptyUsageAnalysisPeriod();
	mergeSessionSpend(period, { modelUsage: cheapUsage, taskCategory: 'Testing' }, undefined, { tokens: 2_000_000, sessionWeight: 1 }, pricing);
	assert.ok(period.modelEfficiency?.['cheap-model'], 'model efficiency merged');
	close(period.taskCategoryCost?.Testing?.costUsd, 3);
});

test('buildTaskCategoryCostRows ranks by cost and derives shares and cost per session', () => {
	const period = createEmptyUsageAnalysisPeriod();
	// Coding: most tokens, cheap model. Delegation: fewer tokens, pricey model.
	mergeTaskCategoryCost(period, { tokens: 3_000_000, modelUsage: cheapUsage, taskCategory: 'Coding', sessionWeight: 1 }, pricing);
	mergeTaskCategoryCost(period, { tokens: 1_000_000, modelUsage: priceyUsage, taskCategory: 'Delegation', sessionWeight: 1 }, pricing);
	mergeTaskCategoryCost(period, { tokens: 1_000_000, modelUsage: priceyUsage, taskCategory: 'Delegation', sessionWeight: 1 }, pricing);
	const rows = buildTaskCategoryCostRows(period.taskCategoryCost);
	assert.deepEqual(rows.map(r => r.category), ['Delegation', 'Coding']);
	const [delegation, coding] = rows;
	close(delegation.costUsd, 60);
	close(delegation.tokenSharePercent, 40);
	close(delegation.costSharePercent, (60 / 63) * 100);
	close(delegation.costPerSession ?? undefined, 30);
	close(coding.tokenSharePercent, 60);
});

test('buildTaskCategoryCostRows handles empty totals, zero cost and zero-session rows', () => {
	assert.deepEqual(buildTaskCategoryCostRows(undefined), []);
	assert.deepEqual(buildTaskCategoryCostRows({}), []);
	const rows = buildTaskCategoryCostRows({ Coding: { tokens: 100, sessions: 0, costUsd: 0 } });
	assert.equal(rows.length, 1);
	assert.equal(rows[0].costSharePercent, 0, 'no cost anywhere means a 0% share, not NaN');
	assert.equal(rows[0].costPerSession, null);
	close(rows[0].tokenSharePercent, 100);
});
