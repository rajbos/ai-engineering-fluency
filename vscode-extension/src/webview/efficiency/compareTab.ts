// Renders the Efficiency view's Compare tab: indicators and skill/tool usage per editor,
// or per kind of harness (CLI / IDE / desktop app).
//
// A pure string builder over `compareHarnesses()` output (same contract as
// efficiencyTables.ts), so the markup is unit-testable in Node. All the arithmetic,
// floors and "not measured" decisions are made in src/efficiencyAnalysis.ts; this file
// only formats. A null is always rendered as an em dash, and a null lines figure as
// "Not measured", never as 0.
//
// @security editor and skill names come from session data and are untrusted; the data
// table escapes every plain-string cell, and `escapeHtml` covers the notes built here.

import { renderDataTable } from '../shared/dataTable';
import { escapeHtml, formatCompact, formatCost } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';
import {
	MIN_HARNESS_EDIT_TURNS,
	MIN_HARNESS_SESSIONS,
	MIN_HARNESS_TURNS,
	type HarnessComparison,
	type HarnessRow,
	type HarnessScope,
} from '../../../../src/efficiencyAnalysis';
import type { ModelCompareWindowId } from '../../../../src/efficiencyAnalysis';
import type { HarnessKind } from '../../../../src/editorIcons';

export const COMPARE_INDICATORS_TABLE_ID = 'efficiency-compare-indicators';
export const COMPARE_SKILLS_TABLE_ID = 'efficiency-compare-skills';
export const COMPARE_SCOPE_SELECT_ID = 'compare-scope';
export const COMPARE_WINDOW_SELECT_ID = 'compare-window';
export const COMPARE_SAME_MODEL_BUTTON_ID = 'compare-open-same-model';

const COMPARE_WINDOWS: { id: ModelCompareWindowId; labelKey: string }[] = [
	{ id: 'last30', labelKey: 'efficiency.compare.window.last30' },
	{ id: 'prev30', labelKey: 'efficiency.compare.window.prev30' },
	{ id: 'last90', labelKey: 'efficiency.compare.window.last90' },
	{ id: 'thisMonth', labelKey: 'efficiency.compare.window.thisMonth' },
	{ id: 'lastMonth', labelKey: 'efficiency.compare.window.lastMonth' },
];

const DASH = '—';

function kindLabel(kind: HarnessKind): string {
	return localize(`efficiency.compare.kind.${kind}`);
}

/** A row's display name: the editor itself, or the localized kind for a kind row. */
export function harnessRowLabel(row: HarnessRow, scope: HarnessScope): string {
	return scope === 'kind' ? kindLabel(row.kind) : row.id;
}

/** Dollars with three decimals under $1 (a request costs cents), two above. */
function usd(v: number | null): string {
	if (v === null) { return DASH; }
	if (Math.abs(v) >= 1) { return formatCost(v); }
	return `$${v.toFixed(3)}`;
}

function pct(v: number | null): string {
	return v === null ? DASH : `${(v * 100).toFixed(0)}%`;
}

function dec(v: number | null, digits: number): string {
	return v === null ? DASH : v.toFixed(digits);
}

function option(value: string, label: string, selected: string): string {
	return `<option value="${escapeHtml(value)}"${value === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
}

function controlsHtml(scope: HarnessScope, window: ModelCompareWindowId): string {
	const scopes = (['editor', 'kind'] as const).map(s => option(s, localize(`efficiency.compare.scope.${s}`), scope)).join('');
	const windows = COMPARE_WINDOWS.map(w => option(w.id, localize(w.labelKey), window)).join('');
	return `<div class="scope-toolbar">
		<label class="scope-field">${escapeHtml(localize('efficiency.compare.scope.label'))} <select id="${COMPARE_SCOPE_SELECT_ID}" class="model-select">${scopes}</select></label>
		<label class="scope-field">${escapeHtml(localize('efficiency.compare.window.label'))} <select id="${COMPARE_WINDOW_SELECT_ID}" class="model-select">${windows}</select></label>
	</div>`;
}

function indicatorsTable(cmp: HarnessComparison): string {
	const label = (r: HarnessRow): string => harnessRowLabel(r, cmp.scope);
	return renderDataTable<HarnessRow>({
		tableId: COMPARE_INDICATORS_TABLE_ID,
		ariaLabel: localize('efficiency.compare.indicators.title'),
		rows: cmp.rows,
		columns: [
			{ id: 'harness', label: localize('efficiency.compare.col.harness'), rowHeader: true, sortValue: label, render: label },
			{ id: 'kind', label: localize('efficiency.compare.col.kind'), sortValue: r => kindLabel(r.kind), render: r => (cmp.scope === 'kind' ? r.editors.join(', ') : kindLabel(r.kind)) },
			{ id: 'sessions', label: localize('efficiency.compare.col.sessions'), align: 'right', sortValue: r => r.sessions, render: r => formatCompact(r.sessions) },
			{ id: 'turns', label: localize('efficiency.compare.col.turns'), align: 'right', sortValue: r => r.turns, render: r => formatCompact(r.turns) },
			{ id: 'cost', label: localize('efficiency.compare.col.cost'), align: 'right', sortValue: r => r.cost, render: r => formatCost(r.cost) },
			{ id: 'costPerTurn', label: localize('efficiency.compare.col.costPerTurn'), align: 'right', className: 'compare-headline', sortValue: r => r.costPerTurn, render: r => usd(r.costPerTurn) },
			{
				id: 'costPer1kLines',
				label: localize('efficiency.compare.col.costPer1kLines'),
				align: 'right',
				className: 'compare-headline',
				sortValue: r => r.costPer1kLines,
				// Not measured is a different statement from "too few to say": it is the adapter, not the sample.
				// A measured 0 is neither: lines were recorded and none changed, so there is no ratio.
				render: r => (r.costPer1kLinesGap === 'not-measured' ? localize('efficiency.compare.notMeasured')
					: r.costPer1kLinesGap === 'no-lines' ? localize('efficiency.compare.noLinesChanged') : usd(r.costPer1kLines)),
				cellTitle: r => (r.costPer1kLinesGap === 'not-measured' ? localize('efficiency.compare.notMeasuredTitle')
					: r.costPer1kLinesGap === 'no-lines' ? localize('efficiency.compare.noLinesChangedTitle') : undefined),
			},
			{ id: 'costPerOneShot', label: localize('efficiency.compare.col.costPerOneShot'), align: 'right', sortValue: r => r.costPerOneShotEdit, render: r => usd(r.costPerOneShotEdit) },
			{ id: 'oneShotRate', label: localize('efficiency.compare.col.oneShotRate'), align: 'right', sortValue: r => r.oneShotRate, render: r => pct(r.oneShotRate) },
			{ id: 'retries', label: localize('efficiency.compare.col.retriesPerEditTurn'), align: 'right', sortValue: r => r.retriesPerEditTurn, render: r => dec(r.retriesPerEditTurn, 2) },
			{ id: 'freshInput', label: localize('efficiency.compare.col.freshInput'), align: 'right', sortValue: r => r.freshInputPerTurn, render: r => (r.freshInputPerTurn === null ? DASH : formatCompact(Math.round(r.freshInputPerTurn))) },
			{ id: 'cacheRead', label: localize('efficiency.compare.col.cacheRead'), align: 'right', sortValue: r => r.cacheReadShare, render: r => pct(r.cacheReadShare) },
			{ id: 'toolsPerTurn', label: localize('efficiency.compare.col.toolsPerTurn'), align: 'right', sortValue: r => r.toolCallsPerTurn, render: r => dec(r.toolCallsPerTurn, 1) },
		],
		initialSort: { columnId: 'cost', direction: 'desc' },
	});
}

function skillsTable(cmp: HarnessComparison): string {
	const label = (r: HarnessRow): string => harnessRowLabel(r, cmp.scope);
	return renderDataTable<HarnessRow>({
		tableId: COMPARE_SKILLS_TABLE_ID,
		ariaLabel: localize('efficiency.compare.skills.title'),
		rows: cmp.rows,
		columns: [
			{ id: 'harness', label: localize('efficiency.compare.col.harness'), rowHeader: true, sortValue: label, render: label },
			{ id: 'sessions', label: localize('efficiency.compare.col.sessions'), align: 'right', sortValue: r => r.skills?.sessions ?? null, render: r => (r.skills ? String(r.skills.sessions) : DASH) },
			{
				id: 'skillSessions',
				label: localize('efficiency.compare.col.skillSessions'),
				align: 'right',
				sortValue: r => r.skills?.skillSessionShare ?? null,
				// 0 detected calls cannot tell "never used" from "not detected", so it says so.
				render: r => (r.skills && !r.skills.detected ? localize('efficiency.compare.notDetected') : pct(r.skills?.skillSessionShare ?? null)),
			},
			{ id: 'skillCalls', label: localize('efficiency.compare.col.skillCalls100'), align: 'right', sortValue: r => r.skills?.skillCallsPer100Turns ?? null, render: r => dec(r.skills?.skillCallsPer100Turns ?? null, 1) },
			{ id: 'distinct', label: localize('efficiency.compare.col.distinctSkills'), align: 'right', sortValue: r => r.skills?.distinctSkills ?? null, render: r => (r.skills ? String(r.skills.distinctSkills) : DASH) },
			{ id: 'toolsPerTurn', label: localize('efficiency.compare.col.toolsPerTurn'), align: 'right', sortValue: r => r.toolCallsPerTurn, render: r => dec(r.toolCallsPerTurn, 1) },
			{
				id: 'toolFailure',
				label: localize('efficiency.compare.col.toolFailureRate'),
				align: 'right',
				sortValue: r => r.toolFailureRate,
				render: r => (r.toolVerdicts === 0 ? localize('efficiency.compare.notMeasured') : pct(r.toolFailureRate)),
				cellTitle: r => (r.toolVerdicts > 0 ? localizeFormat('efficiency.compare.toolVerdicts', String(r.toolVerdicts)) : undefined),
			},
		],
		initialSort: { columnId: 'sessions', direction: 'desc' },
	});
}

/** Names who feeds cost per 1K lines, and who is left out because they record no lines. */
function linesScopeNote(cmp: HarnessComparison): string {
	const measuring = [...new Set(cmp.rows.flatMap(r => r.linesMeasuredBy))].sort();
	const notMeasuring = [...new Set(cmp.rows.flatMap(r => r.linesNotMeasuredBy))].sort();
	if (measuring.length === 0) { return localize('efficiency.compare.linesScopeNone'); }
	return localizeFormat('efficiency.compare.linesScope', measuring.join(', '), notMeasuring.length > 0 ? notMeasuring.join(', ') : DASH);
}

/** The Compare tab's full markup. */
export function renderCompareTab(cmp: HarnessComparison, scope: HarnessScope, window: ModelCompareWindowId, behaviorWindowDays: number | undefined): string {
	const controls = controlsHtml(scope, window);
	if (cmp.rows.length === 0) {
		return `${controls}<p class="eff-section-note">${escapeHtml(localize('efficiency.compare.empty'))}</p>`;
	}
	const notes = [
		cmp.taskMixDiverges ? `<p class="scope-caveat">${escapeHtml(localize('efficiency.compare.taskMixWarning'))}</p>` : '',
		cmp.behaviorGap && behaviorWindowDays ? `<p class="scope-caveat">${escapeHtml(localizeFormat('efficiency.compare.behaviorGap', String(behaviorWindowDays)))}</p>` : '',
	].join('');
	return `
		${controls}
		<p class="eff-section-note">${escapeHtml(localize('efficiency.compare.intro'))}</p>
		${notes}
		<h3>${escapeHtml(localize('efficiency.compare.indicators.title'))}</h3>
		${indicatorsTable(cmp)}
		<p class="eff-section-note">${escapeHtml(linesScopeNote(cmp))}</p>
		<p class="eff-section-note">${escapeHtml(localizeFormat('efficiency.compare.lowSample', String(MIN_HARNESS_TURNS), String(MIN_HARNESS_EDIT_TURNS), String(MIN_HARNESS_SESSIONS)))}</p>
		<h3>${escapeHtml(localize('efficiency.compare.skills.title'))}</h3>
		${skillsTable(cmp)}
		<p class="eff-section-note">${escapeHtml(localize('efficiency.compare.skillNote'))}</p>
		<h3>${escapeHtml(localize('efficiency.compare.sameModel.title'))}</h3>
		<p class="eff-section-note">${escapeHtml(localize('efficiency.compare.sameModel.note'))}</p>
		<button type="button" id="${COMPARE_SAME_MODEL_BUTTON_ID}" class="btn">${escapeHtml(localize('efficiency.compare.sameModel.button'))}</button>`;
}
