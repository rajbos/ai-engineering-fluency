import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { emptyCreditLedger, type CreditLedger } from '../creditLedger';
import {
	CREDIT_LEDGER_LOCK_STALE_MS,
	collectCreditLedger,
	dailyCollectionSinceDay,
	isDailyCollectionDue,
	loadCreditLedgerFile,
	saveCreditLedgerFile,
	withCreditLedgerLock,
} from '../creditLedgerCollect';

function ledgerWithReadings(...days: string[]): CreditLedger {
	const ledger = emptyCreditLedger();
	for (const day of days) { ledger.snapshots.push({ takenAt: `${day}T08:00:00.000Z`, day, usedCredits: 100, entitlementCredits: 1000 }); }
	return ledger;
}

function tempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-collect-'));
}

/** A fetch that answers the quota endpoint and fails everything else. */
function quotaOnlyFetch(remaining: number): typeof fetch {
	return (async (input: string | URL | Request) => {
		const url = String(input);
		if (url.endsWith('/copilot_internal/user')) {
			return new Response(JSON.stringify({ quota_snapshots: { premium_interactions: { entitlement: 1000, quota_remaining: remaining } } }), { status: 200 });
		}
		return new Response('{}', { status: 404 });
	}) as typeof fetch;
}

test('isDailyCollectionDue: due until the ledger has a reading for today', () => {
	assert.equal(isDailyCollectionDue(emptyCreditLedger(), '2026-12-21'), true);
	assert.equal(isDailyCollectionDue(ledgerWithReadings('2026-12-20'), '2026-12-21'), true);
	assert.equal(isDailyCollectionDue(ledgerWithReadings('2026-12-21', '2026-12-20'), '2026-12-21'), false);
});

test('dailyCollectionSinceDay reaches back to the last reading, at most 31 days, 14 without one', () => {
	assert.equal(dailyCollectionSinceDay(ledgerWithReadings('2026-12-18', '2026-12-10'), '2026-12-21'), '2026-12-18', 'a weekend with the editor closed is read too');
	assert.equal(dailyCollectionSinceDay(ledgerWithReadings('2026-10-01'), '2026-12-21'), '2026-11-21');
	assert.equal(dailyCollectionSinceDay(emptyCreditLedger(), '2026-12-21'), '2026-12-08');
	assert.equal(dailyCollectionSinceDay(ledgerWithReadings('2027-01-05'), '2026-12-21'), '2026-12-21', 'a reading from a skewed clock never moves the window past today');
	assert.equal(dailyCollectionSinceDay(ledgerWithReadings('not-a-day'), '2026-12-21'), '2026-12-08', 'a malformed stored day is ignored');
});

test('loadCreditLedgerFile and saveCreditLedgerFile: missing is empty, unreadable throws, saves round-trip', async () => {
	const dir = tempDir();
	try {
		const file = path.join(dir, 'sub', 'credit-ledger.json');
		assert.deepEqual(await loadCreditLedgerFile(file), emptyCreditLedger());
		await saveCreditLedgerFile(file, ledgerWithReadings('2026-12-21'));
		assert.equal((await loadCreditLedgerFile(file)).snapshots.length, 1);
		assert.deepEqual(fs.readdirSync(path.dirname(file)), ['credit-ledger.json'], 'no temporary file is left behind');
		fs.writeFileSync(file, '{"version":99}');
		await assert.rejects(loadCreditLedgerFile(file), /not a credit ledger/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('withCreditLedgerLock: one holder at a time, released after, a stale lock is taken over', async () => {
	const dir = tempDir();
	try {
		const file = path.join(dir, 'credit-ledger.json');
		const outer = await withCreditLedgerLock(file, async () => {
			const inner = await withCreditLedgerLock(file, async () => 'never');
			assert.deepEqual(inner, { locked: false });
			return 'ran';
		});
		assert.deepEqual(outer, { locked: true, value: 'ran' });
		assert.equal(fs.existsSync(`${file}.lock`), false, 'released');

		fs.writeFileSync(`${file}.lock`, '123');
		const later = Date.now() + CREDIT_LEDGER_LOCK_STALE_MS + 1000;
		assert.deepEqual(await withCreditLedgerLock(file, async () => 'took over', () => later), { locked: true, value: 'took over' });

		await assert.rejects(withCreditLedgerLock(file, async () => { throw new Error('boom'); }), /boom/);
		assert.equal(fs.existsSync(`${file}.lock`), false, 'released after a failed run too');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('withCreditLedgerLock keeps the lock fresh while a long run holds it, so it never looks stale', async () => {
	const dir = tempDir();
	try {
		const file = path.join(dir, 'credit-ledger.json');
		let clock = Date.now();
		const result = await withCreditLedgerLock(file, async () => {
			const before = fs.statSync(`${file}.lock`).mtimeMs;
			clock += CREDIT_LEDGER_LOCK_STALE_MS * 2; // the run outlasts the stale timeout
			await new Promise(resolve => setTimeout(resolve, 60));
			assert.ok(fs.statSync(`${file}.lock`).mtimeMs > before + CREDIT_LEDGER_LOCK_STALE_MS, 'refreshed');
			assert.deepEqual(await withCreditLedgerLock(file, async () => 'second', () => clock), { locked: false }, 'a second writer still waits');
			return 'first';
		}, () => clock, 10);
		assert.deepEqual(result, { locked: true, value: 'first' });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('collectCreditLedger without an activity token takes the reading and local credits, and keeps stored activity', async () => {
	const ledger = ledgerWithReadings('2026-12-20');
	ledger.days['2026-12-20'] = { localCredits: 5, repos: { 'o/a': { prs: 1, runs: { codeReview: 2 } } } };
	const warnings = await collectCreditLedger(ledger, {
		quota: { token: 't', fetchFn: quotaOnlyFetch(600) },
		localCredits: async since => ({ [since]: 12.34, '2026-12-21': 7 }),
	}, new Date(2026, 11, 21, 9), '2026-12-20');
	assert.equal(ledger.snapshots.length, 2);
	assert.equal(ledger.snapshots[1].usedCredits, 400);
	assert.equal(ledger.days['2026-12-20'].localCredits, 12.3);
	assert.equal(ledger.days['2026-12-21'].localCredits, 7);
	assert.deepEqual(ledger.days['2026-12-20'].repos['o/a'], { prs: 1, runs: { codeReview: 2 } }, 'activity that was not read stays');
	assert.deepEqual(warnings, ['GitHub activity: no token that can read repositories (kept what was stored)']);
});
