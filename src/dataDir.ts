/**
 * The per-user data folder shared by the CLI, the desktop app and the omp segment:
 * `~/.ai-engineering-fluency/`. Every host takes the folder name from here.
 *
 * Before the product rename the folder was `~/.copilot-token-tracker/`. Users already have data
 * there (budgets in `cli-config.json`, parse caches, the search index). The CLI, the folder's only
 * writer (the desktop app writes through the CLI's code), copies those files across on first use:
 * see `migrateLegacyDataDir` in `cli/src/dataDir.ts`. That copy is synchronous, so it lives in the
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
/**
 * Written into the new folder once the legacy files have been copied, so a file the user later
 * deletes from the new folder is not copied back from the stale legacy one.
 */
export const DATA_DIR_MIGRATION_MARKER = '.migrated-from-copilot-token-tracker';

/** `~/.ai-engineering-fluency`. Path only: nothing is created or migrated. */
export function getDataDirPath(homeDir: string = os.homedir()): string {
	return path.join(homeDir, DATA_DIR_NAME);
}

/** `~/.copilot-token-tracker`, the pre-rename data folder. */
export function getLegacyDataDir(homeDir: string = os.homedir()): string {
	return path.join(homeDir, LEGACY_DATA_DIR_NAME);
}

/**
 * Whether a top-level entry of the legacy folder is copied into the new one. The cross-host
 * `locks/` directory stays where it is, and lock and temp files only mean something to the
 * process that wrote them.
 */
export function isMigratedDataDirEntry(name: string): boolean {
	return name !== 'locks' && name !== DATA_DIR_MIGRATION_MARKER && !name.endsWith('.lock') && !name.endsWith('.tmp');
}
