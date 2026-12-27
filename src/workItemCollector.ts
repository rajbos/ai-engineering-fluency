/**
 * Node-side gathering for work items: turns what a host already knows about a session (its
 * cached title, repository, activity and tokens) plus what the adapters record about its git
 * branch and pull requests into a {@link SessionWorkSignals}. Shared by every host, so the CLI,
 * the extension and the desktop app group the same sessions. The pure grouping lives in
 * `workItems.ts`.
 *
 * Nothing here is cached: branch and pull-request data is read through the adapters on each
 * call (one `getMeta()` per adapter session, one small `workspace.yaml` read per Copilot CLI
 * log), so hosts should pass the sessions of the window they show, not all of history.
 */
import type { IEcosystemAdapter } from './ecosystemAdapter';
import { repositoryIdentity } from './workspaceGrouping';
import { buildWorkItems, extractWorkRefsFromText, type SessionWorkSignals, type WorkItemOptions, type WorkItemReport, type WorkRef } from './workItems';

/** What the host already has for a session, typically from its session cache. */
export interface WorkItemSessionInput {
	sessionFile: string;
	/** Friendly editor name. */
	editor: string;
	title?: string;
	/** Git remote or `owner/name`; the adapter's recorded repository fills in when absent. */
	repository?: string;
	firstInteraction?: string | null;
	lastInteraction?: string | null;
	tokens?: number;
	interactions?: number;
	/** Optional per-session cost/fluency signals, forwarded to the grouping (see workItems.ts). */
	costUsd?: number;
	copilotCredits?: number;
	corrections?: number;
}

interface AdapterSignals {
	branches?: string[];
	workRefs?: WorkRef[];
	repository?: string;
	title?: string;
}

/** Branches, references and repository the adapters know for a session; `{}` when none do. */
async function readAdapterSignals(ecosystems: readonly IEcosystemAdapter[], sessionFile: string): Promise<AdapterSignals> {
	const owner = ecosystems.find(e => e.handles(sessionFile));
	if (owner) {
		try {
			const meta = await owner.getMeta(sessionFile);
			return { branches: meta.branches, workRefs: meta.workRefs, repository: meta.repository, title: meta.title };
		} catch {
			return {};
		}
	}
	for (const eco of ecosystems) {
		if (typeof eco.getWorkSignalsForDiscoveredPath !== 'function') { continue; }
		try {
			const found = await eco.getWorkSignalsForDiscoveredPath(sessionFile);
			if (found) { return found; }
		} catch { /* adapter failed; try the next */ }
	}
	return {};
}

/**
 * `resolved` when it names a repository, else the one the session itself recorded. The host
 * resolves a remote from the session's folder, which finds nothing once a worktree or clone has
 * been deleted; Copilot CLI wrote the repository down when the session started.
 */
export async function repositoryOrRecorded(resolved: string | undefined, ecosystems: readonly IEcosystemAdapter[], sessionFile: string): Promise<string | undefined> {
	return repositoryIdentity(resolved) ? resolved : (await readAdapterSignals(ecosystems, sessionFile)).repository;
}

/**
 * One session's work signals. References come from the adapter (e.g. Claude Code `pr-link`
 * events) and from the session title, the one piece of user-written text every host has;
 * bare `#123` in it is read against the session's own repository.
 */
export async function collectSessionWorkSignals(ecosystems: readonly IEcosystemAdapter[], input: WorkItemSessionInput): Promise<SessionWorkSignals> {
	const adapter = await readAdapterSignals(ecosystems, input.sessionFile);
	const repository = input.repository || adapter.repository || undefined;
	const title = input.title || adapter.title || undefined;
	const refs = [...(adapter.workRefs ?? []), ...(title ? extractWorkRefsFromText(title, repository) : [])];
	return {
		sessionFile: input.sessionFile,
		editor: input.editor,
		...optional({ title, repository, branches: adapter.branches?.length ? adapter.branches : undefined, refs: refs.length > 0 ? refs : undefined }),
		...activityOf(input),
		...optional({ costUsd: input.costUsd, copilotCredits: input.copilotCredits, corrections: input.corrections }),
	};
}

/** The entries of `fields` that have a value. */
function optional<T extends object>(fields: T): Partial<T> {
	return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>;
}

function activityOf(input: WorkItemSessionInput): Required<Pick<SessionWorkSignals, 'firstInteraction' | 'lastInteraction' | 'tokens' | 'interactions'>> {
	return {
		firstInteraction: input.firstInteraction ?? null,
		lastInteraction: input.lastInteraction ?? null,
		tokens: input.tokens ?? 0,
		interactions: input.interactions ?? 0,
	};
}

/** Sessions read at once: adapter reads are file or SQLite I/O, so a small pool is enough. */
const COLLECT_CONCURRENCY = 8;

/** Collect every session's signals and group them into work items. */
export async function collectWorkItemReport(
	ecosystems: readonly IEcosystemAdapter[], inputs: readonly WorkItemSessionInput[], options: WorkItemOptions = {},
): Promise<WorkItemReport> {
	const signals: SessionWorkSignals[] = new Array(inputs.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < inputs.length) {
			const index = next++;
			signals[index] = await collectSessionWorkSignals(ecosystems, inputs[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(COLLECT_CONCURRENCY, inputs.length) }, worker));
	return buildWorkItems(signals, options);
}
