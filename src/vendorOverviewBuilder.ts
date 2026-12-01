/**
 * Host half of the vendor overview: folds per-session inputs into the per-day cells the
 * Efficiency view's Vendors tab renders. The attribution rules, the payload types and the
 * view-side rollup are in vendorOverview.ts.
 *
 * Pure: disk facts come in through the grouping probes, like the cost-by-repo report.
 */
import { getBillingGroup, getPricingSourceForBillingGroup } from './chartDataBuilder';
import { createRepoGroupResolver, type RepoGroupRule } from './repoCostReport';
import type { WorkspaceGroupingProbes } from './workspaceGrouping';
import { buildSessionEfficiencyAttribution, type SessionEfficiencySource } from './modelEfficiency';
import type { ModelUsage, SessionFileCache } from './types';
import type { VendorOverviewCell, VendorOverviewData, VendorOverviewSessionInput } from './vendorOverview';

export interface VendorOverviewDeps {
	probes: WorkspaceGroupingProbes;
	rules?: RepoGroupRule[];
	/** Estimate USD cost for the given model usage. */
	calculateEstimatedCost: (modelUsage: ModelUsage, pricingSource: 'provider' | 'copilot') => number;
	windowDays: number;
}

interface VendorSlice { vendor: string; costUsd: number; tokens: number }

/** A session's usage split by the vendor that bills each model, most tokens first. */
function vendorSlices(session: VendorOverviewSessionInput, deps: VendorOverviewDeps): VendorSlice[] {
	const byVendor = new Map<string, VendorSlice>();
	for (const [model, usage] of Object.entries(session.modelUsage)) {
		const vendor = getBillingGroup(session.editor, model);
		const slice = byVendor.get(vendor) ?? { vendor, costUsd: 0, tokens: 0 };
		slice.costUsd += deps.calculateEstimatedCost({ [model]: usage }, getPricingSourceForBillingGroup(vendor));
		slice.tokens += usage.inputTokens + usage.outputTokens;
		byVendor.set(vendor, slice);
	}
	// A session with no per-model usage still happened on a surface someone bills for.
	if (byVendor.size === 0) { return [{ vendor: getBillingGroup(session.editor, ''), costUsd: 0, tokens: 0 }]; }
	return [...byVendor.values()].sort((a, b) => b.tokens - a.tokens || (a.vendor < b.vendor ? -1 : 1));
}

function measuredLines(session: VendorOverviewSessionInput): number | null {
	if (session.linesAdded === undefined && session.linesRemoved === undefined) { return null; }
	return (session.linesAdded ?? 0) + (session.linesRemoved ?? 0);
}

/** Folds the session-level facts (count, lines, task) into its primary vendor's cell. */
function addPrimarySession(cell: VendorOverviewCell, session: VendorOverviewSessionInput, costUsd: number): void {
	cell.sessions++;
	const lines = measuredLines(session);
	if (lines !== null) {
		cell.lines = (cell.lines ?? 0) + lines;
		cell.linesCostUsd += costUsd;
	}
	if (session.taskCategory) {
		cell.tasks ??= {};
		cell.tasks[session.taskCategory] = (cell.tasks[session.taskCategory] ?? 0) + 1;
	}
}

/** Build the payload: one cell per day x vendor x surface x group x repository, oldest day first. */
export function buildVendorOverview(sessions: VendorOverviewSessionInput[], deps: VendorOverviewDeps): VendorOverviewData {
	const resolve = createRepoGroupResolver(sessions, deps);
	const cells = new Map<string, VendorOverviewCell>();
	for (const session of sessions) {
		const where = resolve(session);
		vendorSlices(session, deps).forEach((slice, index) => {
			const key = [session.dayKey, slice.vendor, session.editor, where.bucket, where.displayName].join('\0');
			let cell = cells.get(key);
			if (!cell) {
				cell = {
					dayKey: session.dayKey, vendor: slice.vendor, surface: session.editor, group: where.bucket, repo: where.displayName,
					sessions: 0, costUsd: 0, tokens: 0, lines: null, linesCostUsd: 0,
				};
				cells.set(key, cell);
			}
			cell.costUsd += slice.costUsd;
			cell.tokens += slice.tokens;
			if (index === 0) { addPrimarySession(cell, session, slice.costUsd); }
		});
	}
	return {
		cells: [...cells.values()].sort((a, b) => (a.dayKey < b.dayKey ? -1 : a.dayKey > b.dayKey ? 1 : 0)),
		windowDays: deps.windowDays,
		hasGroupRules: (deps.rules?.length ?? 0) > 0,
	};
}

/** The session fields {@link toVendorOverviewSessionInput} reads; a `SessionFileCache` satisfies it. */
export type VendorOverviewSessionSource = SessionEfficiencySource & Pick<SessionFileCache, 'interactions' | 'repository' | 'workspaceFolderPath' | 'taskCategory'>;

/**
 * Maps one cached session to the overview's input shape. `dayKey` is the local day of the
 * session's last activity and `editor` its display name, the same two values the host passes
 * to `toEfficiencySessionInput()`. Lines use the shared attribution, so a deletion-only
 * session still counts as measured.
 */
export function toVendorOverviewSessionInput(session: VendorOverviewSessionSource, dayKey: string, editor: string): VendorOverviewSessionInput {
	const { linesAdded, linesRemoved } = buildSessionEfficiencyAttribution(session);
	return {
		dayKey,
		editor,
		modelUsage: session.modelUsage,
		interactions: session.interactions,
		...(session.workspaceFolderPath ? { workspacePath: session.workspaceFolderPath } : {}),
		...(session.repository ? { repository: session.repository } : {}),
		...(linesAdded !== undefined ? { linesAdded } : {}),
		...(linesRemoved !== undefined ? { linesRemoved } : {}),
		...(session.taskCategory ? { taskCategory: session.taskCategory } : {}),
	};
}
