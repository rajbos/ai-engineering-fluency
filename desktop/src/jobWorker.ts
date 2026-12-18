/**
 * Entry point of the Electron `utilityProcess` that runs the desktop app's heavy, whole-history
 * jobs (see jobProtocol.ts): the Chart/Efficiency session walk, Usage Analysis, the
 * customization matrix, Work Items and the Repository Heatmap. Running them here keeps parsing thousands of sessions off the main process.
 *
 * It starts from the session cache the main process just saved, writes the parsed sessions back
 * when done (the parent reloads the file), and restores the parent's Copilot CLI OTel index
 * snapshot read-only: the parent owns that file, and this process must not race it.
 */
import * as os from 'os';
import { buildWorkItemsPayload } from '../../cli/src/commands/payloads';
import { buildCustomizationMatrix, calculateRecentSessionSummaries, calculateUsageAnalysisStats, calculateViewStats, loadCache, saveCache } from '../../cli/src/helpers';
import { getEcosystems } from '../../cli/src/sessionProcessing';
import { withUsageAnalysisViewStats } from '../../cli/src/usageAnalysisView';
import { setCopilotCliOtelSnapshotPath } from '../../src/copilotCliOtel';
import { runJob, type JobHandlers } from './jobHandlers';
import { runRepoHeatmapJob } from './repoHeatmapJob';
import { isJobName, type JobRequest, type JobResponse } from './jobProtocol';

const handlers: JobHandlers = {
    'view-stats': (files) => calculateViewStats(files, false),
    // The CLI's collectors fill customization and curation the way `usage-analysis` does; with no
    // open workspace only user-level skills count as available tools.
    'usage-analysis': async (files) => withUsageAnalysisViewStats(files, await calculateUsageAnalysisStats(files), { workspaceFolderPaths: [] }),
    'customization-matrix': async (files) => ({ value: await buildCustomizationMatrix(files) }),
    // The same shared collector and view builder the CLI's `work-items` command and the extension use.
    'work-items': (files) => buildWorkItemsPayload(files),
    'repo-heatmap': (files, request) => runRepoHeatmapJob(files, request.repoHeatmapCachePath, {
        collect: { ecosystems: getEcosystems() },
        homeDir: os.homedir(),
        warn: (message) => console.warn(`[repo-heatmap] ${message}`),
    }),
    'recent-sessions-last90': (files) => calculateRecentSessionSummaries(files, 'last90'),
};

function reply(message: JobResponse): void {
    process.parentPort.postMessage(message);
}

async function run(request: JobRequest): Promise<void> {
    try {
        if (request.otelSnapshotPath) {
            setCopilotCliOtelSnapshotPath(request.otelSnapshotPath, { seedFrom: request.otelSeedPaths, readOnly: true });
        }
        loadCache();
        const result = await runJob(request, handlers);
        saveCache();
        reply({ type: 'done', result });
    } catch (err) {
        reply({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    }
}

let started = false;
process.parentPort.on('message', (event) => {
    const request = event.data as JobRequest | undefined;
    if (started || request?.type !== 'run' || !isJobName(request.job) || !Array.isArray(request.files)) { return; }
    started = true;
    void run(request);
});
