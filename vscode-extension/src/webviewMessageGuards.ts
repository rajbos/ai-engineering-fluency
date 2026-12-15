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
import { collectConfigFilePaths, findOpenFilePathProblem, findWebviewLocalPathProblem } from '../../src/webviewLocalPath';
import { FEATURE_VIEW_IDS, type FeatureViewId } from './whatsNew/catalog';

// The path checks live in the editor-neutral src/ so the desktop app's IPC handlers share them.
export { collectConfigFilePaths, findWebviewLocalPathProblem };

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

/**
 * Returns `candidate` when it is one of the config/skill files the host discovered for Usage
 * Analysis (`allowed`, from {@link collectConfigFilePaths}), otherwise logs why it was refused and
 * returns `undefined`. The tool-curation tables' `openFile` / `openFileFromList` buttons only ever
 * name such a file, so any other path is out of contract.
 */
export function checkWebviewConfigFilePath(candidate: unknown, allowed: Iterable<string>, source: string, log: (message: string) => void, platform?: NodeJS.Platform): string | undefined {
	const problem = findOpenFilePathProblem(candidate, allowed, platform);
	if (problem === undefined) { return candidate as string; }
	const shown = typeof candidate === 'string' ? JSON.stringify(candidate.slice(0, 300)) : typeof candidate;
	log(`⛔ [${source}] Refused webview-supplied path ${shown}: ${problem}`);
	return undefined;
}

/** The entries of a webview-supplied list that {@link checkWebviewConfigFilePath} accepts. */
export function checkWebviewConfigFilePaths(candidates: unknown, allowed: Iterable<string>, source: string, log: (message: string) => void, platform?: NodeJS.Platform): string[] {
	if (!Array.isArray(candidates)) { return []; }
	const allowedList = [...allowed];
	return candidates
		.map(c => checkWebviewConfigFilePath(c, allowedList, source, log, platform))
		.filter((p): p is string => p !== undefined);
}

/** Longest tab id `viewTabOpened` may record (the real ones are short `data-tab` values). */
const MAX_TAB_ID_LENGTH = 64;

/**
 * The view and tab of a `viewTabOpened` message, or `undefined` when out of contract. They are
 * persisted in global state for What's New, so the view must be a known one and the tab a short id.
 */
export function parseViewTabVisit(view: unknown, tab: unknown): { view: FeatureViewId; tab?: string } | undefined {
	if (typeof view !== 'string' || !(FEATURE_VIEW_IDS as readonly string[]).includes(view)) { return undefined; }
	if (tab === undefined || tab === null || tab === '') { return { view: view as FeatureViewId }; }
	if (typeof tab !== 'string' || tab.length > MAX_TAB_ID_LENGTH || !/^[\w-]+$/.test(tab)) { return undefined; }
	return { view: view as FeatureViewId, tab };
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
