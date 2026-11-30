import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	computeBudgetStatus,
	budgetStateForPct,
	resolveBudgetThresholds,
	monthKeyForDate,
	formatBudgetAmount,
	formatBudgetProgress,
	DEFAULT_WARNING_THRESHOLD_PCT,
	DEFAULT_EXCEEDED_THRESHOLD_PCT,
	type BudgetConfig,
} from '../budgets';
import type { ModelPricing, ModelUsage } from '../types';

const NOW = new Date(2026, 5, 15, 12, 0, 0); // 2026-06-15 local noon

test('monthKeyForDate uses the local calendar month', () => {
	assert.equal(monthKeyForDate(NOW), '2026-06');
	assert.equal(monthKeyForDate(new Date(2026, 0, 1)), '2026-01');
	assert.equal(monthKeyForDate(new Date(2026, 11, 31, 23, 59)), '2026-12');
});

test('computeBudgetStatus returns null when no limit is configured', () => {
	assert.equal(computeBudgetStatus(null, { monthTokens: 100 }, {}), null);
	assert.equal(computeBudgetStatus(undefined, { monthTokens: 100 }), null);
	assert.equal(computeBudgetStatus({}, { monthTokens: 100 }), null);
	assert.equal(computeBudgetStatus({ monthlyTokens: 0, monthlyCostUsd: 0 }, { monthTokens: 100 }), null);
	assert.equal(computeBudgetStatus({ monthlyTokens: -5 }, { monthTokens: 100 }), null);
});

test('token budget: limit, spent, pct and default thresholds', () => {
	const status = computeBudgetStatus(
		{ monthlyTokens: 1_000_000 },
		{ monthTokens: 250_000, now: NOW }
	);
	assert.ok(status);
	assert.equal(status.kind, 'tokens');
	assert.equal(status.unit, 'tokens');
	assert.equal(status.limit, 1_000_000);
	assert.equal(status.spent, 250_000);
	assert.equal(status.pct, 25);
	assert.equal(status.state, 'ok');
	assert.equal(status.warningThresholdPct, DEFAULT_WARNING_THRESHOLD_PCT);
	assert.equal(status.exceededThresholdPct, DEFAULT_EXCEEDED_THRESHOLD_PCT);
	assert.equal(status.period, 'month');
	assert.equal(status.monthKey, '2026-06');
});

test('cost budget is priced from monthModelUsage via injected pricing when monthCostUsd is absent', () => {
	const pricing: { [key: string]: ModelPricing } = {
		'model-x': { inputCostPerMillion: 3, outputCostPerMillion: 15 },
	};
	const modelUsage: ModelUsage = {
		'model-x': { inputTokens: 1_000_000, outputTokens: 200_000, sessions: 1 },
	};
	// provider source: 1M * $3 + 0.2M * $15 = $3 + $3 = $6
	const status = computeBudgetStatus(
		{ monthlyCostUsd: 10 },
		{ monthTokens: 0, monthModelUsage: modelUsage, now: NOW },
		{ modelPricing: pricing, pricingSource: 'provider' }
	);
	assert.ok(status);
	assert.equal(status.kind, 'cost');
	assert.equal(status.unit, 'USD');
	assert.equal(status.spent, 6);
	assert.equal(status.pct, 60);
	assert.equal(status.state, 'ok');
});

test('precomputed monthCostUsd wins over monthModelUsage', () => {
	const status = computeBudgetStatus(
		{ monthlyCostUsd: 20 },
		{ monthTokens: 0, monthCostUsd: 15, monthModelUsage: { m: { inputTokens: 999, outputTokens: 0, sessions: 1 } }, now: NOW },
		{ modelPricing: {}, pricingSource: 'provider' }
	);
	assert.ok(status);
	assert.equal(status.spent, 15);
	assert.equal(status.pct, 75);
	assert.equal(status.state, 'ok'); // default warning threshold is 80
});

test('custom thresholds drive the state boundaries', () => {
	const config: BudgetConfig = {
		monthlyTokens: 1000,
		warningThresholdPct: 50,
		exceededThresholdPct: 90,
	};
	assert.equal(computeBudgetStatus(config, { monthTokens: 499, now: NOW })!.state, 'ok');
	assert.equal(computeBudgetStatus(config, { monthTokens: 500, now: NOW })!.state, 'warning');
	assert.equal(computeBudgetStatus(config, { monthTokens: 899, now: NOW })!.state, 'warning');
	assert.equal(computeBudgetStatus(config, { monthTokens: 900, now: NOW })!.state, 'exceeded');
	assert.equal(computeBudgetStatus(config, { monthTokens: 5000, now: NOW })!.pct, 500);
});

test('when both limits are set, the one with the higher pct is active (cost wins ties)', () => {
	const both = computeBudgetStatus(
		{ monthlyTokens: 1_000_000, monthlyCostUsd: 10 },
		{ monthTokens: 900_000, monthCostUsd: 5, now: NOW }
	);
	assert.ok(both);
	assert.equal(both.kind, 'tokens'); // 90% > 50%
	assert.equal(both.pct, 90);

	const tie = computeBudgetStatus(
		{ monthlyTokens: 1_000_000, monthlyCostUsd: 10 },
		{ monthTokens: 500_000, monthCostUsd: 5, now: NOW }
	);
	assert.ok(tie);
	assert.equal(tie.kind, 'cost'); // 50% == 50%, cost preferred
});

test('resolveBudgetThresholds applies defaults and clamps warning above exceeded', () => {
	assert.deepEqual(resolveBudgetThresholds({}), {
		warningThresholdPct: 80,
		exceededThresholdPct: 100,
	});
	assert.deepEqual(resolveBudgetThresholds({ warningThresholdPct: 95, exceededThresholdPct: 90 }), {
		warningThresholdPct: 90,
		exceededThresholdPct: 90,
	});
	assert.deepEqual(resolveBudgetThresholds({ warningThresholdPct: 0, exceededThresholdPct: 0 }), {
		warningThresholdPct: 80,
		exceededThresholdPct: 100,
	});
});

test('budgetStateForPct boundaries', () => {
	assert.equal(budgetStateForPct(0, 80, 100), 'ok');
	assert.equal(budgetStateForPct(79.9, 80, 100), 'ok');
	assert.equal(budgetStateForPct(80, 80, 100), 'warning');
	assert.equal(budgetStateForPct(99.9, 80, 100), 'warning');
	assert.equal(budgetStateForPct(100, 80, 100), 'exceeded');
	assert.equal(budgetStateForPct(250, 80, 100), 'exceeded');
});

test('pct is rounded to one decimal', () => {
	const status = computeBudgetStatus(
		{ monthlyTokens: 3 },
		{ monthTokens: 1, now: NOW }
	);
	assert.ok(status);
	assert.equal(status.pct, 33.3);
});

test('negative token spend is clamped to 0', () => {
	const status = computeBudgetStatus({ monthlyTokens: 100 }, { monthTokens: -50, now: NOW });
	assert.ok(status);
	assert.equal(status.spent, 0);
	assert.equal(status.pct, 0);
});

test('formatBudgetAmount formats tokens with K/M/B and cost as USD', () => {
	assert.equal(formatBudgetAmount('tokens', 0), '0');
	assert.equal(formatBudgetAmount('tokens', 999), '999');
	assert.equal(formatBudgetAmount('tokens', 42_000_000), '42.0M');
	assert.equal(formatBudgetAmount('tokens', 1_500_000_000), '1.5B');
	assert.equal(formatBudgetAmount('cost', 3.2), '$3.20');
	assert.equal(formatBudgetAmount('cost', 1234.5), '$1,234.50');
});

test('formatBudgetProgress renders spent/limit', () => {
	const status = computeBudgetStatus(
		{ monthlyCostUsd: 10 },
		{ monthTokens: 0, monthCostUsd: 3.2, now: NOW }
	);
	assert.ok(status);
	assert.equal(formatBudgetProgress(status), '$3.20/$10.00');
});
