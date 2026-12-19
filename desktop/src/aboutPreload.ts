import { contextBridge, ipcRenderer } from 'electron';
import type { AboutSnapshot } from './aboutPage';

// A narrow bridge for the About window only. The page cannot invoke arbitrary
// IPC channels or supply a URL; the main process owns all updater operations.
contextBridge.exposeInMainWorld('about', {
    load: (): Promise<AboutSnapshot | undefined> => ipcRenderer.invoke('about:load'),
    check: (): Promise<AboutSnapshot | undefined> => ipcRenderer.invoke('about:check'),
    install: (): Promise<AboutSnapshot | undefined> => ipcRenderer.invoke('about:install'),
    onStateChange: (callback: (snapshot: AboutSnapshot) => void): void => {
        ipcRenderer.on('about:state', (_event, snapshot: AboutSnapshot) => callback(snapshot));
    },
});
