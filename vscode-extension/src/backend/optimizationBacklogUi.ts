/**
 * Host side of the Usage Analysis view's "Optimization backlog" section
 * (issue #2806; spec: docs/specs/optimization-backlog-ui.md).
 *
 * The webview only ever sends `backlogPreview` / `backlogApply` with an item id;
 * all planning and writing happens here, through the shared
 * `src/optimizationBacklog.ts`:
 *  - preview runs `item.apply()` (a dry run — it only reads) and posts the
 *    per-change preview lines back;
 *  - apply runs `apply()` then `writeChangeSet(..., { dryRun: false })`, which
 *    re-validates every path against the workspace root (symlinks resolved) and
 *    refuses to overwrite a file that changed since planning.
 *
 * Items are recomputed from the latest stats on every message, so a plan is
 * never stale relative to the list the user clicked.
 */
import {
	collectBacklog,
	describeFileChange,
	toBacklogItemViews,
	writeChangeSet,
	type BacklogItem,
	type ChangeSet,
} from '../../../src/optimizationBacklog';
import type { OptimizationBacklogView, RepeatedTaskReport, ToolCurationAnalysis } from '../../../src/types';

/** What the tracker injects; keeps this module free of `vscode` imports. */
export interface OptimizationBacklogUiDeps {
	/** First open workspace folder — the root every planned write is confined to. */
	getWorkspaceRoot(): string | undefined;
	/** Latest repeated-task report and curation analysis, from the last stats build. */
	getInputs(): { repeatedTasks: RepeatedTaskReport | null; curation: ToolCurationAnalysis | null };
	/** Post a message into the Usage Analysis webview. */
	postMessage(message: Record<string, unknown>): void;
	/** Recompute and re-render the usage view (called after a successful apply). */
	refresh(): void;
	log(message: string): void;
}

/** The backlog view payload for the current inputs (null when there is no workspace). */
export function computeOptimizationBacklogView(deps: Pick<OptimizationBacklogUiDeps, 'getWorkspaceRoot' | 'getInputs'>): OptimizationBacklogView | null {
	const root = deps.getWorkspaceRoot();
	if (!root) { return null; }
	const { repeatedTasks, curation } = deps.getInputs();
	return toBacklogItemViews(collectBacklog({ workspaceRoot: root, repeatedTasks, curation }));
}

/** Recompute the current items (fresh plans) — shared by preview and apply. */
function currentItems(deps: OptimizationBacklogUiDeps): BacklogItem[] {
	const root = deps.getWorkspaceRoot();
	if (!root) { return []; }
	const { repeatedTasks, curation } = deps.getInputs();
	return collectBacklog({ workspaceRoot: root, repeatedTasks, curation });
}

function findItem(deps: OptimizationBacklogUiDeps, id: string): BacklogItem | undefined {
	return currentItems(deps).find(i => i.id === id);
}

function planSafely(item: BacklogItem): ChangeSet {
	return item.apply();
}

/** `backlogPreview`: plan the item (dry run) and post the per-change preview lines. */
export function handleBacklogPreview(message: { id?: unknown }, deps: OptimizationBacklogUiDeps): void {
	const id = typeof message.id === 'string' ? message.id : '';
	const item = id ? findItem(deps, id) : undefined;
	if (!item) {
		deps.postMessage({ command: 'backlogPreviewResult', id, ok: false, error: 'unknown backlog item id' });
		return;
	}
	try {
		const changeSet = planSafely(item);
		deps.postMessage({
			command: 'backlogPreviewResult',
			id,
			ok: true,
			changes: changeSet.changes.map(c => ({
				action: c.action,
				path: c.path,
				...(c.renameTo ? { renameTo: c.renameTo } : {}),
				lines: describeFileChange(c),
			})),
			notes: changeSet.notes,
		});
	} catch (err) {
		deps.log(`backlogPreview failed for ${id}: ${String(err)}`);
		deps.postMessage({ command: 'backlogPreviewResult', id, ok: false, error: String(err) });
	}
}

/**
 * `backlogApply`: plan the item, then write it — `writeChangeSet` confines every
 * path to the workspace and refuses to clobber files changed since planning.
 * Posts the outcome and triggers a stats refresh so the section re-renders.
 */
export function handleBacklogApply(message: { id?: unknown }, deps: OptimizationBacklogUiDeps): void {
	const id = typeof message.id === 'string' ? message.id : '';
	const root = deps.getWorkspaceRoot();
	const item = id ? findItem(deps, id) : undefined;
	if (!item || !root) {
		deps.postMessage({ command: 'backlogApplyResult', id, ok: false, error: 'unknown backlog item id or no workspace open' });
		return;
	}
	try {
		const changeSet = planSafely(item);
		const result = writeChangeSet(changeSet, root, { dryRun: false });
		deps.postMessage({
			command: 'backlogApplyResult',
			id,
			ok: result.skipped.length === 0,
			appliedCount: result.applied.length,
			skipped: result.skipped,
			...(result.skipped.length > 0 ? { error: result.skipped.join('; ') } : {}),
		});
		if (result.applied.length > 0) {
			deps.refresh();
		}
	} catch (err) {
		deps.log(`backlogApply failed for ${id}: ${String(err)}`);
		deps.postMessage({ command: 'backlogApplyResult', id, ok: false, error: String(err) });
	}
}
