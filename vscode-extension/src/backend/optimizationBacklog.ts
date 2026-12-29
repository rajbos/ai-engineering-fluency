/**
 * Host side of the Usage Analysis "Optimization" section (issue #2806).
 *
 * The webview only ever sees plain JSON: this module collects the backlog with the
 * shared `collectBacklog()` (src/optimizationBacklog.ts), projects it with the shared
 * `toBacklogJson()`, and answers the section's `backlogPreview` / `backlogApply`
 * messages. All planning and writing stays in the shared module — nothing here
 * reimplements it — and every write goes through `writeChangeSet()`, which re-validates
 * paths against the workspace and refuses clobbers at write time.
 *
 * Safety rules mirrored from the CLI `backlog` command:
 *  - `promote-memory` items need the server-memories opt-in (the same switch that gates
 *    the network read), so they stay out of the default list like without `--server`;
 *  - preview/apply payloads carry `redactChangeSet()` output — file contents are hidden
 *    unless the user opted into `optimizationBacklog.includePromptContent`;
 *  - `backlogApply` runs a dry run first and refuses to write anything when any change
 *    fails its precondition (all-or-nothing per item).
 *
 * This module imports no `vscode` API: the tracker injects itself through
 * {@link OptimizationBacklogHostDeps}, which also keeps the handlers unit-testable.
 */
import {
	collectBacklog,
	describeChangeSet,
	redactChangeSet,
	toBacklogJson,
	writeChangeSet,
	type BacklogItem,
	type BacklogJson,
} from '../../../src/optimizationBacklog';
import type { ServerMemoriesAnalysis, UsageAnalysisStats } from '../../../src/types';

/** The host services this module needs, injected by the extension. */
export interface OptimizationBacklogHostDeps {
	/** Absolute path of the open workspace folder; undefined when no folder is open. */
	getWorkspaceRoot(): string | undefined;
	/** Latest usage-analysis stats (repeated tasks, tool curation). */
	getUsageStats(): UsageAnalysisStats | null | undefined;
	/**
	 * Server-memories analysis, only when the user opted in — mirrors the CLI requiring
	 * `--server` for `promote-memory` items (network + `gh`).
	 */
	getServerMemoriesAnalysis(): ServerMemoriesAnalysis | null | undefined;
	/** Whether prompt-derived file contents may appear in previews (opt-in, default off). */
	includePromptContent(): boolean;
	/** Post a message into the Usage Analysis webview. */
	postMessage(message: unknown): void;
	log(message: string): void;
	/** Re-run the analysis so the section re-renders without an applied item. */
	refreshAnalysis(): void;
}

export interface CollectedBacklog {
	workspaceRoot: string;
	items: BacklogItem[];
}

/** Collect the backlog for the open workspace from the current insight inputs. Null when no folder is open. */
export async function collectExtensionBacklog(deps: OptimizationBacklogHostDeps): Promise<CollectedBacklog | null> {
	const workspaceRoot = deps.getWorkspaceRoot();
	if (!workspaceRoot) { return null; }
	const stats = deps.getUsageStats();
	const items = await collectBacklog({
		workspaceRoot,
		repeatedTasks: stats?.repeatedTasks,
		curation: stats?.curationAnalysis,
		serverMemories: deps.getServerMemoriesAnalysis(),
	});
	return { workspaceRoot, items };
}

/** The `optimizationBacklog` field of the usage payload; null when no workspace is open. */
export async function buildOptimizationBacklogPayload(deps: OptimizationBacklogHostDeps): Promise<BacklogJson | null> {
	const collected = await collectExtensionBacklog(deps);
	if (!collected) { return null; }
	return toBacklogJson(collected.items, deps.includePromptContent());
}

/**
 * The last backlog payload built, for the panel's synchronous payload builders (the backlog
 * reads the disk asynchronously). `current()` returns it at once and, when the insight inputs
 * it was built from have changed (or `invalidate()` was called after an apply), rebuilds it in
 * the background; a changed result calls `onChange` so the panel re-posts its stats. Undefined
 * until the first build ends, which the webview treats as "no backlog yet".
 */
export class OptimizationBacklogPayloadCache {
	private value: BacklogJson | null | undefined;
	private loading = false;
	private loadedKey: string | undefined;
	private identities = new WeakMap<object, number>();
	private nextIdentity = 1;

	constructor(
		private readonly deps: OptimizationBacklogHostDeps,
		private readonly onChange: () => void,
	) {}

	/** Force the next `current()` to rebuild (the disk changed under the cached items). */
	invalidate(): void { this.loadedKey = undefined; }

	current(): BacklogJson | null | undefined {
		const key = this.inputKey();
		if (!this.loading && key !== this.loadedKey) { void this.reload(key); }
		return this.value;
	}

	private identity(value: object | null | undefined): number {
		if (!value) { return 0; }
		let id = this.identities.get(value);
		if (id === undefined) { id = this.nextIdentity++; this.identities.set(value, id); }
		return id;
	}

	/** Identity of every input the backlog is derived from, so an unchanged render never rebuilds. */
	private inputKey(): string {
		const stats = this.deps.getUsageStats();
		return [
			this.deps.getWorkspaceRoot() ?? '',
			this.identity(stats),
			this.identity(this.deps.getServerMemoriesAnalysis()),
			this.deps.includePromptContent(),
		].join('|');
	}

	private async reload(key: string): Promise<void> {
		this.loading = true;
		try {
			const next = await buildOptimizationBacklogPayload(this.deps);
			const changed = JSON.stringify(next) !== JSON.stringify(this.value);
			this.value = next;
			this.loadedKey = key;
			if (changed) { this.onChange(); }
		} catch (err) {
			this.loadedKey = key; // retried when the inputs change, not on every render
			this.deps.log(`Optimization backlog collection failed: ${errorText(err)}`);
		} finally {
			this.loading = false;
		}
	}
}

/** Messages the Optimization section posts (the webview side mirrors these command names). */
export type BacklogWebviewCommand = 'backlogPreview' | 'backlogApply';

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Answer a `backlogPreview`: plan the item, dry-run it, and reply with the (redacted) change set. */
async function handleBacklogPreview(deps: OptimizationBacklogHostDeps, root: string, item: BacklogItem, id: string): Promise<void> {
	try {
		// apply() only plans (reads); the dry run then validates every path and the
		// no-clobber preconditions without writing anything.
		const changeSet = await item.apply();
		const dryRun = await writeChangeSet(changeSet, root, { dryRun: true });
		const promptsIncluded = deps.includePromptContent();
		const payload = promptsIncluded ? changeSet : redactChangeSet(changeSet);
		deps.postMessage({
			command: 'backlogPreviewResult',
			id,
			ok: true,
			promptsIncluded,
			changeSet: payload,
			description: describeChangeSet(payload),
			notes: changeSet.notes,
			dryRun: { applied: dryRun.applied.length, skipped: dryRun.skipped },
		});
	} catch (err) {
		deps.log(`Optimization backlog preview failed for ${id}: ${errorText(err)}`);
		deps.postMessage({ command: 'backlogPreviewResult', id, ok: false, error: errorText(err) });
	}
}

/** Answer a `backlogApply`: plan again from a fresh read, dry-run first, write only when clean. */
async function handleBacklogApply(deps: OptimizationBacklogHostDeps, root: string, item: BacklogItem, id: string): Promise<void> {
	try {
		const changeSet = await item.apply();
		const dryRun = await writeChangeSet(changeSet, root, { dryRun: true });
		if (dryRun.skipped.length > 0) {
			// All-or-nothing per item: one change failing its precondition refuses the write.
			deps.log(`Optimization backlog apply refused for ${id}: ${dryRun.skipped.join('; ')}`);
			deps.postMessage({ command: 'backlogApplied', id, ok: false, applied: [], skipped: dryRun.skipped, notes: changeSet.notes });
			return;
		}
		const result = await writeChangeSet(changeSet, root, { dryRun: false });
		deps.postMessage({
			command: 'backlogApplied',
			id,
			ok: result.skipped.length === 0,
			applied: result.applied.map(c => ({ action: c.action, path: c.path, ...(c.renameTo ? { renameTo: c.renameTo } : {}) })),
			skipped: result.skipped,
			notes: changeSet.notes,
		});
		deps.log(`Optimization backlog applied ${id}: ${result.applied.length} change(s) written, ${result.skipped.length} skipped`);
		deps.refreshAnalysis();
	} catch (err) {
		deps.log(`Optimization backlog apply failed for ${id}: ${errorText(err)}`);
		deps.postMessage({ command: 'backlogApplied', id, ok: false, applied: [], skipped: [errorText(err)] });
	}
}

/**
 * Answer one `backlogPreview` / `backlogApply` message from the Optimization section.
 * Unknown commands and ids are ignored here — the contract check pins the wiring.
 */
export async function handleBacklogMessage(deps: OptimizationBacklogHostDeps, message: { command?: unknown; id?: unknown }): Promise<void> {
	const command = typeof message?.command === 'string' ? message.command : '';
	const id = typeof message?.id === 'string' ? message.id : '';
	if ((command !== 'backlogPreview' && command !== 'backlogApply') || !id) { return; }
	// Re-collect on every message: the item list is rebuilt from the current stats, so a
	// button rendered from a stale payload cannot apply an item that no longer exists.
	const collected = await collectExtensionBacklog(deps);
	const item = collected?.items.find(i => i.id === id);
	if (!collected || !item) {
		deps.postMessage({
			command: command === 'backlogApply' ? 'backlogApplied' : 'backlogPreviewResult',
			id,
			ok: false,
			error: 'not-found',
		});
		return;
	}
	if (command === 'backlogPreview') {
		await handleBacklogPreview(deps, collected.workspaceRoot, item, id);
	} else {
		await handleBacklogApply(deps, collected.workspaceRoot, item, id);
	}
}
