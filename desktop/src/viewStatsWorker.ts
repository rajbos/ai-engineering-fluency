/**
 * Entry point of the Electron `utilityProcess` that walks every session file for the Chart and
 * Efficiency views (see viewStatsProtocol.ts), so that parsing thousands of sessions never runs on
 * the desktop app's main process.
 *
 * It starts from the session cache the main process just saved, writes the enriched sessions back
 * when done (the parent reloads the file), and restores the parent's Copilot CLI OTel index
 * snapshot read-only: the parent owns that file, and this process must not race it.
 */
import { calculateViewStats, loadCache, saveCache } from '../../cli/src/helpers';
import { setCopilotCliOtelSnapshotPath } from '../../src/copilotCliOtel';
import type { ViewStatsRequest, ViewStatsResponse } from './viewStatsProtocol';

function reply(message: ViewStatsResponse): void {
    process.parentPort.postMessage(message);
}

async function run(request: ViewStatsRequest): Promise<void> {
    try {
        if (request.otelSnapshotPath) {
            setCopilotCliOtelSnapshotPath(request.otelSnapshotPath, { seedFrom: request.otelSeedPaths, readOnly: true });
        }
        loadCache();
        const result = await calculateViewStats(request.files, false);
        saveCache();
        reply({ type: 'done', result });
    } catch (err) {
        reply({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    }
}

let started = false;
process.parentPort.on('message', (event) => {
    const request = event.data as ViewStatsRequest | undefined;
    if (started || request?.type !== 'run' || !Array.isArray(request.files)) { return; }
    started = true;
    void run(request);
});
