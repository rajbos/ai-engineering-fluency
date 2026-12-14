/**
 * "Cost by Task Category" card on the Usage Analysis Activity tab: what each kind of work
 * (Coding, Debugging, Delegation, ...) cost in the selected period, next to its share of
 * the tokens. The rows come from `buildTaskCategoryCostRows()` in shared `src/`, so every
 * host that renders this bundle reads the same numbers.
 */
import { setHtml } from '../shared/domUtils';
import { createPeriodSelector, type Period } from '../shared/periodSelector';
import { escapeHtml, formatCompact, formatCost, formatFixed, formatPercent } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';
import { renderDataTable, type DataTableColumn } from '../shared/dataTable';
import { buildTaskCategoryCostRows, type TaskCategoryCostRow } from '../../../../src/taskCategoryCost';
import type { UsageAnalysisPeriod } from '../../../../src/types';

type TaskCostPeriodKey = 'today' | 'last30Days' | 'month' | 'lastMonth';

/** The slice of the usage stats this section reads. */
export type TaskCostSectionStats = Record<TaskCostPeriodKey, Pick<UsageAnalysisPeriod, 'taskCategoryCost'>>;

const PERIOD_TO_DATA_KEY: Partial<Record<Period, TaskCostPeriodKey>> = {
	today: 'today',
	last30: 'last30Days',
	currentMonth: 'month',
	lastMonth: 'lastMonth',
};
const SELECTABLE_PERIODS: Period[] = ['today', 'last30', 'currentMonth', 'lastMonth'];

/** A category whose cost share beats its token share by at least this many points gets called out. */
export const COST_GAP_NOTE_MIN_POINTS = 10;

let selectedPeriod: Period = 'last30';
let cachedStats: TaskCostSectionStats | undefined;

const TABLE_ID = 'task-category-cost';
const CONTENT_ID = 'task-category-cost-content';
const SELECTOR_ID = 'task-category-cost-period-selector';

function rowsForSelectedPeriod(): TaskCategoryCostRow[] {
	const key = PERIOD_TO_DATA_KEY[selectedPeriod] ?? 'last30Days';
	return buildTaskCategoryCostRows(cachedStats?.[key]?.taskCategoryCost);
}

/** True when any period has classified spend, so the card is worth showing at all. */
function hasAnyTaskCost(stats: TaskCostSectionStats): boolean {
	return (Object.keys(PERIOD_TO_DATA_KEY) as Period[]).some(p => buildTaskCategoryCostRows(stats[PERIOD_TO_DATA_KEY[p]!]?.taskCategoryCost).length > 0);
}

/**
 * The category that costs the most more than its token share suggests (it runs on pricier
 * models). Null when no category is at least {@link COST_GAP_NOTE_MIN_POINTS} points over.
 */
export function findCostHeavyCategory(rows: readonly TaskCategoryCostRow[]): TaskCategoryCostRow | null {
	let best: TaskCategoryCostRow | null = null;
	for (const row of rows) {
		const gap = row.costSharePercent - row.tokenSharePercent;
		if (gap < COST_GAP_NOTE_MIN_POINTS) { continue; }
		if (!best || gap > best.costSharePercent - best.tokenSharePercent) { best = row; }
	}
	return best;
}

function shareCellHtml(percent: number, color: string): string {
	const width = Math.max(0, Math.min(100, percent));
	return `<div class="task-cost-share"><div class="task-cost-share-track"><div class="task-cost-share-fill" style="width:${width.toFixed(1)}%; background:${color};"></div></div><span>${escapeHtml(formatPercent(percent, 0))}</span></div>`;
}

function columns(): DataTableColumn<TaskCategoryCostRow>[] {
	return [
		{ id: 'category', label: localize('usage.taskCost.col.category'), rowHeader: true, sortValue: r => r.category, render: r => r.category },
		{ id: 'cost', label: localize('usage.taskCost.col.cost'), align: 'right', firstSortDirection: 'desc', sortValue: r => r.costUsd, render: r => ({ html: `<strong>${escapeHtml(formatCost(r.costUsd))}</strong>` }) },
		{ id: 'costShare', label: localize('usage.taskCost.col.costShare'), firstSortDirection: 'desc', sortValue: r => r.costSharePercent, render: r => ({ html: shareCellHtml(r.costSharePercent, 'var(--warning-fg)') }) },
		{ id: 'tokens', label: localize('usage.taskCost.col.tokens'), align: 'right', firstSortDirection: 'desc', sortValue: r => r.tokens, render: r => formatCompact(Math.round(r.tokens)) },
		{ id: 'tokenShare', label: localize('usage.taskCost.col.tokenShare'), firstSortDirection: 'desc', sortValue: r => r.tokenSharePercent, render: r => ({ html: shareCellHtml(r.tokenSharePercent, 'var(--link-color)') }) },
		{ id: 'sessions', label: localize('usage.taskCost.col.sessions'), headerTitle: localize('usage.taskCost.col.sessions.title'), align: 'right', firstSortDirection: 'desc', sortValue: r => r.sessions, render: r => formatFixed(r.sessions, 1) },
		{ id: 'costPerSession', label: localize('usage.taskCost.col.costPerSession'), align: 'right', firstSortDirection: 'desc', sortValue: r => r.costPerSession, render: r => r.costPerSession === null ? '—' : formatCost(r.costPerSession) },
	];
}

function buildContentHtml(): string {
	const rows = rowsForSelectedPeriod();
	if (rows.length === 0) {
		return `<div class="task-cost-empty">${escapeHtml(localize('usage.taskCost.empty'))}</div>`;
	}
	const totalCost = rows.reduce((sum, r) => sum + r.costUsd, 0);
	const totalTokens = rows.reduce((sum, r) => sum + r.tokens, 0);
	const heavy = findCostHeavyCategory(rows);
	const note = heavy
		? `<div class="task-cost-note">${escapeHtml(localizeFormat('usage.taskCost.gapNote', heavy.category, formatPercent(heavy.costSharePercent, 0), formatPercent(heavy.tokenSharePercent, 0)))}</div>`
		: '';
	return note + renderDataTable<TaskCategoryCostRow>({
		tableId: TABLE_ID,
		ariaLabel: localize('usage.taskCost.title'),
		rows,
		columns: columns(),
		pageSize: false,
		className: 'data-table--compact',
		footerRows: [{
			className: 'task-cost-total',
			cells: { category: localize('usage.taskCost.total'), cost: { html: `<strong>${escapeHtml(formatCost(totalCost))}</strong>` }, tokens: formatCompact(Math.round(totalTokens)) },
		}],
	});
}

/** The card's HTML, or '' when no period has classified spend. Call {@link wireTaskCostSection} after it is in the DOM. */
export function buildTaskCostSectionHtml(stats: TaskCostSectionStats): string {
	cachedStats = stats;
	if (!hasAnyTaskCost(stats)) { return ''; }
	return `<div class="section" id="section-task-category-cost">
		<div class="section-title"><span>🧩</span><span>${escapeHtml(localize('usage.taskCost.title'))}</span></div>
		<div class="section-subtitle">${escapeHtml(localize('usage.taskCost.subtitle'))}</div>
		<div class="task-cost-controls"><span id="${SELECTOR_ID}"></span></div>
		<div id="${CONTENT_ID}">${buildContentHtml()}</div>
	</div>`;
}

/** Mounts the period selector; re-renders only the table when the period changes. */
export function wireTaskCostSection(): void {
	const wrapper = document.getElementById(SELECTOR_ID);
	if (!wrapper) { return; }
	wrapper.replaceChildren();
	const { wrapper: selector } = createPeriodSelector({
		selected: selectedPeriod,
		periods: SELECTABLE_PERIODS,
		label: '',
		onChange: (value) => {
			if (!PERIOD_TO_DATA_KEY[value as Period]) { return; }
			selectedPeriod = value as Period;
			const content = document.getElementById(CONTENT_ID);
			if (content) { setHtml(content, buildContentHtml()); }
		},
	});
	wrapper.append(selector);
}
