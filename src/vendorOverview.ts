/**
 * Vendor overview: what the AI spend at each vendor went into.
 *
 * Crosses three things the daily stats keep apart: who bills the usage (the billing group from
 * `getBillingGroup()`: "GitHub Copilot", "Anthropic", ...), the surface it ran on (the editor or
 * CLI) and the work it was for (the repository and its user-defined repo group, resolved exactly
 * like the cost-by-repo report). Per combination it carries cost, sessions, lines changed and the
 * task-category mix.
 *
 * Two steps, both pure:
 * - `buildVendorOverview()` (vendorOverviewBuilder.ts) runs in the host and folds per-session
 *   inputs into compact per-day cells, the webview payload.
 * - {@link summarizeVendorOverview} runs in the view and rolls those cells up for the selected
 *   window and vendor, so changing either needs no round trip. This file holds only that half
 *   and the payload types, so the webview bundle does not pull in pricing or grouping code.
 *
 * Attribution rules:
 * - Cost and tokens are exact per vendor: a session that used models billed by two vendors
 *   contributes to both.
 * - The session itself (its count, its lines and its task category) goes to its primary vendor,
 *   the one with the most tokens, so sessions and lines are never counted twice.
 * - Lines are a measurement only for sessions whose adapter records edits. An unmeasured
 *   session adds nothing to the lines total and nothing to the cost the per-line ratio divides
 *   by; a row with no measured session reports `lines: null`, never 0.
 * - A session counts on the day of its last activity, like the Efficiency view's other
 *   session-derived series.
 *
 * The cells carry repository and group names. They stay on this machine: hosts render them
 * locally and must not upload them.
 */
import type { ModelUsage } from './types';

/** One session, as gathered by the host from its session cache. */
export interface VendorOverviewSessionInput {
	/** Local day key (YYYY-MM-DD) of the session's last activity. */
	dayKey: string;
	/** Editor/agent display name the session ran in (e.g. "VS Code", "Claude Code"). */
	editor: string;
	/** Absolute workspace folder; absent when the session recorded none. */
	workspacePath?: string;
	/** Git remote of the session's workspace, if any. */
	repository?: string;
	/** Per-model token usage, always from getModelUsageFromSession(). */
	modelUsage: ModelUsage;
	interactions?: number;
	/** Lines added/removed; both undefined means the adapter does not measure lines. */
	linesAdded?: number;
	linesRemoved?: number;
	/** The session's primary task category (see taskClassification.ts). */
	taskCategory?: string;
}

/** Aggregate for one day x vendor x surface x repo group x repository. */
export interface VendorOverviewCell {
	dayKey: string;
	vendor: string;
	surface: string;
	/** Repo group: the matching rule's name, else the repository itself. */
	group: string;
	/** Repository display name; `Unknown` when the session named no workspace. */
	repo: string;
	/** Sessions whose primary vendor this is. */
	sessions: number;
	costUsd: number;
	/** Input + output tokens billed by this vendor. */
	tokens: number;
	/** Lines added + removed over the measured sessions; null when none measured them. */
	lines: number | null;
	/** Cost of exactly the sessions behind `lines`; the denominator of cost per line. */
	linesCostUsd: number;
	/** Sessions per primary task category. */
	tasks?: { [category: string]: number };
}

/** The webview payload. */
export interface VendorOverviewData {
	cells: VendorOverviewCell[];
	/** How many trailing days of sessions the cells cover. */
	windowDays: number;
	/** True when the user has repo-group rules; without them every repository is its own group. */
	hasGroupRules: boolean;
}

// ── View-side rollup ─────────────────────────────────────────────────────────

/** A named part of a row and its 0..1 share of that row. */
export interface VendorOverviewShare { name: string; share: number }

/** Why a row has no cost per line: its surfaces record no lines, or they recorded none changed. */
export type VendorLinesGap = 'not-measured' | 'no-lines';

export interface VendorOverviewRow {
	vendor: string;
	/** Set on per-surface rows. */
	surface?: string;
	/** Set on per-group rows. */
	group?: string;
	/** Repositories behind the row, highest cost first. */
	repos: string[];
	sessions: number;
	costUsd: number;
	/** This row's 0..1 share of the cost of all rows of the same table. */
	costShare: number;
	tokens: number;
	/** Null when no session behind the row measured lines. */
	lines: number | null;
	costPer1kLines: number | null;
	/** Set when `costPer1kLines` is null. */
	linesGap: VendorLinesGap | null;
	/** Repo groups by share of the row's cost, largest first. */
	topGroups: VendorOverviewShare[];
	/** Task categories by share of the row's sessions, largest first. */
	topTasks: VendorOverviewShare[];
}

export interface VendorOverviewSummary {
	/** First and last day of the window, YYYY-MM-DD. */
	startKey: string;
	endKey: string;
	/** Every vendor with activity in the window, highest cost first; unaffected by the vendor filter. */
	vendors: string[];
	byVendor: VendorOverviewRow[];
	bySurface: VendorOverviewRow[];
	byGroup: VendorOverviewRow[];
	/** Surfaces in the window that record lines, and those that do not, each sorted by name. */
	linesMeasuredBy: string[];
	linesNotMeasuredBy: string[];
}

export interface VendorOverviewSelection {
	/** Trailing days to include, today included. */
	days: number;
	now: Date;
	/** Restrict the surface and group tables to one vendor. */
	vendor?: string;
}

/** Window lengths the view offers; ones longer than the payload covers are dropped. */
export const VENDOR_OVERVIEW_WINDOW_DAYS = [7, 30, 84] as const;

function dayKeyOf(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

interface RowAccum {
	vendor: string; surface?: string; group?: string;
	sessions: number; costUsd: number; tokens: number; lines: number | null; linesCostUsd: number;
	repoCost: Map<string, number>; groupCost: Map<string, number>; taskSessions: Map<string, number>;
}

function bump(map: Map<string, number>, key: string, by: number): void {
	map.set(key, (map.get(key) ?? 0) + by);
}

function foldCell(row: RowAccum, cell: VendorOverviewCell): void {
	row.sessions += cell.sessions;
	row.costUsd += cell.costUsd;
	row.tokens += cell.tokens;
	if (cell.lines !== null) { row.lines = (row.lines ?? 0) + cell.lines; }
	row.linesCostUsd += cell.linesCostUsd;
	bump(row.repoCost, cell.repo, cell.costUsd);
	bump(row.groupCost, cell.group, cell.costUsd);
	for (const [task, count] of Object.entries(cell.tasks ?? {})) { bump(row.taskSessions, task, count); }
}

/** Entries of `map` as shares of their sum, largest first; empty when the sum is 0. */
function shares(map: Map<string, number>): VendorOverviewShare[] {
	const total = [...map.values()].reduce((a, b) => a + b, 0);
	if (total <= 0) { return []; }
	return [...map.entries()]
		.filter(([, value]) => value > 0)
		.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
		.map(([name, value]) => ({ name, share: value / total }));
}

function linesGapOf(row: RowAccum): VendorLinesGap | null {
	if (row.lines === null) { return 'not-measured'; }
	return row.lines > 0 && row.linesCostUsd > 0 ? null : 'no-lines';
}

function finishRows(rows: Iterable<RowAccum>): VendorOverviewRow[] {
	const list = [...rows];
	const totalCost = list.reduce((sum, r) => sum + r.costUsd, 0);
	return list
		.map((r): VendorOverviewRow => {
			const linesGap = linesGapOf(r);
			return {
				vendor: r.vendor,
				...(r.surface !== undefined ? { surface: r.surface } : {}),
				...(r.group !== undefined ? { group: r.group } : {}),
				repos: [...r.repoCost.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([name]) => name),
				sessions: r.sessions,
				costUsd: r.costUsd,
				costShare: totalCost > 0 ? r.costUsd / totalCost : 0,
				tokens: r.tokens,
				lines: r.lines,
				costPer1kLines: linesGap === null ? (r.linesCostUsd / r.lines!) * 1000 : null,
				linesGap,
				topGroups: shares(r.groupCost),
				topTasks: shares(r.taskSessions),
			};
		})
		.sort((a, b) => b.costUsd - a.costUsd || b.sessions - a.sessions || (a.vendor < b.vendor ? -1 : 1));
}

function rollUp(cells: VendorOverviewCell[], keyOf: (c: VendorOverviewCell) => Pick<RowAccum, 'vendor' | 'surface' | 'group'>): VendorOverviewRow[] {
	const rows = new Map<string, RowAccum>();
	for (const cell of cells) {
		const id = keyOf(cell);
		const key = [id.vendor, id.surface ?? '', id.group ?? ''].join('\0');
		let row = rows.get(key);
		if (!row) {
			row = { ...id, sessions: 0, costUsd: 0, tokens: 0, lines: null, linesCostUsd: 0, repoCost: new Map(), groupCost: new Map(), taskSessions: new Map() };
			rows.set(key, row);
		}
		foldCell(row, cell);
	}
	return finishRows(rows.values());
}

/** Which surfaces in these cells record lines, and which do not. */
function linesCoverage(cells: VendorOverviewCell[]): { measured: string[]; notMeasured: string[] } {
	const measured = new Set<string>();
	const all = new Set<string>();
	for (const cell of cells) {
		all.add(cell.surface);
		if (cell.lines !== null) { measured.add(cell.surface); }
	}
	return { measured: [...measured].sort(), notMeasured: [...all].filter(s => !measured.has(s)).sort() };
}

/** Roll the cells up for one window: per vendor, and per surface and repo group (optionally of one vendor). */
export function summarizeVendorOverview(data: VendorOverviewData, selection: VendorOverviewSelection): VendorOverviewSummary {
	const endKey = dayKeyOf(selection.now);
	const start = new Date(selection.now.getFullYear(), selection.now.getMonth(), selection.now.getDate() - (Math.max(1, selection.days) - 1));
	const startKey = dayKeyOf(start);
	const inWindow = data.cells.filter(c => c.dayKey >= startKey && c.dayKey <= endKey);
	const byVendor = rollUp(inWindow, c => ({ vendor: c.vendor }));
	const vendors = byVendor.map(r => r.vendor);
	const vendor = selection.vendor !== undefined && vendors.includes(selection.vendor) ? selection.vendor : undefined;
	const scoped = vendor === undefined ? inWindow : inWindow.filter(c => c.vendor === vendor);
	const coverage = linesCoverage(scoped);
	return {
		startKey,
		endKey,
		vendors,
		byVendor,
		bySurface: rollUp(scoped, c => ({ vendor: c.vendor, surface: c.surface })),
		byGroup: rollUp(scoped, c => ({ vendor: c.vendor, group: c.group })),
		linesMeasuredBy: coverage.measured,
		linesNotMeasuredBy: coverage.notMeasured,
	};
}
