/**
 * Owner-only file helpers for local caches and config (security check DA-01).
 *
 * Caches such as the session search index, the shared session-cache snapshot and the CLI cache
 * hold prompt text, session titles, workspace paths and repository names; the CLI config keeps
 * keys it does not know, which can include a hand-written webhook URL (a secret). Written with Node's defaults they land as `0o644` under
 * a typical `022` umask: readable by every other account on a shared POSIX machine. These helpers
 * create such files `0o600` and the directories this code creates `0o700`.
 *
 * Windows has no POSIX mode bits (files inherit the profile directory's ACL, which is already
 * per-user), so the chmod steps are skipped there. Existing directories are never re-moded: the
 * parent may be a shared location owned by the editor (for example VS Code's `globalStorage`).
 *
 * Editor-neutral and asynchronous (blocking calls are linted out of `src/`); the CLI's synchronous
 * twins live in `cli/src/privateFsSync.ts` and share these modes.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** Mode for files that hold session content, paths or secrets: owner read/write only. */
export const PRIVATE_FILE_MODE = 0o600;
/** Mode for directories this code creates to hold such files: owner only. */
export const PRIVATE_DIR_MODE = 0o700;

/** True where POSIX mode bits apply. `platform` is injectable for tests. */
export function hasPosixModes(platform: NodeJS.Platform = process.platform): boolean {
	return platform !== 'win32';
}

/** Create `dir` (and missing parents) owner-only; directories that already exist keep their mode. */
export async function mkdirPrivate(dir: string): Promise<void> {
	await fs.promises.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/**
 * Narrow an existing file to `0o600`. Needed on top of `writeFile`'s `mode` option because that
 * only applies when the file is created: a leftover temp file from a crashed run keeps its old mode.
 */
export async function restrictFileToOwner(filePath: string): Promise<void> {
	if (hasPosixModes()) { await fs.promises.chmod(filePath, PRIVATE_FILE_MODE); }
}

/**
 * Write `content` to `tempPath` owner-only, ready to be renamed over the real file. The rename
 * keeps the temp file's mode, so the published file is `0o600` too, even when it replaces an
 * older world-readable one.
 */
export async function writePrivateTempFile(tempPath: string, content: string): Promise<void> {
	await fs.promises.writeFile(tempPath, content, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
	await restrictFileToOwner(tempPath);
}

/** Write `content` to `filePath` owner-only and in one step, so another process never reads half of it. */
export async function replacePrivateFile(filePath: string, content: string): Promise<void> {
	await mkdirPrivate(path.dirname(filePath));
	const temporary = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
	try {
		await writePrivateTempFile(temporary, content);
		await fs.promises.rename(temporary, filePath);
	} catch (error) {
		await fs.promises.rm(temporary, { force: true });
		throw error;
	}
}
