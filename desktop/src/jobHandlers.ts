/**
 * Dispatch from a job request to the work it names, with the work injected so the dispatch is
 * unit-testable without loading the CLI's parsers. jobWorker.ts supplies the real handlers.
 */
import { isJobName, type JobName, type JobRequest, type JobResults } from './jobProtocol';

export type JobHandlers = { [N in JobName]: (files: string[], request: JobRequest) => Promise<JobResults[N]> };

/** Runs the job `request` names. Rejects for an unknown job instead of silently doing nothing. */
export async function runJob(request: JobRequest, handlers: JobHandlers): Promise<JobResults[JobName]> {
    if (!isJobName(request.job)) { throw new Error(`Unknown job "${String(request.job)}"`); }
    return handlers[request.job](request.files, request);
}
