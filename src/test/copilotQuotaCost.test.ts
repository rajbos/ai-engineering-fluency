import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CreditSnapshot } from '../creditLedger';
import { emptyCreditLedger } from '../creditLedger';
import { creditLedgerPath, saveCreditLedgerFile } from '../creditLedgerCollect';
import {
	COPILOT_QUOTA_FILE,
	copilotQuotaUsedUsd,
	parseCopilotQuotaReading,
	readStoredCopilotQuotaUsedUsd,
	storeCopilotQuotaReading,
	trackedBillingGroupCosts,
	withUntrackedCopilotCost,
} from '../copilotQuotaCost';
import type { PeriodStats } from '../types';

// Mid-month, so the local and the UTC month agree in every time zone.
const NOW = new Date('2026-12-15T12:00:00Z');

function reading(takenAt: string, usedCredits: number, extra: Partial<CreditSnapshot> = {}): CreditSnapshot {
	return { takenAt, day: takenAt.slice(0, 10), usedCredits, entitlementCredits: 10_000, ...extra };
}

function month(overrides: Partial<PeriodStats> = {}): PeriodStats {
	return { tokens: 5, estimatedCost: 14, estimatedCostCopilot: 10, billingGroupCosts: { 'GitHub Copilot': 10, Anthropic: 4 }, ...overrides } as PeriodStats;
}

const sum = (p: PeriodStats): number => Object.values(p.billingGroupCosts ?? {}).reduce((a, b) => a + b, 0);

test('withUntrackedCopilotCost: raises every Copilot figure to what GitHub counted, and the total with it', () => {
	const input = month({ cloudAgentCostUsd: 3 });
	const result = withUntrackedCopilotCost(input, 25);
	assert.equal(result.untrackedCopilotCostUsd, 15);
	assert.equal(result.estimatedCostCopilot, 25);
	assert.deepEqual(result.billingGroupCosts, { 'GitHub Copilot': 25, Anthropic: 4 });
	assert.equal(result.estimatedCost, 29);
	assert.equal(result.estimatedCost, sum(result));
	assert.equal(result.cloudAgentCostUsd, 3, 'the cloud agent is part of the tracked cost, not counted again');
	assert.equal(input.estimatedCostCopilot, 10, 'the input is not changed');
});

test('withUntrackedCopilotCost: a missing, lower or equal API figure changes nothing', () => {
	const input = month();
	for (const api of [null, 0, 9.99, 10, 10.004]) { assert.equal(withUntrackedCopilotCost(input, api), input, String(api)); }
});

test('withUntrackedCopilotCost: running again replaces the earlier amount instead of adding to it', () => {
	const first = withUntrackedCopilotCost(month(), 25);
	assert.deepEqual(withUntrackedCopilotCost(first, 25), first);
	const higher = withUntrackedCopilotCost(first, 30);
	assert.equal(higher.untrackedCopilotCostUsd, 20);
	assert.equal(higher.estimatedCost, 34);
	const cleared = withUntrackedCopilotCost(first, null);
	assert.deepEqual(cleared, month(), 'signing out takes the amount back out');
	assert.equal('untrackedCopilotCostUsd' in cleared, false);
});

test('withUntrackedCopilotCost: no local Copilot usage still gets a Copilot cost', () => {
	const input = month({ estimatedCost: 4, estimatedCostCopilot: 0, billingGroupCosts: { Anthropic: 4 } });
	const result = withUntrackedCopilotCost(input, 7);
	assert.deepEqual(result.billingGroupCosts, { Anthropic: 4, 'GitHub Copilot': 7 });
	assert.deepEqual(trackedBillingGroupCosts(result), { Anthropic: 4 });
});

test('withUntrackedCopilotCost: a tracked cost below the rounding tolerance is kept', () => {
	const input = month({ estimatedCost: 0.003, estimatedCostCopilot: 0.003, billingGroupCosts: { 'GitHub Copilot': 0.003 } });
	const near = (actual: number | undefined, expected: number): void => assert.ok(Math.abs((actual ?? NaN) - expected) < 1e-9, `${actual} is not ${expected}`);
	const twice = withUntrackedCopilotCost(withUntrackedCopilotCost(input, 1), 1);
	near(twice.billingGroupCosts?.['GitHub Copilot'], 1);
	near(twice.estimatedCostCopilot, 1);
	near(withUntrackedCopilotCost(twice, null).billingGroupCosts?.['GitHub Copilot'], 0.003);
});

test('trackedBillingGroupCosts: leaves out only the untracked part', () => {
	assert.deepEqual(trackedBillingGroupCosts(withUntrackedCopilotCost(month(), 25)), { 'GitHub Copilot': 10, Anthropic: 4 });
	assert.deepEqual(trackedBillingGroupCosts(month()), { 'GitHub Copilot': 10, Anthropic: 4 });
	assert.equal(trackedBillingGroupCosts({ estimatedCost: 0 }), undefined);
});

test('copilotQuotaUsedUsd: the newest reading of this month, whatever the order', () => {
	const readings = [reading('2026-12-14T09:00:00Z', 900), reading('2026-12-15T09:00:00Z', 1_250), reading('2026-12-02T09:00:00Z', 100)];
	assert.equal(copilotQuotaUsedUsd(readings, NOW), 12.5);
});

test('copilotQuotaUsedUsd: last month, an expired quota and an invalid date are not this month', () => {
	assert.equal(copilotQuotaUsedUsd([], NOW), null);
	assert.equal(copilotQuotaUsedUsd([reading('2026-11-30T23:59:59Z', 9_000)], NOW), null);
	assert.equal(copilotQuotaUsedUsd([reading('2026-12-10T00:00:00Z', 9_000, { resetDate: '2026-12-12T00:00:00Z' })], NOW), null);
	assert.equal(copilotQuotaUsedUsd([reading('nonsense', 9_000)], NOW), null);
});

test('copilotQuotaUsedUsd: no figure while the local month and the quota\'s UTC month differ', () => {
	const edge = new Date('2026-12-15T12:00:00Z');
	edge.getMonth = () => 0; // a clock already in January while UTC is still in December
	assert.equal(copilotQuotaUsedUsd([reading('2026-12-15T09:00:00Z', 1_250)], edge), null);
});

test('parseCopilotQuotaReading: accepts a stored reading and refuses anything else', () => {
	const stored = reading('2026-12-15T09:00:00Z', 5, { resetDate: '2027-01-01T00:00:00Z' });
	assert.deepEqual(parseCopilotQuotaReading(JSON.stringify(stored)), stored);
	for (const bad of ['', 'null', '[]', '{}', JSON.stringify({ ...stored, usedCredits: '5' }), JSON.stringify({ ...stored, usedCredits: -1 }), JSON.stringify({ ...stored, day: 'x' })]) {
		assert.equal(parseCopilotQuotaReading(bad), null, bad);
	}
});

test('stored readings: the newest of the extension\'s reading and the credit ledger wins', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-quota-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	assert.equal(await readStoredCopilotQuotaUsedUsd(dir, NOW), null, 'nothing stored');

	await saveCreditLedgerFile(creditLedgerPath(dir), { ...emptyCreditLedger(), snapshots: [reading('2026-12-13T09:00:00Z', 800)] });
	assert.equal(await readStoredCopilotQuotaUsedUsd(dir, NOW), 8);

	await storeCopilotQuotaReading(dir, reading('2026-12-15T09:00:00Z', 1_000));
	assert.equal(await readStoredCopilotQuotaUsedUsd(dir, NOW), 10);

	await storeCopilotQuotaReading(dir, null);
	assert.equal(fs.existsSync(path.join(dir, COPILOT_QUOTA_FILE)), false);
	assert.equal(await readStoredCopilotQuotaUsedUsd(dir, NOW), 8);

	fs.writeFileSync(creditLedgerPath(dir), 'not json');
	assert.equal(await readStoredCopilotQuotaUsedUsd(dir, NOW), null, 'an unreadable ledger adds nothing');
});
