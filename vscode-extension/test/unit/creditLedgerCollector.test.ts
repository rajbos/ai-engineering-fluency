import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectLedgerIfDue, localCreditsFromCache, parseDailyCollectionMode, type DailyCollectionDeps } from '../../src/services/creditLedgerCollector';
import { emptyCreditLedger } from '../../../src/creditLedger';

const NOW = new Date(2026, 11, 21, 9);

function quotaFetch(calls: string[]): typeof fetch {
	return (async (input: string | URL | Request) => {
		const url = String(input);
		calls.push(url);
		if (url.endsWith('/copilot_internal/user')) {
			return new Response(JSON.stringify({ quota_snapshots: { premium_interactions: { entitlement: 1000, quota_remaining: 250 } } }), { status: 200 });
		}
		return new Response('{}', { status: 404 });
	}) as typeof fetch;
}

function deps(filePath: string, overrides: Partial<DailyCollectionDeps> = {}): DailyCollectionDeps & { calls: string[]; logs: string[] } {
	const calls: string[] = [];
	const logs: string[] = [];
	return {
		filePath,
		mode: 'auto',
		now: () => NOW,
		quotaToken: async () => 'quota-token',
		activityToken: async () => undefined,
		localCredits: async () => ({ '2026-12-21': 3 }),
		log: m => logs.push(m),
		fetchFn: quotaFetch(calls),
		calls,
		logs,
		...overrides,
	};
}

async function withTempLedger(fn: (file: string) => Promise<void>): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-collector-'));
	try { await fn(path.join(dir, 'credit-ledger.json')); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('parseDailyCollectionMode: anything unknown is auto', () => {
	assert.equal(parseDailyCollectionMode('on'), 'on');
	assert.equal(parseDailyCollectionMode('off'), 'off');
	assert.equal(parseDailyCollectionMode(undefined), 'auto');
	assert.equal(parseDailyCollectionMode('always'), 'auto');
});

test('collectLedgerIfDue: auto waits for a ledger, off never runs, on starts one', async () => {
	await withTempLedger(async file => {
		const auto = deps(file);
		assert.equal(await collectLedgerIfDue(auto), 'no-ledger');
		assert.equal(await collectLedgerIfDue(deps(file, { mode: 'off' })), 'off');
		assert.deepEqual(auto.calls, [], 'no request without a ledger');
		assert.equal(fs.existsSync(file), false);

		const on = deps(file, { mode: 'on' });
		assert.equal(await collectLedgerIfDue(on), 'collected');
		const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
		assert.equal(ledger.snapshots.length, 1);
		assert.equal(ledger.snapshots[0].usedCredits, 750);
		assert.equal(ledger.days['2026-12-21'].localCredits, 3);
		assert.ok(on.logs.some(l => l.includes('no token that can read repositories')));
	});
});

test('collectLedgerIfDue: once a day, and never over a ledger it cannot read', async () => {
	await withTempLedger(async file => {
		const ledger = emptyCreditLedger();
		ledger.snapshots.push({ takenAt: '2026-12-20T08:00:00.000Z', day: '2026-12-20', usedCredits: 100, entitlementCredits: 1000 });
		fs.writeFileSync(file, JSON.stringify(ledger));
		const first = deps(file);
		assert.equal(await collectLedgerIfDue(first), 'collected');
		assert.equal(await collectLedgerIfDue(first), 'not-due');
		assert.equal(first.calls.filter(u => u.endsWith('/copilot_internal/user')).length, 1);

		fs.writeFileSync(file, '{"version":99}');
		assert.equal(await collectLedgerIfDue(deps(file)), 'unreadable');
		assert.equal(fs.readFileSync(file, 'utf8'), '{"version":99}', 'left as it was');
	});
});

test('collectLedgerIfDue: no quota token, or another run holding the lock, collects nothing', async () => {
	await withTempLedger(async file => {
		fs.writeFileSync(file, JSON.stringify(emptyCreditLedger()));
		assert.equal(await collectLedgerIfDue(deps(file, { quotaToken: async () => undefined })), 'no-token');
		fs.writeFileSync(`${file}.lock`, '1');
		assert.equal(await collectLedgerIfDue(deps(file)), 'busy');
		assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).snapshots.length, 0);
	});
});

test('localCreditsFromCache sums exact per-day credits from the window on', () => {
	const days = localCreditsFromCache([
		{ dailyRollups: { '2026-12-19': { copilotExactCostDollars: 1 } as never, '2026-12-21': { copilotExactCostDollars: 0.5 } as never } },
		{ copilotNanoAiu: 2e9, dailyFractions: { '2026-12-21': 1 } },
		{},
	], '2026-12-20');
	assert.deepEqual(days, { '2026-12-21': 52 });
});
