/**
 * Gate for background disk probes that start from a path taken out of a session log: a session's
 * `cwd`, a workspace folder, a file path in a tool call, or a `gitdir:` pointer found next to one.
 * See check PA-02 in docs/SECURITY-TESTING.md.
 *
 * Merely `stat`-ing `\\host\share\...` makes Windows open an SMB connection to that host and offer
 * the user's NTLM credentials, so a log (or a prompt-injected tool call that ends up in one) must
 * not be able to point these probes at a network share or a Win32 device path. This is the same
 * shape rule webview and IPC paths get (`webviewLocalPath.ts`: absolute, no `..`, no NUL, no UNC
 * except the WSL hosts, no `\\?\` / `\\.\`). On top of it, a symlink or junction is never followed
 * to a target that fails that rule. Only the link itself is read (`lstat` / `readlink`), so the
 * check does not touch the target it is judging.
 *
 * Not covered: a link in an *ancestor* folder of the path (checking every component would cost an
 * `lstat` each on every probe, and a log cannot create such a link on its own), and links in the
 * synchronous dark-factory scan, which applies the shape rule only (sync `lstat` is barred there).
 *
 * Editor-neutral: no `vscode` or `electron` import.
 */
import * as fs from 'fs';
import * as path from 'path';
import { findWebviewLocalPathProblem } from './webviewLocalPath';

/** Link hops followed before giving up (treated as not local, like `ELOOP`). */
const MAX_LINK_HOPS = 16;

/**
 * True when a probe may touch `candidate`: a string with the local-path shape. Lexical only, no
 * disk access.
 */
export function isLocalProbePath(candidate: unknown, platform: NodeJS.Platform = process.platform): candidate is string {
	return findWebviewLocalPathProblem(candidate, platform) === undefined;
}

/**
 * `readlink` result as a plain path: Windows may report a target with the `\\?\` prefix, which is
 * a local drive (`\\?\C:\x`) or a share (`\\?\UNC\host\share`).
 */
function plainLinkTarget(target: string): string {
	if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(target)) { return `\\\\${target.slice(8)}`; }
	if (/^[\\/]{2}\?[\\/][a-zA-Z]:[\\/]/.test(target)) { return target.slice(4); }
	return target;
}

/**
 * The next hop of a link chain: `target` (as `readlink` reported it) resolved against the link's
 * folder, or `undefined` when it is missing or not a local path.
 */
function nextLocalHop(link: string, target: string | undefined, platform: NodeJS.Platform): string | undefined {
	if (target === undefined) { return undefined; }
	const pathApi = platform === 'win32' ? path.win32 : path.posix;
	const next = pathApi.resolve(pathApi.dirname(link), plainLinkTarget(target));
	return isLocalProbePath(next, platform) ? next : undefined;
}

/** Optional filesystem hooks, for tests. */
export interface LocalProbeFs {
	lstat?: (p: string) => Promise<{ isSymbolicLink(): boolean }>;
	readlink?: (p: string) => Promise<string>;
}

/**
 * True when a probe may touch `candidate`: it has the local-path shape, and when it is a symlink or
 * junction, every hop of the chain does too. Never reads beyond the link entries themselves.
 */
export async function isLocalProbeTarget(candidate: unknown, platform: NodeJS.Platform = process.platform, fsOps: LocalProbeFs = {}): Promise<boolean> {
	if (!isLocalProbePath(candidate, platform)) { return false; }
	const lstat = fsOps.lstat ?? ((p: string) => fs.promises.lstat(p));
	const readlink = fsOps.readlink ?? ((p: string) => fs.promises.readlink(p));
	let current: string | undefined = candidate;
	for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
		// Missing or not a link: nothing further to follow; the caller's own probe finds what is there.
		if (!(await lstat(current).then(s => s.isSymbolicLink(), () => false))) { return true; }
		current = nextLocalHop(current, await readlink(current).then(t => t, () => undefined), platform);
		if (current === undefined) { return false; }
	}
	return false;
}

/**
 * {@link isLocalProbeTarget} for the few callers that cannot wait: two blocking calls per link hop,
 * so only for a path the caller resolves synchronously right after, never per session.
 */
export function isLocalProbeTargetSync(candidate: unknown, platform: NodeJS.Platform = process.platform): boolean {
	if (!isLocalProbePath(candidate, platform)) { return false; }
	let current: string | undefined = candidate;
	for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
		// eslint-disable-next-line no-restricted-properties -- one local link entry; the caller's own blocking lookup of the path follows
		try { if (!fs.lstatSync(current).isSymbolicLink()) { return true; } } catch { return true; }
		let target: string | undefined;
		// eslint-disable-next-line no-restricted-properties -- as above
		try { target = fs.readlinkSync(current); } catch { /* unreadable link: not local */ }
		current = nextLocalHop(current, target, platform);
		if (current === undefined) { return false; }
	}
	return false;
}

/**
 * The folder a `.git` file's `gitdir: <path>` line names, resolved against `repoRoot`, or
 * `undefined` when there is no such line or the target is not a local path.
 */
export function resolveLocalGitdirPointer(repoRoot: string, pointerFileText: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
	const pointer = pointerFileText?.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
	if (!pointer) { return undefined; }
	const pathApi = platform === 'win32' ? path.win32 : path.posix;
	const gitdir = pathApi.resolve(repoRoot, pointer);
	return isLocalProbePath(gitdir, platform) ? gitdir : undefined;
}
