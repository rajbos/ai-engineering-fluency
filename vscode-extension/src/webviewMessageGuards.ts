/**
 * Argument checks for webview `postMessage` commands that reach a privileged host action
 * (opening or revealing a local path, writing extension global state). See check WV-02 in
 * docs/SECURITY-TESTING.md.
 *
 * A webview renders untrusted text from session logs, so the host treats every message field as
 * attacker-chosen: a page that is compromised (or just buggy) must not be able to name an arbitrary
 * network share, device path or global-state key. Session-file paths have their own, stricter
 * allowlist in sessionFilePathGuard.ts. No `vscode` import, so the checks are unit-testable.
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
 * Returns `candidate` when it is an acceptable local path, otherwise logs why it was refused
 * (tagged with `source`, e.g. `openFile`) and returns `undefined`.
 */
export function checkWebviewLocalPath(candidate: unknown, source: string, log: (message: string) => void, platform?: NodeJS.Platform): string | undefined {
	const problem = findWebviewLocalPathProblem(candidate, platform);
	if (problem === undefined) { return candidate as string; }
	const shown = typeof candidate === 'string' ? JSON.stringify(candidate.slice(0, 300)) : typeof candidate;
	log(`⛔ [${source}] Refused webview-supplied path ${shown}: ${problem}`);
	return undefined;
}

/**
 * A workspace folder named by a webview for an action that runs `git` in it or reads it (the
 * repository hygiene analysis), kept only when it has an acceptable local-path shape *and* is one
 * of the folders the host itself listed in that view (`knownPaths`). Those folders come from
 * session logs, so the shape check also refuses a log-derived network share or `..` path; the
 * known-list check stops a page from naming any other folder. See check PA-02.
 */
export function checkKnownWorkspacePath(candidate: unknown, knownPaths: Iterable<string>, source: string, log: (message: string) => void, platform?: NodeJS.Platform): string | undefined {
	const checked = checkWebviewLocalPath(candidate, source, log, platform);
	if (checked === undefined) { return undefined; }
	for (const known of knownPaths) { if (known === checked) { return checked; } }
	log(`⛔ [${source}] Refused webview-supplied workspace ${JSON.stringify(checked.slice(0, 300))}: not a workspace this view listed`);
	return undefined;
}

/** The acceptable paths of a webview-supplied list; a non-array yields an empty list. */
export function checkWebviewLocalPaths(candidates: unknown, source: string, log: (message: string) => void, platform?: NodeJS.Platform): string[] {
	if (!Array.isArray(candidates)) { return []; }
	return candidates
		.map(c => checkWebviewLocalPath(c, source, log, platform))
		.filter((p): p is string => p !== undefined);
}

/**
 * The global-state keys the Diagnostics debug table may set (webview/diagnostics/main.ts renders
 * one row per key). `setDebugCounter`/`setDebugFlag` used to write whatever key the page sent.
 */
export const WEBVIEW_DEBUG_COUNTER_KEYS: readonly string[] = ['extension.openCount', 'extension.unknownMcpOpenCount'];
export const WEBVIEW_DEBUG_FLAG_KEYS: readonly string[] = ['news.fluencyScoreBanner.v1.dismissed', 'news.efficiencyTab.v1.dismissed'];

/** True for a non-negative safe-integer value for one of the known counter keys. */
export function isWebviewDebugCounterUpdate(key: unknown, value: unknown): key is string {
	return typeof key === 'string' && WEBVIEW_DEBUG_COUNTER_KEYS.includes(key)
		&& typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** True for a boolean value for one of the known dismissed-flag keys. */
export function isWebviewDebugFlagUpdate(key: unknown, value: unknown): key is string {
	return typeof key === 'string' && WEBVIEW_DEBUG_FLAG_KEYS.includes(key) && typeof value === 'boolean';
}
