/**
 * Sender and argument checks for the desktop app's IPC handlers (check DK-02 in
 * docs/SECURITY-TESTING.md). No `electron` import, so every check is unit-testable.
 *
 * IPC inventory (main.ts, aboutIpc.ts, teamServer.ts):
 * - `webview-message`, `input-delay`, `input-observer-status` (ipcMain.on, preload.ts): accepted
 *   only from the main panel window's top frame ({@link isFromWindowMainFrame}); the message must
 *   be an object with a short string `command` ({@link parseWebviewMessage}). Per command:
 *   `openFile` opens only a config/skill file the app itself discovered for Usage Analysis
 *   ({@link checkOpenFilePath}); `revealPath`/`openSessionFile` must pass the shared local-path
 *   shape check before the file system is touched; `copyText` is bounded; `openIssue` and
 *   `openMethodologySource` open fixed URLs; `openFileFromList` opens only files from the same
 *   discovered set ({@link checkOpenFilePaths}); `insightAction` and `loadRecentSessions` take an
 *   id/action or period from a fixed list; `shareToSocial` takes a fixed platform and a bounded
 *   PNG (shareCard.ts), `saveSortSettings`, `saveSessionColumnSettings` and `dismissTips` are
 *   normalized by hostState.ts before they are stored; the rest take no arguments.
 * - `input-delay` / `input-observer-status` payloads are parsed by responsiveness.ts.
 * - `about:load`, `about:check`, `about:install` (ipcMain.handle, aboutPreload.ts): accepted
 *   only from the About window's top frame (`fromAboutWindow` → `isFromWindowMainFrame`);
 *   checks and installs reuse the existing updater flow in updater.ts.
 * - `team-server:*` (ipcMain.handle, teamServerPreload.ts): accepted only from the Team Server
 *   window (`fromTeamServerWindow`); `save` normalizes and validates settings in teamServer.ts;
 *   `copy-device-code` copies only the code main handed out.
 */
import { isUnsafeObjectKey } from '../../src/utils/protoGuard';
import { collectConfigFilePaths, findOpenFilePathProblem, findWebviewLocalPathProblem } from '../../src/webviewLocalPath';

// The config-file allowlist is shared with the VS Code host (check WV-02).
export { collectConfigFilePaths, findOpenFilePathProblem };

/** The parts of an `IpcMainEvent` / `IpcMainInvokeEvent` the sender check reads. */
export interface IpcSenderInfo {
    sender: unknown;
    senderFrame?: unknown;
}

/** The parts of a `BrowserWindow` the sender check reads. */
export interface IpcWindowLike {
    isDestroyed(): boolean;
    webContents: { mainFrame?: unknown };
}

/**
 * True when the IPC message came from `win`'s top-level frame. A message from any other window
 * (or a sub-frame, should one ever get a preload) is ignored.
 */
export function isFromWindowMainFrame(event: IpcSenderInfo, win: IpcWindowLike | null | undefined): boolean {
    if (!win || win.isDestroyed() || event.sender !== win.webContents) { return false; }
    const mainFrame = win.webContents.mainFrame;
    return mainFrame === undefined || event.senderFrame === mainFrame;
}

const MAX_COMMAND_LENGTH = 100;

/** A webview message: an object whose `command` is a short string. */
export type WebviewMessage = { command: string; [key: string]: unknown };

/** The message when it has the expected shape, otherwise `undefined`. */
export function parseWebviewMessage(value: unknown): WebviewMessage | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) { return undefined; }
    const command = (value as { command?: unknown }).command;
    if (typeof command !== 'string' || command.length === 0 || command.length > MAX_COMMAND_LENGTH) { return undefined; }
    return value as WebviewMessage;
}

/** Longest text `copyText` writes to the clipboard (diagnostic reports are far smaller). */
export const MAX_COPY_TEXT_LENGTH = 1_000_000;

/** The text when it is a string of bounded length, otherwise `undefined`. */
export function parseCopyText(value: unknown): string | undefined {
    return typeof value === 'string' && value.length <= MAX_COPY_TEXT_LENGTH ? value : undefined;
}

/**
 * Returns `candidate` when {@link findOpenFilePathProblem} accepts it, otherwise logs why it was
 * refused (tagged with `source`) and returns `undefined`.
 */
export function checkOpenFilePath(candidate: unknown, allowed: Iterable<string>, source: string, log: (message: string) => void, platform?: NodeJS.Platform): string | undefined {
    const problem = findOpenFilePathProblem(candidate, allowed, platform);
    if (problem === undefined) { return candidate as string; }
    log(`[ipc] ${source}: refused a webview-supplied path (${problem})`);
    return undefined;
}

/** The entries of a webview-supplied list that {@link checkOpenFilePath} accepts; a non-array yields an empty list. */
export function checkOpenFilePaths(candidates: unknown, allowed: Iterable<string>, source: string, log: (message: string) => void, platform?: NodeJS.Platform): string[] {
    if (!Array.isArray(candidates)) { return []; }
    const allowedList = [...allowed];
    return candidates
        .slice(0, MAX_OPEN_FILE_LIST)
        .map(candidate => checkOpenFilePath(candidate, allowedList, source, log, platform))
        .filter((file): file is string => file !== undefined);
}

/** Most files one `openFileFromList` message may name (a tool lists a handful of config files). */
const MAX_OPEN_FILE_LIST = 20;

/** The card actions a Usage Analysis insight can post. */
export const INSIGHT_ACTIONS = ['seen', 'dismiss', 'snooze', 'done'] as const;
export type InsightAction = typeof INSIGHT_ACTIONS[number];

/** The insight id and action of an `insightAction` message; undefined when either is out of contract. */
export function parseInsightAction(message: Record<string, unknown>): { id: string; action: InsightAction } | undefined {
    const { id, action } = message;
    if (typeof id !== 'string' || id.length === 0 || id.length > 100 || isUnsafeObjectKey(id)) { return undefined; }
    return (INSIGHT_ACTIONS as readonly unknown[]).includes(action) ? { id, action: action as InsightAction } : undefined;
}

/** The Recent Sessions look-backs the desktop answers a `loadRecentSessions` request for. */
export type RecentSessionsPeriod = 'last7' | 'last30' | 'currentMonth' | 'last90';

/** The period of a `loadRecentSessions` message; undefined for Today (which the page already has), All time and anything unknown. */
export function parseRecentSessionsPeriod(value: unknown): RecentSessionsPeriod | undefined {
    return value === 'last7' || value === 'last30' || value === 'currentMonth' || value === 'last90' ? value : undefined;
}

/**
 * Returns `candidate` when it passes the shared local-path shape check, otherwise logs why it was
 * refused and returns `undefined`. Used before a path reaches the file system at all.
 */
export function checkLocalPath(candidate: unknown, source: string, log: (message: string) => void, platform?: NodeJS.Platform): string | undefined {
    const problem = findWebviewLocalPathProblem(candidate, platform);
    if (problem === undefined) { return candidate as string; }
    log(`[ipc] ${source}: refused a webview-supplied path (${problem})`);
    return undefined;
}
