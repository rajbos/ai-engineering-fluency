/**
 * Shape check for a local path that arrived in a webview message, before any host opens or reveals
 * it. Shared by the VS Code extension (vscode-extension/src/webviewMessageGuards.ts, check WV-02)
 * and the desktop app's IPC handlers (desktop/src/ipcGuards.ts, check DK-02) in
 * docs/SECURITY-TESTING.md.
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
