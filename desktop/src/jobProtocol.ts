/**
 * Message protocol and parent-side runner for the desktop app's heavy, whole-history jobs, which
 * run in an Electron `utilityProcess` (jobWorker.ts) so that parsing thousands of sessions never
 * blocks the main process. Kept free of Electron imports so the logic is unit-testable with a fake
 * child.
 *
 * Jobs run one at a time through {@link createJobQueue}: every job loads and saves the shared
 * session cache file, and two children saving it at once would drop each other's entries.
 */
import type { DailyTokenStats, TodaySessionSummary, UsageAnalysisStats, WorkspaceCustomizationMatrix } from '../../src/types';
import type { EfficiencySessionInput } from '../../src/efficiencyAnalysis';
import type { WorkItemsViewData } from '../../src/workItemsViewBuilder';
import type { RepoHeatmapViewData } from '../../src/repoHeatmapViewBuilder';

/** What the view-stats job produces: the Chart's daily stats and the Efficiency session inputs. */
export interface ViewStatsResult {
    dailyStats: DailyTokenStats[];
    efficiencySessionInputs: EfficiencySessionInput[];
}

/** The jobs the worker knows, with what each produces. */
export interface JobResults {
    'view-stats': ViewStatsResult;
    'usage-analysis': UsageAnalysisStats;
    /** Wrapped, because "no recent workspaces" is a valid (undefined) matrix. */
    'customization-matrix': { value: WorkspaceCustomizationMatrix | undefined };
    /** The Work Items view's data: recent sessions grouped into pull requests, issues and branches. */
    'work-items': WorkItemsViewData;
    /** The Repository Heatmap's data: which files agents touched, per repository. */
    'repo-heatmap': RepoHeatmapViewData;
    /** Usage Analysis Recent Sessions rows for the last 90 days, a look-back the usage-analysis job does not bucket. */
    'recent-sessions-last90': TodaySessionSummary[];
}

export type JobName = keyof JobResults;

export const JOB_NAMES: readonly JobName[] = ['view-stats', 'usage-analysis', 'customization-matrix', 'work-items', 'repo-heatmap', 'recent-sessions-last90'];

export function isJobName(value: unknown): value is JobName {
    return typeof value === 'string' && (JOB_NAMES as readonly string[]).includes(value);
}

/** Parent → child: run this job over these session files. */
export interface JobRequest<N extends JobName = JobName> {
    type: 'run';
    job: N;
    files: string[];
    /** The parent's Copilot CLI OTel index snapshot, restored read-only so the child does not rebuild the index. */
    otelSnapshotPath?: string;
    otelSeedPaths?: string[];
    /** Where the `repo-heatmap` job keeps its per-session scan cache (owner-only); in memory only when absent. */
    repoHeatmapCachePath?: string;
}

/** Child → parent. */
export type JobResponse =
    | { type: 'done'; result: unknown }
    | { type: 'error'; message: string };

/** The part of Electron's `UtilityProcess` the runner uses. */
export interface JobChild {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (message: unknown) => void): unknown;
    on(event: 'exit', listener: (code: number) => void): unknown;
    kill(): boolean;
}

/** Thrown (as a rejection) when a job was cancelled because its data was replaced or the app is quitting. */
export class JobCancelledError extends Error {
    constructor() {
        super('Job cancelled');
        this.name = 'JobCancelledError';
    }
}

export interface JobHandle<T> {
    promise: Promise<T>;
    /** Stops the job: kills its child (or drops it from the queue) and rejects with {@link JobCancelledError}. A no-op once settled. */
    cancel(): void;
}

function isResponse(message: unknown): message is JobResponse {
    if (typeof message !== 'object' || message === null) { return false; }
    const { type } = message as { type?: unknown };
    return type === 'done' || type === 'error';
}

/**
 * Starts the job in a freshly forked child. The promise settles exactly once: with the child's
 * result, with its reported error, with an error if the child exits (or cannot be started) first,
 * or with {@link JobCancelledError} after {@link JobHandle.cancel}. The child is always killed
 * once the job has settled.
 */
export function startJob<N extends JobName>(fork: () => JobChild, request: JobRequest<N>): JobHandle<JobResults[N]> {
    let settled = false;
    let child: JobChild | undefined;
    let resolveJob!: (result: JobResults[N]) => void;
    let rejectJob!: (error: Error) => void;
    const promise = new Promise<JobResults[N]>((resolve, reject) => { resolveJob = resolve; rejectJob = reject; });

    const finish = (action: () => void): void => {
        if (settled) { return; }
        settled = true;
        try { child?.kill(); } catch { /* already gone */ }
        action();
    };
    const fail = (err: unknown): void => finish(() => rejectJob(err instanceof Error ? err : new Error(String(err))));

    try {
        child = fork();
        child.on('message', (message) => {
            if (!isResponse(message)) { return; }
            if (message.type === 'done') { finish(() => resolveJob(message.result as JobResults[N])); }
            else { fail(new Error(message.message)); }
        });
        child.on('exit', (code) => fail(new Error(`Job "${request.job}" process exited with code ${code} before finishing`)));
        child.postMessage(request);
    } catch (err) {
        fail(err);
    }

    return { promise, cancel: () => finish(() => rejectJob(new JobCancelledError())) };
}

export interface JobQueueHooks {
    /** Called right before a job's child is forked (the parent saves the session cache for it to start from). */
    beforeStart?: () => void;
    /** Called after a started job settled, whether it succeeded, failed or was cancelled (the parent reloads the session cache). */
    afterFinish?: () => void;
}

export interface JobQueue {
    run<N extends JobName>(request: JobRequest<N>): JobHandle<JobResults[N]>;
    /** Cancels every queued and running job. */
    cancelAll(): void;
}

/**
 * Runs jobs strictly one after another, each in its own child. A job cancelled while still queued
 * rejects at once and never forks; the queue moves on to the next one when its predecessor settles.
 */
export function createJobQueue(fork: () => JobChild, hooks: JobQueueHooks = {}): JobQueue {
    let tail: Promise<void> = Promise.resolve();
    const live = new Set<JobHandle<unknown>>();

    function run<N extends JobName>(request: JobRequest<N>): JobHandle<JobResults[N]> {
        let cancelled = false;
        let started: JobHandle<JobResults[N]> | undefined;
        let rejectQueued!: (error: Error) => void;
        let release!: () => void;
        const previous = tail;
        tail = new Promise<void>((resolve) => { release = resolve; });

        const promise = new Promise<JobResults[N]>((resolve, reject) => {
            rejectQueued = reject;
            void previous.then(() => {
                if (cancelled) { release(); return; }
                try { hooks.beforeStart?.(); } catch { /* best effort: the child then starts from the last saved cache */ }
                started = startJob(fork, request);
                started.promise.then(resolve, reject).finally(() => {
                    try { hooks.afterFinish?.(); } catch { /* best effort */ }
                    release();
                });
            });
        });

        const handle: JobHandle<JobResults[N]> = {
            promise,
            cancel: () => {
                if (cancelled) { return; }
                cancelled = true;
                if (started) { started.cancel(); } else { rejectQueued(new JobCancelledError()); }
            },
        };
        live.add(handle);
        const forget = (): void => { live.delete(handle); };
        promise.then(forget, forget);
        return handle;
    }

    return { run, cancelAll: () => { for (const handle of [...live]) { handle.cancel(); } } };
}
