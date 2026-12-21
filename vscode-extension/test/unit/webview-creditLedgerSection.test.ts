import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { CREDIT_LEDGER_COMMAND, creditLedgerSectionHtml, sanitizeCreditLedgerView, type CreditLedgerView } from '../../src/webview/usage/creditLedgerSection';
import { applyBillingFields, type BillingStatsFields } from '../../src/webview/usage/billingStatsSanitizer';
import { setFormatLocale } from '../../src/webview/shared/formatUtils';

setFormatLocale('en-US');

function view(): CreditLedgerView {
	return {
		lastReadingAt: '2026-12-21T09:00:00.000Z',
		readings: 3,
		sinceDay: '2026-12-08',
		rows: [
			{ day: '2026-12-21', apiDeltaCredits: 1200, spanDays: 2, localCredits: 200, gapCredits: 1000, agentCredits: 700, aiScanCredits: 50, unexplainedCredits: 250, prs: 4, codeReviewRuns: 3 },
			{ day: '2026-12-19', localCredits: 80, agentCredits: 0, aiScanCredits: 0, prs: 1, codeReviewRuns: 0 },
		],
		repos: [{ repo: 'octo/app', prs: 5, codeReviewRuns: 3, otherAiRuns: 2, agentCredits: 700, aiScanCredits: 50 }],
		totals: { apiDeltaCredits: 1200, localCredits: 280, gapCredits: 1000, agentCredits: 700, aiScanCredits: 50, unexplainedCredits: 250 },
	};
}

test('creditLedgerSectionHtml shows the summary, the days newest first and the repositories', () => {
	const html = creditLedgerSectionHtml(view());
	assert.match(html, /Daily gap ledger/);
	assert.match(html, /Last 2 days: a gap of 1,000 credits, of which GitHub reported 750 \(75%\)/);
	assert.match(html, /250 credits unexplained/);
	assert.ok(html.indexOf('2026-12-21') < html.indexOf('2026-12-19'));
	assert.match(html, /2026-12-21 <span[^>]*>\(2 days\)<\/span>/);
	assert.match(html, /id="credit-ledger-repos"[\s\S]*octo\/app[\s\S]*>750</);
	assert.match(html, /3 quota readings, the last on Dec 21, 2026/);
	assert.doesNotMatch(html, /One quota reading so far/);
	// A day without a reading has no increase, gap or unexplained figure.
	const noReadingRow = html.slice(html.indexOf('2026-12-19'));
	assert.equal((noReadingRow.slice(0, noReadingRow.indexOf('</tr>')).match(/–/g) ?? []).length, 3);
});

test('creditLedgerSectionHtml: no ledger shows the command, a host without the field shows nothing', () => {
	for (const empty of [null, { ...view(), rows: [], repos: [], readings: 0 }]) {
		const html = creditLedgerSectionHtml(empty);
		assert.match(html, /id="credit-ledger-empty"/);
		assert.ok(html.includes(CREDIT_LEDGER_COMMAND));
	}
	assert.equal(creditLedgerSectionHtml(undefined), '');
	const one = creditLedgerSectionHtml({ ...view(), readings: 1, totals: { ...view().totals, gapCredits: 0 } });
	assert.match(one, /One quota reading so far/);
	assert.match(one, /GitHub reported 750 credits for code review/);
});

test('sanitizeCreditLedgerView drops malformed entries and anything that is not a repository name', () => {
	const raw = {
		...view(),
		lastReadingAt: 'not a date',
		rows: [...view().rows, { day: '<script>' }, 'x', { day: '2026-12-01', apiDeltaCredits: 'NaN', localCredits: Infinity }],
		repos: [...view().repos, { repo: '<img src=x>/y' }, { repo: 'no-slash' }],
	};
	const clean = sanitizeCreditLedgerView(raw);
	assert.ok(clean);
	assert.equal(clean.lastReadingAt, undefined);
	assert.deepEqual(clean.rows.map(r => r.day), ['2026-12-21', '2026-12-19', '2026-12-01']);
	assert.equal(clean.rows[2].apiDeltaCredits, undefined);
	assert.equal(clean.rows[2].localCredits, 0);
	assert.deepEqual(clean.repos.map(r => r.repo), ['octo/app']);
	assert.equal(sanitizeCreditLedgerView(null), null);
	assert.equal(sanitizeCreditLedgerView({ rows: [] }), null);
	assert.doesNotMatch(creditLedgerSectionHtml(clean), /<script|<img/i);
});

test('applyBillingFields carries the ledger across refreshes, and clears it when the host sends null', () => {
	const target: BillingStatsFields = {};
	applyBillingFields(target, { creditLedger: view() });
	assert.equal(target.creditLedger?.rows.length, 2);
	applyBillingFields(target, { creditLedger: null });
	assert.equal(target.creditLedger, null);
	const otherHost: BillingStatsFields = {};
	applyBillingFields(otherHost, { copilotApiBalance: null });
	assert.equal(Object.hasOwn(otherHost, 'creditLedger'), false, 'a host that does not read the ledger leaves the field unset');
});
