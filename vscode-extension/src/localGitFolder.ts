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
import { isLocalProbeTarget, resolveLocalGitdirPointer } from '../../src/localProbePath';

/** Enough for `gitdir: ` plus the longest path the local-path check accepts. */
const MAX_POINTER_BYTES = 8192;

/** The text of a `.git` pointer file, or undefined when `dotGit` is missing or a directory. */
async function readPointerFile(dotGit: string): Promise<string | undefined> {
	try {
		if (!(await fs.promises.stat(dotGit)).isFile()) { return undefined; }
		const handle = await fs.promises.open(dotGit, 'r');
		try {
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
 * True when `git` may run in `folder`: the folder is local, and so is every `.git` that git could
 * pick up while searching from it towards the root. A missing folder passes; git then just fails.
 */
export async function isLocalGitFolder(folder: string): Promise<boolean> {
	if (!(await isLocalProbeTarget(folder))) { return false; }
	for (let dir = folder; ; dir = path.dirname(dir)) {
		if (!(await isLocalDotGit(dir))) { return false; }
		if (path.dirname(dir) === dir) { return true; }
	}
}
