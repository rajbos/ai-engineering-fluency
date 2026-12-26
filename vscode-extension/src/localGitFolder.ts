/**
 * Gate for running `git` in a folder that came from a session log or a disk scan (PA-02).
 *
 * `git` follows a `.git` file's `gitdir:` pointer by itself, so a local folder is not enough: a
 * pointer (or a linked `.git`) into a network share would make Windows connect to that host and
 * offer the user's NTLM credentials. Paths *inside* a git directory (`commondir`, alternates,
 * config includes) are not inspected.
 */
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { isLocalProbePath, isLocalProbeTarget, resolveLocalGitdirPointer } from '../../src/localProbePath';

/** Enough for `gitdir: ` plus the longest path the local-path check accepts. */
const MAX_POINTER_BYTES = 8192;

/** Opening a FIFO without this waits for a writer. Windows has no such flag. */
const OPEN_POINTER_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

/**
 * The text of a `.git` pointer file, or undefined when `dotGit` is not a readable file. It is opened
 * first and judged through the handle, so it cannot be swapped between the check and the read.
 * `.git` is usually a directory: the handle says so, or the open fails, and neither is a pointer.
 */
async function readPointerFile(dotGit: string): Promise<string | undefined> {
	try {
		const handle = await fs.promises.open(dotGit, OPEN_POINTER_FLAGS);
		try {
			if (!(await handle.stat()).isFile()) { return undefined; }
			const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_POINTER_BYTES), 0, MAX_POINTER_BYTES, 0);
			return buffer.toString('utf8', 0, bytesRead);
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

/** Whether `dotGit` is absent, a local directory, or a pointer file naming a local git directory. */
async function isLocalDotGit(folder: string): Promise<boolean> {
	const dotGit = path.join(folder, '.git');
	if (!(await isLocalProbeTarget(dotGit))) { return false; }
	const pointer = await readPointerFile(dotGit);
	return pointer === undefined || isLocalProbeTarget(resolveLocalGitdirPointer(folder, pointer));
}

/**
 * `folder` with its links resolved, or `folder` itself when it is missing. Not `realpath.native`,
 * which turns a mapped network drive the user set up (`Z:\repo`) into its share path.
 */
async function physicalFolder(folder: string): Promise<string> {
	try { return await promisify(fs.realpath)(folder); } catch { return folder; }
}

/**
 * True when `git` may run in `folder`: the folder is local, and so is every `.git` that git could
 * pick up while searching from it towards the root. Git searches the parents of the folder a
 * link leads to, not those of the link. A missing folder passes; git then just fails.
 */
export async function isLocalGitFolder(folder: string): Promise<boolean> {
	if (!(await isLocalProbeTarget(folder))) { return false; }
	const start = await physicalFolder(folder);
	if (!isLocalProbePath(start)) { return false; }
	for (let dir = start; ; dir = path.dirname(dir)) {
		if (!(await isLocalDotGit(dir))) { return false; }
		if (path.dirname(dir) === dir) { return true; }
	}
}
