/**
 * Shape check for a local path that arrived in a webview message, before any host opens or reveals
 * it, and the allowlist of config files an `openFile` message may open. Shared by the VS Code
 * extension (vscode-extension/src/webviewMessageGuards.ts, check WV-02) and the desktop app's IPC
 * handlers (desktop/src/ipcGuards.ts, check DK-02) in docs/SECURITY-TESTING.md.
 *
 * A webview renders untrusted text from session logs, so a host treats every message field as
 * attacker-chosen: a page that is compromised (or just buggy) must not be able to name a relative
 * path, a network share or a device path. Editor-neutral: no `vscode` or `electron` import.
 */
import * as path from 'path';

const MAX_PATH_LENGTH = 4096;

/**
 * UNC hosts a webview may name. WSL distributions are discovered as `\\wsl$\<distro>\...` and
 * `\\wsl.localhost\<distro>\...` (src/wslDiscovery.ts); any other `\\host\share` path would make
 * Windows connect to that host (and offer the user's NTLM credentials) just to open or reveal it.
 */
const TRUSTED_UNC_HOSTS = new Set(['wsl$', 'wsl.localhost']);

/** Why a webview-supplied local path was refused, or `undefined` when its shape is acceptable. */
export function findWebviewLocalPathProblem(candidate: unknown, platform: NodeJS.Platform = process.platform): string | undefined {
	if (typeof candidate !== 'string' || candidate.length === 0) { return 'not a non-empty string'; }
	if (candidate.length > MAX_PATH_LENGTH) { return 'longer than 4096 characters'; }
	if (candidate.includes('\0')) { return 'contains a NUL character'; }
	const pathApi = platform === 'win32' ? path.win32 : path.posix;
	if (!pathApi.isAbsolute(candidate)) { return 'not an absolute path'; }
	if (candidate.split(/[\\/]/).includes('..')) { return 'contains a ".." segment'; }
	if (platform === 'win32' && /^[\\/]{2}/.test(candidate)) {
		const host = candidate.slice(2).split(/[\\/]/, 1)[0].toLowerCase();
		if (host === '?' || host === '.') { return 'a Win32 device or extended-length path'; }
		if (!TRUSTED_UNC_HOSTS.has(host)) { return 'a network (UNC) path'; }
	}
	return undefined;
}

/**
 * Every absolute path listed under a `configFiles` key anywhere in `value` (the Usage Analysis
 * stats the host computed: the MCP config and skill files its tool-curation tables link to).
 * These are the only files the `openFile` / `openFileFromList` messages may open.
 */
export function collectConfigFilePaths(value: unknown): Set<string> {
	const found = new Set<string>();
	const seen = new Set<object>();
	const visit = (node: unknown, depth: number): void => {
		if (typeof node !== 'object' || node === null || depth > 12 || seen.has(node)) { return; }
		seen.add(node);
		if (Array.isArray(node)) {
			for (const item of node) { visit(item, depth + 1); }
			return;
		}
		for (const [key, child] of Object.entries(node)) {
			if (key === 'configFiles' && Array.isArray(child)) {
				addNonEmptyStrings(found, child);
			} else {
				visit(child, depth + 1);
			}
		}
	};
	visit(value, 0);
	return found;
}

function addNonEmptyStrings(target: Set<string>, values: unknown[]): void {
	for (const value of values) {
		if (typeof value === 'string' && value) { target.add(value); }
	}
}

function comparablePath(filePath: string, platform: NodeJS.Platform): string {
	if (platform !== 'win32') { return path.posix.normalize(filePath); }
	return path.win32.normalize(filePath).toLowerCase();
}

/**
 * Why a webview-supplied `openFile` path was refused, or `undefined` when it may be opened: it must
 * pass the local-path shape check and be one of the files the host discovered itself
 * (`allowed`, from {@link collectConfigFilePaths}).
 */
export function findOpenFilePathProblem(candidate: unknown, allowed: Iterable<string>, platform: NodeJS.Platform = process.platform): string | undefined {
	const problem = findWebviewLocalPathProblem(candidate, platform);
	if (problem !== undefined) { return problem; }
	const wanted = comparablePath(candidate as string, platform);
	for (const file of allowed) {
		if (comparablePath(file, platform) === wanted) { return undefined; }
	}
	return 'not a file the app discovered';
}
