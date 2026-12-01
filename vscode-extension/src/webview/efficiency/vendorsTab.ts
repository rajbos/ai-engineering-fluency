// Renders the Efficiency view's Vendors tab: per vendor, what the spend went into (surfaces,
// repo groups, task mix) and what came out (lines changed, cost per 1K lines).
//
// A pure string builder over `summarizeVendorOverview()` output (same contract as
// compareTab.ts), so the markup is unit-testable in Node. The arithmetic and every
// "not measured" decision are made in src/vendorOverview.ts; this file only formats. A null
// lines figure is rendered as "Not measured", never as 0.
//
// @security vendor, surface, group and repository names come from session data and the
// user's rules file and are untrusted; the data table escapes every plain-string cell, and
// `escapeHtml` covers the markup built here.

import { renderDataTable, type DataTableCell, type DataTableColumn } from '../shared/dataTable';
import { escapeHtml, formatCompact, formatCost } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';
import { renderVendorBadgeSvg } from '../../../../src/vendorBrands';
import {
	VENDOR_OVERVIEW_WINDOW_DAYS,
	type VendorOverviewData,
	type VendorOverviewRow,
	type VendorOverviewShare,
	type VendorOverviewSummary,
} from '../../../../src/vendorOverview';

export const VENDORS_TABLE_ID = 'efficiency-vendors';
export const VENDORS_SURFACES_TABLE_ID = 'efficiency-vendors-surfaces';
export const VENDORS_GROUPS_TABLE_ID = 'efficiency-vendors-groups';
export const VENDORS_WINDOW_SELECT_ID = 'vendors-window';
export const VENDORS_VENDOR_SELECT_ID = 'vendors-vendor';

/** Where the repo-group rules live; shown in the hint when the user has none. */
const REPO_GROUPS_FILE = '~/.ai-fluency/repo-groups.json';
/** How many parts of a mix (repo groups, task categories, repositories) a cell names before "+N more". */
const MIX_PARTS = 3;

/** The Vendors tab's own pickers. */
export interface VendorsTabState {
	days: number;
	/** Empty string = all vendors. */
	vendor: string;
}

/** Window lengths to offer: the standard ones the payload covers, or its whole span when shorter than all of them. */
export function vendorWindowOptions(data: Pick<VendorOverviewData, 'windowDays'>): number[] {
	const options = VENDOR_OVERVIEW_WINDOW_DAYS.filter(days => days <= data.windowDays);
	return options.length > 0 ? [...options] : [data.windowDays];
}

function option(value: string, label: string, selected: string): string {
	return `<option value="${escapeHtml(value)}"${value === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
}

function controlsHtml(data: VendorOverviewData, summary: VendorOverviewSummary, state: VendorsTabState): string {
	const windows = vendorWindowOptions(data).map(days => option(String(days), localizeFormat('efficiency.vendors.window.days', String(days)), String(state.days))).join('');
	const vendors = [option('', localize('efficiency.vendors.vendor.all'), state.vendor), ...summary.vendors.map(v => option(v, v, state.vendor))].join('');
	return `<div class="scope-toolbar">
		<label class="scope-field">${escapeHtml(localize('efficiency.vendors.window.label'))} <select id="${VENDORS_WINDOW_SELECT_ID}" class="model-select">${windows}</select></label>
		<label class="scope-field">${escapeHtml(localize('efficiency.vendors.vendor.label'))} <select id="${VENDORS_VENDOR_SELECT_ID}" class="model-select">${vendors}</select></label>
	</div>`;
}

function pct(share: number): string {
	return `${(share * 100).toFixed(0)}%`;
}

function vendorCell(vendor: string): DataTableCell {
	return { html: `<span class="vendor-name">${renderVendorBadgeSvg(vendor)} ${escapeHtml(vendor)}</span>` };
}

/** "work 62% · oss 30% · +2 more"; an em dash when there is nothing to split. */
function mixText(parts: VendorOverviewShare[]): string {
	if (parts.length === 0) { return '—'; }
	const shown = parts.slice(0, MIX_PARTS).map(p => `${p.name} ${pct(p.share)}`);
	if (parts.length > MIX_PARTS) { shown.push(localizeFormat('efficiency.vendors.more', String(parts.length - MIX_PARTS))); }
	return shown.join(' · ');
}

function reposText(repos: string[]): string {
	const shown = repos.slice(0, MIX_PARTS);
	if (repos.length > MIX_PARTS) { shown.push(localizeFormat('efficiency.vendors.more', String(repos.length - MIX_PARTS))); }
	return shown.join(', ');
}

/** Columns every table shares: the volume, then the outcome. */
function measureColumns(): DataTableColumn<VendorOverviewRow>[] {
	return [
		{ id: 'sessions', label: localize('efficiency.vendors.col.sessions'), align: 'right', sortValue: r => r.sessions, render: r => formatCompact(r.sessions) },
		{ id: 'cost', label: localize('efficiency.vendors.col.cost'), align: 'right', className: 'compare-headline', sortValue: r => r.costUsd, render: r => formatCost(r.costUsd) },
		{ id: 'costShare', label: localize('efficiency.vendors.col.costShare'), align: 'right', sortValue: r => r.costShare, render: r => pct(r.costShare) },
		{
			id: 'lines',
			label: localize('efficiency.vendors.col.lines'),
			align: 'right',
			sortValue: r => r.lines,
			render: r => (r.lines === null ? localize('efficiency.compare.notMeasured') : formatCompact(r.lines)),
			cellTitle: r => (r.lines === null ? localize('efficiency.vendors.notMeasuredTitle') : undefined),
		},
		{
			id: 'costPer1kLines',
			label: localize('efficiency.vendors.col.costPer1kLines'),
			align: 'right',
			className: 'compare-headline',
			sortValue: r => r.costPer1kLines,
			// Not measured (the surface records no lines) is a different statement from a measured zero.
			render: r => (r.linesGap === 'not-measured' ? localize('efficiency.compare.notMeasured')
				: r.linesGap === 'no-lines' ? localize('efficiency.compare.noLinesChanged') : formatCost(r.costPer1kLines ?? 0)),
			cellTitle: r => (r.linesGap === 'not-measured' ? localize('efficiency.vendors.notMeasuredTitle')
				: r.linesGap === 'no-lines' ? localize('efficiency.vendors.noLinesTitle') : undefined),
		},
	];
}

function taskMixColumn(): DataTableColumn<VendorOverviewRow> {
	return { id: 'taskMix', label: localize('efficiency.vendors.col.taskMix'), render: r => mixText(r.topTasks) };
}

function vendorsTable(summary: VendorOverviewSummary): string {
	return renderDataTable<VendorOverviewRow>({
		tableId: VENDORS_TABLE_ID,
		ariaLabel: localize('efficiency.vendors.byVendor.title'),
		rows: summary.byVendor,
		columns: [
			{ id: 'vendor', label: localize('efficiency.vendors.col.vendor'), rowHeader: true, sortValue: r => r.vendor, render: r => vendorCell(r.vendor) },
			...measureColumns(),
			{ id: 'topGroups', label: localize('efficiency.vendors.col.topGroups'), render: r => mixText(r.topGroups) },
			taskMixColumn(),
		],
		initialSort: { columnId: 'cost', direction: 'desc' },
	});
}

/** One row per vendor x surface or vendor x repo group, kept together per vendor. */
function breakdownTable(tableId: string, titleKey: string, rows: VendorOverviewRow[], lead: DataTableColumn<VendorOverviewRow>[]): string {
	return renderDataTable<VendorOverviewRow>({
		tableId,
		ariaLabel: localize(titleKey),
		rows,
		columns: [...lead, ...measureColumns(), taskMixColumn()],
		groupBy: { key: r => r.vendor, label: vendor => vendorCell(vendor) },
		initialSort: { columnId: 'cost', direction: 'desc' },
	});
}

/** Names who feeds the lines columns, and who is left out because they record no lines. */
function linesScopeNote(summary: VendorOverviewSummary): string {
	if (summary.linesMeasuredBy.length === 0) { return localize('efficiency.vendors.linesScopeNone'); }
	return localizeFormat('efficiency.vendors.linesScope', summary.linesMeasuredBy.join(', '), summary.linesNotMeasuredBy.length > 0 ? summary.linesNotMeasuredBy.join(', ') : '—');
}

/** The Vendors tab's full markup. */
export function renderVendorsTab(data: VendorOverviewData, summary: VendorOverviewSummary, state: VendorsTabState): string {
	const controls = controlsHtml(data, summary, state);
	const intro = `<p class="eff-section-note">${escapeHtml(localize('efficiency.vendors.intro'))}</p>`;
	if (summary.byVendor.length === 0) {
		return `${controls}${intro}<p class="eff-section-note">${escapeHtml(localize('efficiency.vendors.empty'))}</p>`;
	}
	const groupsHint = data.hasGroupRules ? '' : `<p class="scope-caveat">${escapeHtml(localizeFormat('efficiency.vendors.noGroupsHint', REPO_GROUPS_FILE))}</p>`;
	return `
		${controls}
		${intro}
		<h3>${escapeHtml(localize('efficiency.vendors.byVendor.title'))}</h3>
		${vendorsTable(summary)}
		<p class="eff-section-note">${escapeHtml(linesScopeNote(summary))}</p>
		<h3>${escapeHtml(localize('efficiency.vendors.byGroup.title'))}</h3>
		${groupsHint}
		${breakdownTable(VENDORS_GROUPS_TABLE_ID, 'efficiency.vendors.byGroup.title', summary.byGroup, [
			{ id: 'group', label: localize('efficiency.vendors.col.group'), rowHeader: true, sortValue: r => r.group ?? '', render: r => r.group ?? '' },
			{ id: 'repos', label: localize('efficiency.vendors.col.repos'), sortValue: r => r.repos.length, render: r => reposText(r.repos), cellTitle: r => r.repos.join(', ') },
		])}
		<h3>${escapeHtml(localize('efficiency.vendors.bySurface.title'))}</h3>
		${breakdownTable(VENDORS_SURFACES_TABLE_ID, 'efficiency.vendors.bySurface.title', summary.bySurface, [
			{ id: 'surface', label: localize('efficiency.vendors.col.surface'), rowHeader: true, sortValue: r => r.surface ?? '', render: r => r.surface ?? '' },
		])}
		<p class="eff-section-note">${escapeHtml(localize('efficiency.vendors.attributionNote'))}</p>`;
}
