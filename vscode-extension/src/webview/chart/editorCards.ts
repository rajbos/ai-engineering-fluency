import type { ChartPeriodData } from '../../../../src/types';

/** How many editors get their own "By Editor" card; the rest fold into one "Other" card. */
export const TOP_N_EDITOR_CARDS = 5;

/** Id of the aggregated card; editor names are prefixed `editor-`, so this cannot clash with a real one except an editor literally named "other". */
export const OTHER_EDITOR_CARD_ID = 'editor-other-group';

export interface EditorCardEntry { editor: string; tokens: number }
export interface EditorCardSplit {
	top: EditorCardEntry[];
	/** Folded-away editors, largest first; empty when everything fits. */
	other: EditorCardEntry[];
}

/** Sums the per-editor token series of a (time-window-filtered, not editor-filtered) period. */
export function computeEditorTotals(period: ChartPeriodData | undefined): Record<string, number> {
	const totals: Record<string, number> = Object.create(null) as Record<string, number>;
	for (const ds of period?.editorDatasets ?? []) {
		const sum = ds.data.reduce((a, b) => a + b, 0);
		if (sum > 0) { totals[ds.label] = sum; }
	}
	return totals;
}

/**
 * Sorts editors by tokens (descending, name as tie-break) and keeps the top N; the rest become
 * the "Other" group. The editor the charts are currently filtered to always keeps its own card,
 * so the filter can still be cleared from the card that set it.
 */
export function splitEditorCards(totals: Record<string, number>, selected: string | null, topN = TOP_N_EDITOR_CARDS): EditorCardSplit {
	const sorted = Object.entries(totals)
		.map(([editor, tokens]) => ({ editor, tokens }))
		.sort((a, b) => b.tokens - a.tokens || a.editor.localeCompare(b.editor));
	if (sorted.length <= topN) { return { top: sorted, other: [] }; }
	let top = sorted.slice(0, topN);
	if (selected && !top.some(e => e.editor === selected)) {
		const keep = sorted.find(e => e.editor === selected);
		if (keep) { top = [...top.slice(0, topN - 1), keep]; }
	}
	const topNames = new Set(top.map(e => e.editor));
	return { top, other: sorted.filter(e => !topNames.has(e.editor)) };
}
