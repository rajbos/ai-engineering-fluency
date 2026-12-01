/**
 * Message protocol and parent-side runner for the Chart/Efficiency view-stats walk, which runs in
 * an Electron `utilityProcess` (viewStatsWorker.ts) so parsing thousands of sessions never blocks
 * the main process. Kept free of Electron imports so the logic is unit-testable with a fake child.
 */
import type { DailyTokenStats } from '../../src/types';
import type { EfficiencySessionInput } from '../../src/efficiencyAnalysis';

/** What the walk produces: the Chart's daily stats and the Efficiency session inputs. */
export interface ViewStatsResult {
    dailyStats: DailyTokenStats[];
    efficiencySessionInputs: EfficiencySessionInput[];
}

/** Parent → child: walk these session files. */
export interface ViewStatsRequest {
    type: 'run';
    files: string[];
    /** The parent's Copilot CLI OTel index snapshot, restored read-only so the child does not rebuild the index. */
    otelSnapshotPath?: string;
    otelSeedPaths?: string[];
}

/** Child → parent. */
export type ViewStatsResponse =
    | { type: 'done'; result: ViewStatsResult }
    | { type: 'error'; message: string };

/** The part of Electron's `UtilityProcess` the runner uses. */
export interface ViewStatsChild {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (message: unknown) => void): unknown;
    on(event: 'exit', listener: (code: number) => void): unknown;
    kill(): boolean;
}

/** Thrown (as a rejection) when the walk was cancelled because its data was replaced or the app is quitting. */
export class ViewStatsCancelledError extends Error {
    constructor() {
        super('View stats walk cancelled');
        this.name = 'ViewStatsCancelledError';
    }
}

export interface ViewStatsWalk {
    promise: Promise<ViewStatsResult>;
    /** Stops the walk: kills the child and rejects with {@link ViewStatsCancelledError}. A no-op once settled. */
    cancel(): void;
}

function isResponse(message: unknown): message is ViewStatsResponse {
    if (typeof message !== 'object' || message === null) { return false; }
    const { type } = message as { type?: unknown };
    return type === 'done' || type === 'error';
}

/**
 * Starts the walk in a freshly forked child. The promise settles exactly once: with the child's
 * result, with its reported error, with an error if the child exits (or cannot be started) first,
 * or with {@link ViewStatsCancelledError} after {@link ViewStatsWalk.cancel}. The child is always
 * killed once the walk has settled.
 */
export function startViewStatsWalk(fork: () => ViewStatsChild, request: ViewStatsRequest): ViewStatsWalk {
    let settled = false;
    let child: ViewStatsChild | undefined;
    let resolveWalk!: (result: ViewStatsResult) => void;
    let rejectWalk!: (error: Error) => void;
    const promise = new Promise<ViewStatsResult>((resolve, reject) => { resolveWalk = resolve; rejectWalk = reject; });

    const finish = (action: () => void): void => {
        if (settled) { return; }
        settled = true;
        try { child?.kill(); } catch { /* already gone */ }
        action();
    };
    const fail = (err: unknown): void => finish(() => rejectWalk(err instanceof Error ? err : new Error(String(err))));

    try {
        child = fork();
        child.on('message', (message) => {
            if (!isResponse(message)) { return; }
            if (message.type === 'done') { finish(() => resolveWalk(message.result)); }
            else { fail(new Error(message.message)); }
        });
        child.on('exit', (code) => fail(new Error(`View stats process exited with code ${code} before finishing`)));
        child.postMessage(request);
    } catch (err) {
        fail(err);
    }

    return { promise, cancel: () => finish(() => rejectWalk(new ViewStatsCancelledError())) };
}
