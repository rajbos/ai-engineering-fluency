/**
 * Payload and view logic for the Work view: work items (see `workItems.ts`) with the counts,
 * filters and labels the webview shows. Pure, so every host renders the same view from the
 * same report and the filtering is unit-tested without a DOM.
 */
import type { WorkItem, WorkItemReport } from './workItems';
import { repositoryIdentity } from './workspaceGrouping';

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

// ── Machine-readable export (the `work-items --json` payload the GitHub Action consumes) ──────

/** Aggregated totals over a set of items; cost fields appear only when the sessions carried them. */
export interface WorkItemsTotals {
	sessions: number;
	tokens: number;
	interactions: number;
	costUsd?: number;
	copilotCredits?: number;
	corrections?: number;
}

/** The stable JSON shape of `work-items --json` (see docs/cli/README.md and docs/specs/pr-ai-cost-action.md). */
export interface WorkItemsJsonPayload {
	lastUpdated: string;
	windowDays: number;
	/** The `--repository` filter as normalised `host/owner/name`, when given. */
	repository?: string;
	/** The `--pr` filter, when given. */
	pr?: number;
	items: WorkItem[];
	ungroupedCount: number;
	totals: WorkItemsTotals;
}

/** Only items of one repository (normalised like `repositoryIdentity`: `owner/name` works for GitHub). */
export function filterWorkItemsByRepository(items: readonly WorkItem[], repository: string | undefined): WorkItem[] {
	const repositoryId = repositoryIdentity(repository);
	if (!repositoryId) { return [...items]; }
	return items.filter(item => item.repositoryId === repositoryId);
}

/** Only items linked to one pull request / issue number (in the given repository when given). */
export function filterWorkItemsByRef(items: readonly WorkItem[], refNumber: number, repository?: string): WorkItem[] {
	if (!(refNumber > 0)) { return [...items]; }
	const repositoryId = repositoryIdentity(repository);
	return items.filter(item => item.refs.some(r =>
		r.number === refNumber && (!repositoryId || r.repositoryId === repositoryId || item.repositoryId === repositoryId)));
}

/** Totals over the items: sessions, tokens, interactions and the optional cost/fluency sums. */
export function workItemsTotals(items: readonly WorkItem[]): WorkItemsTotals {
	let sessions = 0;
	let tokens = 0;
	let interactions = 0;
	let costUsd: number | undefined;
	let copilotCredits: number | undefined;
	let corrections: number | undefined;
	for (const item of items) {
		sessions += item.sessions.length;
		tokens += item.tokens;
		interactions += item.interactions;
		if (item.costUsd !== undefined) { costUsd = (costUsd ?? 0) + item.costUsd; }
		if (item.copilotCredits !== undefined) { copilotCredits = (copilotCredits ?? 0) + item.copilotCredits; }
		if (item.corrections !== undefined) { corrections = (corrections ?? 0) + item.corrections; }
	}
	return {
		sessions, tokens, interactions,
		...(costUsd !== undefined ? { costUsd } : {}),
		...(copilotCredits !== undefined ? { copilotCredits } : {}),
		...(corrections !== undefined ? { corrections } : {}),
	};
}

/**
 * The `work-items --json` payload: the report, narrowed by the optional repository / PR filters,
 * with totals. Pure, so the CLI command and tests build the exact shape the GitHub Action reads.
 */
export function buildWorkItemsJsonPayload(
	report: WorkItemReport,
	now: Date,
	windowDays: number = WORK_ITEMS_WINDOW_DAYS,
	filter: { repository?: string; pr?: number } = {},
): WorkItemsJsonPayload {
	let items = report.items;
	if (filter.repository) { items = filterWorkItemsByRepository(items, filter.repository); }
	if (filter.pr !== undefined) { items = filterWorkItemsByRef(items, filter.pr, filter.repository); }
	const repositoryId = filter.repository ? repositoryIdentity(filter.repository) : undefined;
	return {
		lastUpdated: now.toISOString(),
		windowDays,
		...(repositoryId ? { repository: repositoryId } : {}),
		...(filter.pr !== undefined ? { pr: filter.pr } : {}),
		items,
		ungroupedCount: report.ungrouped.length,
		totals: workItemsTotals(items),
	};
}
