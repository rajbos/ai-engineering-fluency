/**
 * The Repository Heatmap job (jobProtocol.ts, `repo-heatmap`): scans the session logs for the
 * files agents touched and folds them into the view's data with the shared collector and builder,
 * exactly like the VS Code extension's panel (`vscode-extension/src/repoHeatmapPanel.ts`).
 *
 * The per-session scan cache is persisted next to the app's other data, owner-only because it holds
 * repository paths (DA-01). It is an optimisation only: a missing or unreadable cache means one
 * full re-scan. Everything shown is derived locally and is never uploaded.
 *
 * Free of Electron imports so it is unit-testable; jobWorker.ts supplies the real ecosystems.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CODE_NAV_TOOLS, detectCodeNavTools } from '../../src/codeNavTools';
import {
    deserializeRepoHeatmapCache,
    scanRepoHeatmapSessions,
    serializeRepoHeatmapCache,
    type RepoHeatmapCollectDeps,
    type RepoHeatmapScanCache,
} from '../../src/repoHeatmapCollector';
import { buildRepoHeatmapViewData, type RepoHeatmapViewData } from '../../src/repoHeatmapViewBuilder';
import { mkdirPrivate, writePrivateTempFile } from '../../src/utils/privateFs';

/** File name of the persisted scan cache, inside the app's userData folder. */
export const REPO_HEATMAP_CACHE_FILE = 'repo-heatmap-cache.json';

export interface RepoHeatmapJobDeps {
    collect: RepoHeatmapCollectDeps;
    /** The user's home folder, where lookup tools set up for the user are found. */
    homeDir: string;
    warn(message: string): void;
    now?: () => Date;
}

async function loadCache(cachePath: string | undefined): Promise<RepoHeatmapScanCache> {
    if (!cachePath) { return new Map(); }
    try { return deserializeRepoHeatmapCache(await fs.promises.readFile(cachePath, 'utf8')); }
    catch { return new Map(); }
}

async function saveCache(cachePath: string | undefined, cache: RepoHeatmapScanCache, warn: (message: string) => void): Promise<void> {
    if (!cachePath) { return; }
    try {
        await mkdirPrivate(path.dirname(cachePath));
        // Written to a temp file and renamed over the cache, so a crash never leaves half a file.
        const temp = `${cachePath}.${process.pid}.tmp`;
        await writePrivateTempFile(temp, serializeRepoHeatmapCache(cache));
        await fs.promises.rename(temp, cachePath);
    } catch (error) {
        warn(`Repository heatmap: could not write its cache: ${String(error)}`);
    }
}

/** Lookup tools set up for the user; none when that cannot be read. The desktop has no open workspace folders. */
async function detectTools(homeDir: string, warn: (message: string) => void): Promise<Awaited<ReturnType<typeof detectCodeNavTools>>> {
    try { return await detectCodeNavTools(homeDir, []); }
    catch (error) {
        warn(`Repository heatmap: could not check for code lookup tools: ${String(error)}`);
        return [];
    }
}

/** Scans `files` (an unchanged file is not re-read) and returns the Repository Heatmap's data. */
export async function runRepoHeatmapJob(files: string[], cachePath: string | undefined, deps: RepoHeatmapJobDeps): Promise<RepoHeatmapViewData> {
    const cache = await loadCache(cachePath);
    const sessions = await scanRepoHeatmapSessions(deps.collect, files, cache, {
        onError: (file, error) => deps.warn(`Repository heatmap: could not read ${path.basename(file)}: ${String(error)}`),
    });
    const data = buildRepoHeatmapViewData(sessions, deps.now?.() ?? new Date());
    data.codeNavTools = { detected: await detectTools(deps.homeDir, deps.warn), suggested: CODE_NAV_TOOLS };
    await saveCache(cachePath, cache, deps.warn);
    return data;
}
