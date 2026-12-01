import { contextBridge, ipcRenderer } from 'electron';
import { createPersistedViewState } from '../../src/webview/shared/persistedViewState';
import { inputObserverStatusFor, toInputDelayReport, type InputObserverStatus, type InputTimingEntry } from './responsiveness';

// Expose a VS Code-compatible API shim so the existing IIFE webview bundles
// (compiled with `external: ['vscode']`) can call acquireVsCodeApi() as a global.
// postMessage routes to the Electron main process via IPC.
//
// getState/setState are persisted in localStorage, keyed per panel (app://panel/<id>), so UI
// choices such as the Chart view's collapsed "By Editor" section survive re-opening the panel
// and restarting the app, like they do in VS Code.
contextBridge.exposeInMainWorld('acquireVsCodeApi', () => {
    let storage: Storage | undefined;
    try { storage = window.localStorage; } catch { /* storage unavailable: state just won't persist */ }
    const state = createPersistedViewState<unknown>(storage, `webview-state:${window.location.pathname}`);
    return {
        postMessage: (message: unknown) => {
            // The stamp lets the main process measure how long the click waited before it was handled.
            ipcRenderer.send('webview-message', message, { sentAt: Date.now() });
        },
        setState: state.setState,
        getState: state.getState,
    };
});

// Bridge main-process loading progress to the page as window messages, matching
// how VS Code webviews receive webview.postMessage — so the shared loading
// screen script (src/loadingHtml.ts) runs unchanged here.
ipcRenderer.on('loading-message', (_event, message: unknown) => {
    window.postMessage(message, '*');
});

// Host-to-view messages (the extension's webview.postMessage), e.g. the Diagnostics view's
// githubAuthUpdated after a Team Server sign-in finishes while it is open.
ipcRenderer.on('host-message', (_event, message: unknown) => {
    window.postMessage(message, '*');
});

// Report input events this page took long to start handling (its own thread was busy), so a slow
// click can be told apart from one the main process delayed. The observer's own status is reported
// too, so "no slow input" in Diagnostics can be told apart from "not measured" when Event Timing is
// unavailable or the observer cannot start.
function startInputDelayObserver(): InputObserverStatus {
    const supported = (PerformanceObserver as { supportedEntryTypes?: readonly string[] }).supportedEntryTypes;
    const status = inputObserverStatusFor(supported);
    if (status.state !== 'running') { return status; }
    new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            const report = toInputDelayReport(entry as unknown as InputTimingEntry);
            if (report) { ipcRenderer.send('input-delay', report); }
        }
    }).observe({ type: 'event', durationThreshold: 104, buffered: true } as PerformanceObserverInit);
    return status;
}

let observerStatus: InputObserverStatus;
try {
    observerStatus = startInputDelayObserver();
} catch (err) {
    observerStatus = { state: 'failed', message: err instanceof Error ? err.message : String(err) };
}
ipcRenderer.send('input-observer-status', observerStatus);
