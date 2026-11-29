/**
 * Payload and view logic for the Work view: work items (see `workItems.ts`) with the counts,
 * filters and labels the webview shows. Pure, so every host renders the same view from the
 * same report and the filtering is unit-tested without a DOM.
 */
import type { WorkItem, WorkItemReport } from './workItems';

/** Sessions older than this are left out of the Work view. */
export const WORK_ITEMS_WINDOW_DAYS = 30;

export interface WorkItemsViewData {
	/** ISO time the report was built; relative times in the view count back from it. */
	lastUpdated: string;
	windowDays: number;
	items: WorkItem[];
	/** Sessions in the window with no pull request, issue or branch signal. */
	ungroupedCount: number;
}

export interface WorkItemsSummary {
	active: number;
	recent: number;
	stale: number;
	crossEditor: number;
	weak: number;
}

export interface WorkItemsFilter {
	/** `current` hides stale items. */
	status: 'current' | 'all';
	/** Only items with a session from this editor; empty or absent means every editor. */
	editor?: string;
	crossEditorOnly?: boolean;
	hideWeak?: boolean;
}

export function buildWorkItemsViewData(report: WorkItemReport, now: Date, windowDays: number = WORK_ITEMS_WINDOW_DAYS): WorkItemsViewData {
	return { lastUpdated: now.toISOString(), windowDays, items: report.items, ungroupedCount: report.ungrouped.length };
}

export function summarizeWorkItems(items: readonly WorkItem[]): WorkItemsSummary {
	const summary: WorkItemsSummary = { active: 0, recent: 0, stale: 0, crossEditor: 0, weak: 0 };
	for (const item of items) {
		summary[item.status]++;
		if (item.editors.length > 1) { summary.crossEditor++; }
		if (item.confidence === 'weak') { summary.weak++; }
	}
	return summary;
}

export function filterWorkItems(items: readonly WorkItem[], filter: WorkItemsFilter): WorkItem[] {
	return items.filter(item =>
		(filter.status === 'all' || item.status !== 'stale')
		&& (!filter.editor || item.editors.includes(filter.editor))
		&& (!filter.crossEditorOnly || item.editors.length > 1)
		&& (!filter.hideWeak || item.confidence !== 'weak'));
}

/** Every editor that has a session in some item, alphabetically. */
export function workItemEditors(items: readonly WorkItem[]): string[] {
	return [...new Set(items.flatMap(item => item.editors))].sort((a, b) => a.localeCompare(b));
}

/** `owner/name` for a GitHub repository, the full identity for any other host, `''` when unknown. */
export function workItemRepositoryLabel(repositoryId: string | undefined): string {
	if (!repositoryId) { return ''; }
	return repositoryId.startsWith('github.com/') ? repositoryId.slice('github.com/'.length) : repositoryId;
}

/** Whole hours between an ISO time and `now`; undefined when the time is missing or invalid. */
export function hoursSince(iso: string | null | undefined, now: Date): number | undefined {
	const time = iso ? Date.parse(iso) : NaN;
	return Number.isNaN(time) ? undefined : Math.max(0, Math.floor((now.getTime() - time) / 3_600_000));
}
