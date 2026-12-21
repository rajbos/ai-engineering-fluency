import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CreditLedgerViewCache, readCreditLedgerView } from '../../src/creditLedgerFile';
import { getDataDirPath } from '../../../src/dataDir';
import { CREDIT_LEDGER_FILE, emptyCreditLedger } from '../../../src/creditLedger';

test('readCreditLedgerView reads the CLI ledger, and is null when it is missing or not a ledger', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-home-'));
	try {
		const now = new Date(2026, 11, 21, 12);
		assert.equal(await readCreditLedgerView(home, now), null);

		const dir = getDataDirPath(home);
		fs.mkdirSync(dir, { recursive: true });
		const ledger = emptyCreditLedger();
		ledger.snapshots.push({ takenAt: '2026-12-21T08:00:00.000Z', day: '2026-12-21', usedCredits: 500, entitlementCredits: 1000 });
		ledger.days['2026-12-20'] = { localCredits: 12, repos: { 'o/a': { prs: 1, runs: { codeReview: 2 }, credits: { codeReview: 300 } } } };
		ledger.days['2026-11-01'] = { localCredits: 99, repos: {} };
		fs.writeFileSync(path.join(dir, CREDIT_LEDGER_FILE), JSON.stringify(ledger));

		const view = await readCreditLedgerView(home, now);
		assert.ok(view);
		assert.equal(view.readings, 1);
		assert.deepEqual(view.rows.map(r => r.day), ['2026-12-21', '2026-12-20'], 'only the last 14 days');
		assert.deepEqual(view.repos, [{ repo: 'o/a', prs: 1, codeReviewRuns: 2, otherAiRuns: 0, agentCredits: 300, aiScanCredits: 0 }]);

		fs.writeFileSync(path.join(dir, CREDIT_LEDGER_FILE), '{"version":99}');
		assert.equal(await readCreditLedgerView(home, now), null);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test('CreditLedgerViewCache reads in the background, re-reads when stale, and reports only changes', async () => {
	let clock = 0;
	let reads = 0;
	let changes = 0;
	let next: Awaited<ReturnType<typeof readCreditLedgerView>> = null;
	const cache = new CreditLedgerViewCache(() => { changes++; }, async () => { reads++; return next; }, 1000, () => clock);
	const settle = () => new Promise(resolve => setImmediate(resolve));

	assert.equal(cache.current(), undefined, 'nothing to offer before the first read ends');
	await settle();
	assert.equal(cache.current(), null);
	assert.equal(changes, 1, 'undefined -> null is a change: the Billing tab can now offer the command');
	cache.current();
	await settle();
	assert.equal(reads, 1, 'not re-read while fresh');

	next = { readings: 1, sinceDay: '2026-12-08', rows: [], repos: [], totals: { apiDeltaCredits: 0, localCredits: 0, gapCredits: 0, agentCredits: 0, aiScanCredits: 0, unexplainedCredits: 0 } };
	clock = 1000;
	cache.current();
	await settle();
	assert.equal(reads, 2);
	assert.equal(changes, 2);
	assert.equal(cache.current()?.readings, 1);
	clock = 2000;
	cache.current();
	await settle();
	assert.equal(reads, 3);
	assert.equal(changes, 2, 'the same ledger again is no change');
});
