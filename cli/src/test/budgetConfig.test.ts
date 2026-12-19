/**
 * Unit tests for the CLI config file (cli-config.json) that stores the per-user budget,
 * and for the `budget` key in the `segment --json` payload. See cli/src/config.ts and
 * cli/src/commands/segment.ts (issue #2804).
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { loadCliConfig, saveCliConfig, getBudgetConfig, updateBudgetConfig, CLI_CONFIG_VERSION } from '../config';
import { buildJsonPayload } from '../commands/segment';
import { computeBudgetStatus } from '../../../src/budgets';

function tempConfigPath(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-config-test-'));
	return path.join(dir, 'cli-config.json');
}

test('loadCliConfig returns an empty config for a missing file and never throws on corrupt JSON', () => {
	const missing = path.join(os.tmpdir(), `cli-config-missing-${process.pid}.json`);
	assert.deepEqual(loadCliConfig(missing), { version: CLI_CONFIG_VERSION });

	const corrupt = tempConfigPath();
	fs.writeFileSync(corrupt, '{ not json', 'utf-8');
	assert.deepEqual(loadCliConfig(corrupt), { version: CLI_CONFIG_VERSION });

	const array = tempConfigPath();
	fs.writeFileSync(array, '[1,2]', 'utf-8');
	assert.deepEqual(loadCliConfig(array), { version: CLI_CONFIG_VERSION });
});

test('save + load round-trips the budget and preserves unknown keys', () => {
	const file = tempConfigPath();
	saveCliConfig({ version: CLI_CONFIG_VERSION, budget: { monthlyTokens: 1_000_000, monthlyCostUsd: 10, warningThresholdPct: 70 }, futureKey: { x: 1 } }, file);
	const loaded = loadCliConfig(file);
	assert.deepEqual(loaded.budget, { monthlyTokens: 1_000_000, monthlyCostUsd: 10, warningThresholdPct: 70 });
	assert.deepEqual(loaded.futureKey, { x: 1 });
	assert.equal(loaded.version, CLI_CONFIG_VERSION);
	assert.deepEqual(getBudgetConfig(file), loaded.budget);
});

test('a non-object budget section is dropped on load', () => {
	const file = tempConfigPath();
	fs.writeFileSync(file, JSON.stringify({ version: 1, budget: 42 }), 'utf-8');
	assert.deepEqual(loadCliConfig(file).budget, undefined);
	assert.deepEqual(getBudgetConfig(file), {});
});

test('updateBudgetConfig merges patches, and undefined values remove keys', () => {
	const file = tempConfigPath();
	let budget = updateBudgetConfig({ monthlyTokens: 5_000_000, warningThresholdPct: 80 }, file);
	assert.deepEqual(budget, { monthlyTokens: 5_000_000, warningThresholdPct: 80 });

	budget = updateBudgetConfig({ monthlyCostUsd: 25 }, file);
	assert.deepEqual(budget, { monthlyTokens: 5_000_000, warningThresholdPct: 80, monthlyCostUsd: 25 });

	// Clearing the last key removes the whole budget section
	budget = updateBudgetConfig({ monthlyTokens: undefined, monthlyCostUsd: undefined, warningThresholdPct: undefined }, file);
	assert.deepEqual(budget, {});
	assert.equal(loadCliConfig(file).budget, undefined);
});

test('budget status flows from the config file into a BudgetStatus via shared src/budgets.ts', () => {
	const file = tempConfigPath();
	updateBudgetConfig({ monthlyTokens: 1_000_000, monthlyCostUsd: 10 }, file);
	const config = getBudgetConfig(file);
	const now = new Date(2026, 5, 15);
	const status = computeBudgetStatus(config, { monthTokens: 800_000, monthCostUsd: 9, now });
	assert.ok(status);
	// 90% cost vs 80% tokens -> cost is the active budget
	assert.equal(status.kind, 'cost');
	assert.equal(status.pct, 90);
	assert.equal(status.state, 'warning'); // default thresholds 80/100
});

test('segment --json payload carries the budget key (null when unset, status when set)', () => {
	const entry = {
		updatedAt: '2026-08-25T12:20:51.085Z',
		formatted: '7.7M today · 12.3M month · 1.5B 30d · $9.00/$10.00',
		todayTokens: 7_700_000,
		thisMonthTokens: 12_300_000,
		last30DaysTokens: 1_500_000_000,
		budget: computeBudgetStatus({ monthlyCostUsd: 10 }, { monthTokens: 0, monthCostUsd: 9, now: new Date(2026, 7, 25) }),
	};
	const payload = JSON.parse(buildJsonPayload(entry, true));
	assert.equal(payload.budget.kind, 'cost');
	assert.equal(payload.budget.limit, 10);
	assert.equal(payload.budget.spent, 9);
	assert.equal(payload.budget.pct, 90);

	const withoutBudget = JSON.parse(buildJsonPayload({ ...entry, budget: undefined }, true));
	assert.equal(withoutBudget.budget, null);
});

test('a pre-rename ~/.copilot-token-tracker/cli-config.json is picked up from ~/.ai-engineering-fluency', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-config-home-'));
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	try {
		const { resetDataDirMigrationForTests } = await import('../../../src/dataDir');
		resetDataDirMigrationForTests();
		const legacy = path.join(home, '.copilot-token-tracker');
		fs.mkdirSync(legacy, { recursive: true });
		fs.writeFileSync(path.join(legacy, 'cli-config.json'), JSON.stringify({ version: 1, budget: { monthlyTokens: 42 } }), 'utf-8');

		const { getConfigPath } = await import('../config');
		const configPath = getConfigPath();
		assert.equal(configPath, path.join(home, '.ai-engineering-fluency', 'cli-config.json'));
		assert.deepEqual(loadCliConfig(configPath).budget, { monthlyTokens: 42 });
		resetDataDirMigrationForTests();
	} finally {
		process.env.HOME = saved.HOME;
		process.env.USERPROFILE = saved.USERPROFILE;
		fs.rmSync(home, { recursive: true, force: true });
	}
});
