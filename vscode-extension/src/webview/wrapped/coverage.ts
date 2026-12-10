// "How this was counted": an overlay that makes the review's totals checkable. It lists the month
// totals (to compare with the Chart's Month view, which counts the same way), what happened to each
// editor's session files, and the usage kept for sessions whose files are gone.
import type { WrappedData, WrappedEditorCoverage, WrappedPeriodData } from '../../../../src/wrappedData';
import { escapeHtml, formatCompact, formatNumber } from '../shared/formatUtils';
import { getCurrentLanguage, localize, localizeFormat } from '../shared/localization';
import { formatMonth } from './slides';

function formatDay(dayKey: string): string {
	return new Intl.DateTimeFormat(getCurrentLanguage(), { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${dayKey}T00:00:00.000Z`));
}

function table(headers: string[], rows: string[][], numericFrom: number): string {
	const head = headers.map((header, index) => `<th scope="col"${index >= numericFrom ? ' class="num"' : ''}>${escapeHtml(header)}</th>`).join('');
	const body = rows.map(cells => `<tr>${cells.map((cell, index) => (index === 0
		? `<th scope="row">${escapeHtml(cell)}</th>`
		: `<td${index >= numericFrom ? ' class="num"' : ''}>${escapeHtml(cell)}</td>`)).join('')}</tr>`).join('');
	return `<div class="coverage-table"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function monthsTable(period: WrappedPeriodData): string {
	const rows = period.months.map(month => [formatMonth(month.month) + ` ${month.month.slice(0, 4)}`, formatNumber(month.tokens), formatNumber(month.sessions), formatNumber(month.activeDays)]);
	const total = ['', formatNumber(period.totals.tokens), formatNumber(period.totals.sessions), formatNumber(period.totals.activeDays)];
	total[0] = localize('wrapped.coverage.total');
	return table([localize('wrapped.coverage.col.month'), localize('wrapped.coverage.col.tokens'), localize('wrapped.coverage.col.sessions'), localize('wrapped.coverage.col.activeDays')], [...rows, total], 1);
}

function count(value: number): string {
	return value > 0 ? formatNumber(value) : '–';
}

function editorRow(editor: WrappedEditorCoverage): string[] {
	return [editor.editor, formatNumber(editor.files), count(editor.analysed), count(editor.beforeWindow), count(editor.tooLarge), count(editor.unreadable), editor.oldestLogDay ? formatDay(editor.oldestLogDay) : '–'];
}

/** First day any period reaches back to: files last written before it were not opened. */
function earliestStart(data: WrappedData): string {
	return Object.values(data.periods).map(period => period.startDay).sort()[0];
}

function filesSection(data: WrappedData): string {
	const coverage = data.coverage;
	if (!coverage) { return ''; }
	const headers = [
		localize('wrapped.coverage.col.editor'), localize('wrapped.coverage.col.files'), localize('wrapped.coverage.col.analysed'),
		localizeFormat('wrapped.coverage.col.before', formatDay(earliestStart(data))), localize('wrapped.coverage.col.tooLarge'),
		localize('wrapped.coverage.col.unreadable'), localize('wrapped.coverage.col.since'),
	];
	const retained = coverage.retainedSessions > 0 || coverage.retainedTokens > 0
		? localizeFormat('wrapped.coverage.retained', formatNumber(coverage.retainedSessions), formatCompact(coverage.retainedTokens))
		: localize('wrapped.coverage.retained.none');
	return `<h3 class="coverage-heading">${escapeHtml(localize('wrapped.coverage.files'))}</h3>`
		+ `<p class="coverage-text">${escapeHtml(localizeFormat('wrapped.coverage.intro', formatNumber(coverage.files)))}</p>`
		+ table(headers, coverage.editors.map(editorRow), 1)
		+ `<p class="coverage-text">${escapeHtml(localize('wrapped.coverage.filesNote'))}</p>`
		+ `<p class="coverage-text">${escapeHtml(retained)}</p>`;
}

/** The overlay's markup for the period on screen. */
export function coverageHtml(data: WrappedData, period: WrappedPeriodData): string {
	return `<div class="coverage-backdrop" data-close-coverage></div>`
		+ `<section class="coverage" role="dialog" aria-modal="true" aria-labelledby="wrapped-coverage-title">`
		+ `<header class="coverage-header"><h2 id="wrapped-coverage-title" class="coverage-title">${escapeHtml(localize('wrapped.coverage.title'))}</h2>`
		+ `<button type="button" class="icon-button" id="wrapped-coverage-close" data-close-coverage aria-label="${escapeHtml(localize('wrapped.coverage.close'))}" title="${escapeHtml(localize('wrapped.coverage.close'))}"><span class="codicon codicon-close" aria-hidden="true"></span></button></header>`
		+ `<div class="coverage-body">`
		+ `<h3 class="coverage-heading">${escapeHtml(localize('wrapped.coverage.months'))}</h3>`
		+ `<p class="coverage-text">${escapeHtml(localize('wrapped.coverage.monthsNote'))}</p>`
		+ monthsTable(period)
		+ `<p class="coverage-actions"><button type="button" class="pill-button" id="wrapped-open-chart"><span class="codicon codicon-graph-line" aria-hidden="true"></span>${escapeHtml(localize('wrapped.coverage.openChart'))}</button></p>`
		+ filesSection(data)
		+ `<p class="coverage-text coverage-muted">${escapeHtml(localize('wrapped.coverage.projection'))}</p>`
		+ `</div></section>`;
}
