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
import { findWebviewLocalPathProblem } from '../../src/webviewLocalPath';

// The path shape check lives in the editor-neutral src/ so the desktop app's IPC handlers share it.
export { findWebviewLocalPathProblem };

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
