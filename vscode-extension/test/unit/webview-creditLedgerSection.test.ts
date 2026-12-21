import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { CREDIT_LEDGER_COMMAND, creditLedgerSectionHtml, monthLabel, sanitizeCreditLedgerView, type CreditLedgerView } from '../../src/webview/usage/creditLedgerSection';
import { applyBillingFields, type BillingStatsFields } from '../../src/webview/usage/billingStatsSanitizer';
import { setFormatLocale } from '../../src/webview/shared/formatUtils';

setFormatLocale('en-US');

const ZERO = { apiDeltaCredits: 0, localCredits: 0, gapCredits: 0, agentCredits: 0, aiScanCredits: 0, unexplainedCredits: 0 };

function view(): CreditLedgerView {
	return {
		lastReadingAt: '2026-12-21T09:00:00.000Z',
		readings: 3,
		months: [current(), { month: '2026-11', sinceDay: '2026-11-01', untilDay: '2026-11-30', rows: [{ day: '2026-11-28', localCredits: 5, agentCredits: 40, aiScanCredits: 0, prs: 2, codeReviewRuns: 1 }], repos: [{ repo: 'octo/old', prs: 2, codeReviewRuns: 1, otherAiRuns: 0, agentCredits: 40, aiScanCredits: 0 }], totals: { ...ZERO, localCredits: 5, agentCredits: 40 } }],
	};
}

function current(): CreditLedgerView['months'][number] {
	return {
		month: '2026-12',
		sinceDay: '2026-12-01',
		untilDay: '2026-12-21',
		rows: [
			{ day: '2026-12-21', apiDeltaCredits: 1200, spanDays: 2, localCredits: 200, gapCredits: 1000, agentCredits: 700, aiScanCredits: 50, unexplainedCredits: 250, prs: 4, codeReviewRuns: 3 },
			{ day: '2026-12-19', localCredits: 80, agentCredits: 0, aiScanCredits: 0, prs: 1, codeReviewRuns: 0 },
		],
		repos: [{ repo: 'octo/app', prs: 5, codeReviewRuns: 3, otherAiRuns: 2, agentCredits: 700, aiScanCredits: 50 }],
		totals: { apiDeltaCredits: 1200, localCredits: 280, gapCredits: 1000, agentCredits: 700, aiScanCredits: 50, unexplainedCredits: 250 },
	};
}

/** The HTML of one month's panel. */
function panel(html: string, choice: string): string {
	const start = html.indexOf(`data-ledger-month-panel="${choice}"`);
	const next = html.indexOf('data-ledger-month-panel=', start + 1);
	return html.slice(start, next === -1 ? undefined : next);
}

test('creditLedgerSectionHtml shows the summary, the days newest first and the repositories', () => {
	const html = panel(creditLedgerSectionHtml(view()), 'current');
	assert.match(creditLedgerSectionHtml(view()), /Daily gap ledger/);
	assert.match(html, /December 2026: a gap of 1,000 credits, of which GitHub reported 750 \(75%\)/);
	assert.match(html, /250 credits unexplained/);
	assert.ok(html.indexOf('2026-12-21') < html.indexOf('2026-12-19'));
	assert.match(html, /2026-12-21 <span[^>]*>\(2 days\)<\/span>/);
	assert.match(html, /class="credit-ledger-repos"[\s\S]*octo\/app[\s\S]*>750</);
	assert.match(creditLedgerSectionHtml(view()), /3 quota readings, the last on Dec 21, 2026/);
	assert.doesNotMatch(creditLedgerSectionHtml(view()), /One quota reading so far/);
	// A day without a reading has no increase, gap or unexplained figure.
	const noReadingRow = html.slice(html.indexOf('2026-12-19'));
	assert.equal((noReadingRow.slice(0, noReadingRow.indexOf('</tr>')).match(/–/g) ?? []).length, 3);
});

test('creditLedgerSectionHtml: no ledger shows the command, a host without the field shows nothing', () => {
	for (const empty of [null, { readings: 0, months: [{ ...current(), rows: [], repos: [] }] }]) {
		const html = creditLedgerSectionHtml(empty);
		assert.match(html, /id="credit-ledger-empty"/);
		assert.ok(html.includes(CREDIT_LEDGER_COMMAND));
	}
	assert.equal(creditLedgerSectionHtml(undefined), '');
	const one = creditLedgerSectionHtml({ ...view(), readings: 1, months: [{ ...current(), totals: { ...current().totals, gapCredits: 0 } }] });
	assert.match(one, /One quota reading so far/);
	assert.match(one, /GitHub reported 750 credits for code review/);
});

test('creditLedgerSectionHtml renders both months with a switch, showing the chosen one', () => {
	assert.equal(monthLabel('2026-11'), 'November 2026');
	const html = creditLedgerSectionHtml(view());
	assert.match(html, /data-ledger-month="current" aria-pressed="true" title="December 2026">This month</);
	assert.match(html, /data-ledger-month="previous" aria-pressed="false" title="November 2026">Previous month</);
	assert.match(html, /data-ledger-month-panel="current">/);
	assert.match(html, /data-ledger-month-panel="previous" hidden>/);
	assert.match(panel(html, 'previous'), /November 2026: GitHub reported 40 credits[\s\S]*octo\/old/);
	assert.doesNotMatch(panel(html, 'previous'), /octo\/app/);
	const previous = creditLedgerSectionHtml(view(), 'previous');
	assert.match(previous, /data-ledger-month-panel="current" hidden>/);
	assert.match(previous, /data-ledger-month="previous" aria-pressed="true"/);
	// A month the CLI never collected says how to fill it.
	const unfilled = creditLedgerSectionHtml({ ...view(), months: [current(), { month: '2026-11', sinceDay: '2026-11-01', untilDay: '2026-11-30', rows: [], repos: [], totals: ZERO }] });
	assert.match(panel(unfilled, 'previous'), /No ledger days for November 2026[\s\S]*--days 60/);
});

test('sanitizeCreditLedgerView drops malformed entries and anything that is not a repository name', () => {
	const month = {
		...current(),
		rows: [...current().rows, { day: '<script>' }, 'x', { day: '2026-12-01', apiDeltaCredits: 'NaN', localCredits: Infinity }],
		repos: [...current().repos, { repo: '<img src=x>/y' }, { repo: 'no-slash' }],
	};
	const raw = { ...view(), lastReadingAt: 'not a date', months: [month, { ...current(), month: '<b>' }, 'x', current()] };
	const clean = sanitizeCreditLedgerView(raw);
	assert.ok(clean);
	assert.equal(clean.lastReadingAt, undefined);
	assert.equal(clean.months.length, 1, 'a bad month key is dropped, and only two months are read');
	const [m] = clean.months;
	assert.deepEqual(m.rows.map(r => r.day), ['2026-12-21', '2026-12-19', '2026-12-01']);
	assert.equal(m.rows[2].apiDeltaCredits, undefined);
	assert.equal(m.rows[2].localCredits, 0);
	assert.deepEqual(m.repos.map(r => r.repo), ['octo/app']);
	assert.equal(sanitizeCreditLedgerView(null), null);
	assert.equal(sanitizeCreditLedgerView({ rows: [] }), null);
	assert.doesNotMatch(creditLedgerSectionHtml(clean), /<script|<img/i);
});

test('applyBillingFields carries the ledger across refreshes, and clears it when the host sends null', () => {
	const target: BillingStatsFields = {};
	applyBillingFields(target, { creditLedger: view() });
	assert.equal(target.creditLedger?.months.length, 2);
	applyBillingFields(target, { creditLedger: null });
	assert.equal(target.creditLedger, null);
	const otherHost: BillingStatsFields = {};
	applyBillingFields(otherHost, { copilotApiBalance: null });
	assert.equal(Object.hasOwn(otherHost, 'creditLedger'), false, 'a host that does not read the ledger leaves the field unset');
});
