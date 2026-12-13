/**
 * Sender and argument checks for the desktop app's IPC handlers (check DK-02 in
 * docs/SECURITY-TESTING.md). No `electron` import, so every check is unit-testable.
 *
 * IPC inventory (main.ts):
 * - `webview-message`, `input-delay`, `input-observer-status` (ipcMain.on, preload.ts): accepted
 *   only from the main panel window's top frame ({@link isFromWindowMainFrame}); the message must
 *   be an object with a short string `command` ({@link parseWebviewMessage}). Per command:
 *   `openFile` opens only a config/skill file the app itself discovered for Usage Analysis
 *   ({@link checkOpenFilePath}); `revealPath`/`openSessionFile` must pass the shared local-path
 *   shape check before the file system is touched; `copyText` is bounded; `openIssue` and
 *   `openMethodologySource` open fixed URLs; the rest take no arguments.
 * - `input-delay` / `input-observer-status` payloads are parsed by responsiveness.ts.
 * - `team-server:*` (ipcMain.handle, teamServerPreload.ts): accepted only from the Team Server
 *   window (`fromTeamServerWindow`); `save` normalizes and validates settings in teamServer.ts;
 *   `copy-device-code` copies only the code main handed out.
 */
import * as path from 'path';
import { findWebviewLocalPathProblem } from '../../src/webviewLocalPath';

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
 * Every absolute path listed under a `configFiles` key anywhere in `value` (the Usage Analysis
 * stats the app computed: the MCP config and skill files its tool-curation tables link to).
 * These are the only files the `openFile` message may open.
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
 * pass the shared local-path shape check and be one of the files the app discovered itself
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
