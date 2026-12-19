import { app, ipcMain } from 'electron';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { checkForUpdates, getUpdateState, installUpdate } from './updater';
import { createAboutSnapshot, type AboutSnapshot } from './aboutPage';
import { isFromWindowMainFrame } from './ipcGuards';

export type AboutWindowProvider = () => BrowserWindow | null;

/** The single source for the version and update state displayed by About. */
export function getAboutSnapshot(): AboutSnapshot {
    return createAboutSnapshot(getUpdateState(), app.getVersion(), app.isPackaged);
}

function fromAboutWindow(event: IpcMainInvokeEvent, getWindow: AboutWindowProvider): boolean {
    return isFromWindowMainFrame(event, getWindow());
}

/**
 * Register the About window's narrow IPC surface once during app startup. Every
 * handler checks both the window and its top-level frame before acting.
 */
export function registerAboutIpc(getWindow: AboutWindowProvider): void {
    ipcMain.handle('about:load', (event) => {
        return fromAboutWindow(event, getWindow) ? getAboutSnapshot() : undefined;
    });
    ipcMain.handle('about:check', async (event) => {
        if (!fromAboutWindow(event, getWindow)) { return undefined; }
        // Reuse the updater's manual-check path, including its in-flight and
        // downloaded-update guards, notifications and error state.
        await checkForUpdates(true);
        return getAboutSnapshot();
    });
    ipcMain.handle('about:install', (event) => {
        if (!fromAboutWindow(event, getWindow)) { return undefined; }
        // installUpdate performs the same beforeInstall hook and quitAndInstall
        // flow as the tray's Restart to install item.
        installUpdate();
        return getAboutSnapshot();
    });
}

/** Push a fresh snapshot after every updater state change. */
export function pushAboutUpdateState(win: BrowserWindow | null): void {
    if (!win || win.isDestroyed()) { return; }
    win.webContents.send('about:state', getAboutSnapshot());
}
