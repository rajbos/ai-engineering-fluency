/**
 * The "Daily gap ledger" card on the GitHub › Billing tab: what the CLI's `credit-ledger` command
 * recorded (src/creditLedger.ts). Per day, the quota API's increase set against this machine's
 * session logs, and how much of the gap GitHub reported a cost for (Copilot code review and other
 * agent sessions on pull requests, AI security scans). Per repository, the PRs, AI runs and
 * reported credits over the same days.
 *
 * Pure (no DOM), so it is unit-tested in Node. The payload crosses postMessage, so it is
 * sanitized here before anything renders it.
 */
import type { CreditLedgerMonthView, CreditLedgerView, CreditLedgerViewRepo, CreditLedgerViewRow } from '../../../../src/creditLedger';
import { escapeHtml, formatAbsoluteDate, formatFixed, formatNumber } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';

export type { CreditLedgerView };

/** Which month the card shows: the current one (index 0 of `months`) or the previous one. */
export type CreditLedgerMonthChoice = 'current' | 'previous';
export const CREDIT_LEDGER_MONTH_CHOICES: readonly CreditLedgerMonthChoice[] = ['current', 'previous'];

export function isCreditLedgerMonthChoice(value: unknown): value is CreditLedgerMonthChoice {
	return value === 'current' || value === 'previous';
}

/** Shown when there is no ledger yet: the command that starts one. */
export const CREDIT_LEDGER_COMMAND = 'npx @rajbos/ai-engineering-fluency credit-ledger';

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** Rows and repositories kept at most, so a malformed payload cannot grow the page without bound. */
const MAX_ITEMS = 100;

function finite(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function optionalFinite(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeRow(raw: Record<string, unknown>): CreditLedgerViewRow | null {
	if (typeof raw.day !== 'string' || !DAY_KEY.test(raw.day)) { return null; }
	const row: CreditLedgerViewRow = {
		day: raw.day,
		localCredits: finite(raw.localCredits),
		agentCredits: finite(raw.agentCredits),
		aiScanCredits: finite(raw.aiScanCredits),
		prs: finite(raw.prs),
		codeReviewRuns: finite(raw.codeReviewRuns),
	};
	const apiDelta = optionalFinite(raw.apiDeltaCredits);
	const span = optionalFinite(raw.spanDays);
	const gap = optionalFinite(raw.gapCredits);
	const unexplained = optionalFinite(raw.unexplainedCredits);
	if (apiDelta !== undefined) { row.apiDeltaCredits = apiDelta; }
	if (span !== undefined) { row.spanDays = span; }
	if (gap !== undefined) { row.gapCredits = gap; }
	if (unexplained !== undefined) { row.unexplainedCredits = unexplained; }
	return row;
}

function sanitizeRepo(raw: Record<string, unknown>): CreditLedgerViewRepo | null {
	if (typeof raw.repo !== 'string' || !REPO_NAME.test(raw.repo)) { return null; }
	return {
		repo: raw.repo,
		prs: finite(raw.prs),
		codeReviewRuns: finite(raw.codeReviewRuns),
		otherAiRuns: finite(raw.otherAiRuns),
		agentCredits: finite(raw.agentCredits),
		aiScanCredits: finite(raw.aiScanCredits),
	};
}

function sanitizeMonth(raw: unknown): CreditLedgerMonthView | null {
	if (!isRecord(raw) || typeof raw.month !== 'string' || !MONTH_KEY.test(raw.month) || !Array.isArray(raw.rows) || !Array.isArray(raw.repos) || !isRecord(raw.totals)) { return null; }
	const t = raw.totals;
	return {
		month: raw.month,
		sinceDay: typeof raw.sinceDay === 'string' && DAY_KEY.test(raw.sinceDay) ? raw.sinceDay : '',
		untilDay: typeof raw.untilDay === 'string' && DAY_KEY.test(raw.untilDay) ? raw.untilDay : '',
		rows: raw.rows.filter(isRecord).slice(0, MAX_ITEMS).map(sanitizeRow).filter((r): r is CreditLedgerViewRow => r !== null),
		repos: raw.repos.filter(isRecord).slice(0, MAX_ITEMS).map(sanitizeRepo).filter((r): r is CreditLedgerViewRepo => r !== null),
		totals: {
			apiDeltaCredits: finite(t.apiDeltaCredits),
			localCredits: finite(t.localCredits),
			gapCredits: finite(t.gapCredits),
			agentCredits: finite(t.agentCredits),
			aiScanCredits: finite(t.aiScanCredits),
			unexplainedCredits: finite(t.unexplainedCredits),
		},
	};
}

/** Sanitizes the raw (untrusted) ledger payload. Null when it is absent or not a ledger view. */
export function sanitizeCreditLedgerView(raw: unknown): CreditLedgerView | null {
	if (!isRecord(raw) || !Array.isArray(raw.months)) { return null; }
	const view: CreditLedgerView = {
		readings: finite(raw.readings),
		months: raw.months.slice(0, CREDIT_LEDGER_MONTH_CHOICES.length).map(sanitizeMonth).filter((m): m is CreditLedgerMonthView => m !== null),
	};
	if (typeof raw.lastReadingAt === 'string' && !isNaN(Date.parse(raw.lastReadingAt))) { view.lastReadingAt = raw.lastReadingAt; }
	return view;
}

function credits(value: number | undefined): string {
	if (value === undefined) { return '–'; }
	return formatNumber(Math.round(value));
}

const CELL = 'padding:3px 8px; text-align:right; white-space:nowrap;';
const HEAD = `${CELL} font-weight:600; color:var(--text-secondary); border-bottom:1px solid var(--border-subtle);`;

function headerRow(keys: string[], firstLeft = true): string {
	return `<tr>${keys.map((key, i) => `<th style="${HEAD}${i === 0 && firstLeft ? ' text-align:left;' : ''}">${escapeHtml(localize(key))}</th>`).join('')}</tr>`;
}

function dayRowHtml(row: CreditLedgerViewRow): string {
	const span = row.spanDays !== undefined && row.spanDays > 1 ? ` <span style="color:var(--text-muted);">(${escapeHtml(localizeFormat('usage.billing.ledger.spanDays', row.spanDays))})</span>` : '';
	const unexplained = row.unexplainedCredits !== undefined && row.unexplainedCredits > 0 ? 'color:var(--warning-color, #d29922); font-weight:600;' : '';
	return `<tr>
		<td style="${CELL} text-align:left;">${escapeHtml(row.day)}${span}</td>
		<td style="${CELL}">${credits(row.apiDeltaCredits)}</td>
		<td style="${CELL}">${credits(row.localCredits)}</td>
		<td style="${CELL}">${credits(row.gapCredits)}</td>
		<td style="${CELL}">${credits(row.agentCredits + row.aiScanCredits)}</td>
		<td style="${CELL} ${unexplained}">${credits(row.unexplainedCredits)}</td>
		<td style="${CELL}">${formatNumber(row.prs)}</td>
		<td style="${CELL}">${formatNumber(row.codeReviewRuns)}</td>
	</tr>`;
}

function repoRowHtml(repo: CreditLedgerViewRepo): string {
	return `<tr>
		<td style="${CELL} text-align:left;">${escapeHtml(repo.repo)}</td>
		<td style="${CELL}">${formatNumber(repo.prs)}</td>
		<td style="${CELL}">${formatNumber(repo.codeReviewRuns)}</td>
		<td style="${CELL}">${formatNumber(repo.otherAiRuns)}</td>
		<td style="${CELL}">${credits(repo.agentCredits + repo.aiScanCredits)}</td>
	</tr>`;
}

/** "December 2026" for `2026-12`, in the webview's locale. */
export function monthLabel(month: string): string {
	const [year, mon] = month.split('-').map(Number);
	return new Date(Date.UTC(year, mon - 1, 1)).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function summaryHtml(month: CreditLedgerMonthView): string {
	const reported = month.totals.agentCredits + month.totals.aiScanCredits;
	const share = month.totals.gapCredits > 0 ? Math.min(100, (reported / month.totals.gapCredits) * 100) : 0;
	const label = monthLabel(month.month);
	const text = month.totals.gapCredits > 0
		? localizeFormat('usage.billing.ledger.summary', label, credits(month.totals.gapCredits), credits(reported), formatFixed(share, 0), credits(month.totals.unexplainedCredits))
		: localizeFormat('usage.billing.ledger.summaryNoGap', label, credits(reported));
	return `<div style="font-size:12px; color:var(--text-primary); margin-bottom:8px;">${escapeHtml(text)}</div>`;
}

function readingsHtml(view: CreditLedgerView): string {
	const last = view.lastReadingAt ? localizeFormat('usage.billing.ledger.readings', view.readings, formatAbsoluteDate(view.lastReadingAt)) : '';
	const one = view.readings < 2 ? localize('usage.billing.ledger.oneReading') : '';
	return [last, one].filter(Boolean).map(text => `<div style="font-size:11px; color:var(--text-muted); margin-top:6px;">${escapeHtml(text)}</div>`).join('');
}

function emptyHtml(): string {
	return `
		<div id="credit-ledger-empty" style="font-size:12px; color:var(--text-secondary); line-height:1.5;">
			${escapeHtml(localize('usage.billing.ledger.empty'))}
			<pre style="margin:6px 0 0; padding:6px 8px; background:var(--bg-secondary, transparent); border:1px solid var(--border-subtle); border-radius:4px; user-select:text;"><code>${escapeHtml(CREDIT_LEDGER_COMMAND)}</code></pre>
		</div>`;
}

function monthTablesHtml(month: CreditLedgerMonthView): string {
	if (month.rows.length === 0) {
		return `<div style="font-size:12px; color:var(--text-secondary);">${escapeHtml(localizeFormat('usage.billing.ledger.noMonthData', monthLabel(month.month)))}</div>`;
	}
	return `
		${summaryHtml(month)}
		<div style="overflow-x:auto;">
			<table class="credit-ledger-days" style="border-collapse:collapse; font-size:12px; width:100%;">
				<thead>${headerRow(['usage.billing.ledger.col.day', 'usage.billing.ledger.col.apiDelta', 'usage.billing.ledger.col.local', 'usage.billing.ledger.col.gap', 'usage.billing.ledger.col.reported', 'usage.billing.ledger.col.unexplained', 'usage.billing.ledger.col.prs', 'usage.billing.ledger.col.reviews'])}</thead>
				<tbody>${month.rows.map(dayRowHtml).join('')}</tbody>
			</table>
		</div>
		${month.repos.length > 0 ? `
		<div style="font-size:12px; font-weight:600; color:var(--text-secondary); margin:12px 0 4px;">${escapeHtml(localize('usage.billing.ledger.reposTitle'))}</div>
		<div style="overflow-x:auto;">
			<table class="credit-ledger-repos" style="border-collapse:collapse; font-size:12px; width:100%;">
				<thead>${headerRow(['usage.billing.ledger.col.repo', 'usage.billing.ledger.col.prs', 'usage.billing.ledger.col.reviews', 'usage.billing.ledger.col.otherRuns', 'usage.billing.ledger.col.reported'])}</thead>
				<tbody>${month.repos.map(repoRowHtml).join('')}</tbody>
			</table>
		</div>` : ''}`;
}

/** The current/previous month switch; wired in main.ts by its `data-ledger-month` buttons. */
function monthToggleHtml(view: CreditLedgerView, selected: CreditLedgerMonthChoice): string {
	const button = (choice: CreditLedgerMonthChoice, index: number): string => {
		const month = view.months[index];
		if (!month) { return ''; }
		const active = choice === selected;
		const key = choice === 'current' ? 'usage.billing.ledger.month.current' : 'usage.billing.ledger.month.previous';
		return `<button type="button" class="tool-period-toggle-btn${active ? ' active' : ''}" data-ledger-month="${choice}" aria-pressed="${active}" title="${escapeHtml(monthLabel(month.month))}">${escapeHtml(localize(key))}</button>`;
	};
	return `<div class="tool-period-toggle" role="group" aria-label="${escapeHtml(localize('usage.billing.ledger.month.aria'))}" style="margin-bottom:8px;">${CREDIT_LEDGER_MONTH_CHOICES.map(button).join('')}</div>`;
}

function monthPanelsHtml(view: CreditLedgerView, selected: CreditLedgerMonthChoice): string {
	return CREDIT_LEDGER_MONTH_CHOICES.map((choice, index) => {
		const month = view.months[index];
		if (!month) { return ''; }
		return `<div data-ledger-month-panel="${choice}"${choice === selected ? '' : ' hidden'}>${monthTablesHtml(month)}</div>`;
	}).join('');
}

/**
 * The ledger card. Null or an empty ledger shows how to start one; undefined (a host that does
 * not read the ledger) shows nothing. Both months are rendered; the switch only hides one.
 */
export function creditLedgerSectionHtml(view: CreditLedgerView | null | undefined, selected: CreditLedgerMonthChoice = 'current'): string {
	if (view === undefined) { return ''; }
	const hasData = !!view && (view.months.some(m => m.rows.length > 0) || view.readings > 0);
	const body = !view || !hasData ? emptyHtml() : `
		${monthToggleHtml(view, selected)}
		${monthPanelsHtml(view, selected)}
		${readingsHtml(view)}`;
	return `
		<div id="credit-ledger" style="background:var(--bg-tertiary); border:1px solid var(--border-subtle); border-radius:6px; padding:12px 14px; margin-bottom:12px;">
			<div style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px;">📒 ${escapeHtml(localize('usage.billing.ledger.title'))}</div>
			<div style="font-size:11px; color:var(--text-muted); margin-bottom:8px; line-height:1.5;">${escapeHtml(localize('usage.billing.ledger.subtitle'))}</div>
			${body}
		</div>`;
}

/** Shows `choice`'s month in a rendered card. */
export function showCreditLedgerMonth(root: ParentNode, choice: CreditLedgerMonthChoice): void {
	for (const button of Array.from(root.querySelectorAll<HTMLElement>('[data-ledger-month]'))) {
		const active = button.dataset.ledgerMonth === choice;
		button.classList.toggle('active', active);
		button.setAttribute('aria-pressed', String(active));
	}
	for (const panel of Array.from(root.querySelectorAll<HTMLElement>('[data-ledger-month-panel]'))) {
		panel.toggleAttribute('hidden', panel.dataset.ledgerMonthPanel !== choice);
	}
}
