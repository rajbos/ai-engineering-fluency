/**
 * The per-user data folder shared by the CLI, the desktop app and the omp segment:
 * `~/.ai-engineering-fluency/`. Every host takes the folder name from here.
 *
 * Before the product rename the folder was `~/.copilot-token-tracker/`. Users already have data
 * there (budgets in `cli-config.json`, parse caches, the search index). The CLI, the folder's only
 * writer (the desktop app writes through the CLI's code), copies those files across on first use:
 * see `getSettingsDir` / `getCacheDir` in `cli/src/dataDir.ts`. That copy is synchronous, so it lives in the
 * CLI rather than here, where blocking calls are kept off the VS Code extension host.
 *
 * The cross-host parse lock deliberately stays in the legacy folder (`getMachineLockDir` in
 * `machineParseLock.ts`): hosts on older versions only look there, and a lock they cannot see
 * does not serialize anything. See docs/adr/CROSS-HOST-PARSE-COORDINATION.md.
 */
import * as os from 'os';
import * as path from 'path';

/** Folder name under the home directory. */
export const DATA_DIR_NAME = '.ai-engineering-fluency';
/** Folder name used before the product rename. Read for migration, and for the parse lock. */
export const LEGACY_DATA_DIR_NAME = '.copilot-token-tracker';
/** The user's own settings: cannot be rebuilt, so they are migrated even when caching is off. */
export const DATA_DIR_SETTINGS_FILES: readonly string[] = ['cli-config.json'];

/**
 * Migration runs per group, each with its own completion marker in the new folder:
 * `settings` (files the user cannot rebuild) and `caches` (parse cache, search index, segment
 * cache). A marker stops a file the user later deletes from being copied back from the stale
 * legacy folder.
 */
export type DataDirGroup = 'settings' | 'caches';

/** Completion marker for one migration group. */
export function dataDirMigrationMarker(group: DataDirGroup): string {
	return `.migrated-from-copilot-token-tracker.${group}`;
}

/** `~/.ai-engineering-fluency`. Path only: nothing is created or migrated. */
export function getDataDirPath(homeDir: string = os.homedir()): string {
	return path.join(homeDir, DATA_DIR_NAME);
}

/** `~/.copilot-token-tracker`, the pre-rename data folder. */
export function getLegacyDataDir(homeDir: string = os.homedir()): string {
	return path.join(homeDir, LEGACY_DATA_DIR_NAME);
}

/**
 * The migration group of a top-level entry of the legacy folder, or `undefined` when it is never
 * copied: the cross-host `locks/` directory stays where it is, lock and temp files only mean
 * something to the process that wrote them, and dot-files (markers) are bookkeeping.
 */
export function dataDirEntryGroup(name: string): DataDirGroup | undefined {
	if (name === 'locks' || name.startsWith('.') || name.endsWith('.lock') || name.endsWith('.tmp')) { return undefined; }
	return DATA_DIR_SETTINGS_FILES.includes(name) ? 'settings' : 'caches';
}
