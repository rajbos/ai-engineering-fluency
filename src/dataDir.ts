/**
 * The per-user data folder shared by the CLI, the desktop app, the omp segment and the
 * cross-host parse lock: `~/.ai-engineering-fluency/`.
 *
 * Before the product rename the folder was `~/.copilot-token-tracker/`. Users already have data
 * there (budgets in `cli-config.json`, parse caches, the search index), so the first time a host
 * resolves the data folder it copies the legacy folder's files into the new one. See
 * {@link migrateLegacyDataDir} for the rules.
 *
 * The cross-host parse lock deliberately stays in the legacy folder (`getMachineLockDir` in
 * `machineParseLock.ts`): hosts on older versions only look there, and a lock they cannot see
 * does not serialize anything. See docs/adr/CROSS-HOST-PARSE-COORDINATION.md.
 */
import * as fs from 'fs';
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
export const MIGRATION_MARKER_FILE = '.migrated-from-copilot-token-tracker';
/**
 * Entries in the legacy folder that are never copied: the cross-host lock directory stays where
 * it is, and lock and temp files only mean something to the process that wrote them.
 */
const NOT_MIGRATED = new Set(['locks']);

export type DataDirMigrationResult =
	| 'no-legacy'      // no legacy folder: nothing to do
	| 'already-done'   // the marker is present
	| 'migrated';      // files were copied (possibly zero, when every one already existed)

/** `~/.copilot-token-tracker`, the pre-rename data folder. */
export function getLegacyDataDir(homeDir: string = os.homedir()): string {
	return path.join(homeDir, LEGACY_DATA_DIR_NAME);
}

const migratedHomes = new Set<string>();

/**
 * `~/.ai-engineering-fluency`. The first call per home directory in a process copies the legacy
 * folder's files over (best effort; it never throws). The folder itself is not created here:
 * writers create it as before.
 */
export function getDataDir(homeDir: string = os.homedir()): string {
	if (!migratedHomes.has(homeDir)) {
		migratedHomes.add(homeDir);
		try { migrateLegacyDataDir(homeDir); } catch { /* best effort: hosts rebuild caches */ }
	}
	return path.join(homeDir, DATA_DIR_NAME);
}

function isMigratable(name: string): boolean {
	return !NOT_MIGRATED.has(name) && !name.endsWith('.lock') && !name.endsWith('.tmp');
}

/**
 * Copy the legacy data folder's top-level files into the new one, once.
 *
 * - Neither folder: nothing happens (`no-legacy`).
 * - Legacy only: the new folder is created (owner-only) and every file is copied.
 * - Both: only files missing from the new folder are copied; a file already there wins, because
 *   a host on the new version wrote it more recently than the legacy copy.
 *
 * Files are copied, not moved: a host on an older version (the VS Code extension next to a newer
 * CLI, say) keeps reading and writing the legacy folder, and must not find its data gone. The
 * marker file then stops later runs from copying again. The `locks/` directory and lock/temp
 * files are never copied.
 */
export function migrateLegacyDataDir(homeDir: string = os.homedir()): DataDirMigrationResult {
	const legacyDir = getLegacyDataDir(homeDir);
	const newDir = path.join(homeDir, DATA_DIR_NAME);
	const marker = path.join(newDir, MIGRATION_MARKER_FILE);
	if (fs.existsSync(marker)) { return 'already-done'; }

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(legacyDir, { withFileTypes: true });
	} catch {
		return 'no-legacy';
	}

	fs.mkdirSync(newDir, { recursive: true, mode: 0o700 });
	for (const entry of entries) {
		if (!entry.isFile() || !isMigratable(entry.name)) { continue; }
		const target = path.join(newDir, entry.name);
		try {
			// COPYFILE_EXCL: never overwrite a file the new version already wrote, even one that
			// appears between a check and the copy.
			fs.copyFileSync(path.join(legacyDir, entry.name), target, fs.constants.COPYFILE_EXCL);
			try { fs.chmodSync(target, 0o600); } catch { /* not supported on every filesystem */ }
		} catch {
			// Already present, or unreadable: keep going; caches are rebuilt on demand.
		}
	}
	fs.writeFileSync(marker, `Copied from ${legacyDir} on ${new Date().toISOString()}\n`, { mode: 0o600 });
	return 'migrated';
}

/** Test hook: forget which home directories were migrated in this process. */
export function resetDataDirMigrationForTests(): void {
	migratedHomes.clear();
}
