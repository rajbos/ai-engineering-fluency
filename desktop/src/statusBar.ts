/**
 * The status bar at the bottom of the app window: the desktop counterpart of the VS Code status
 * bar item, on every panel. It shows the same usage line as the tray menu (trayStatus.ts) and
 * opens Details when clicked. It is part of the page around the shared view, outside `#root`,
 * so the view can re-render without touching it. No `electron` import, so it is unit-testable.
 */

/** Host-to-page message that replaces the text; sent whenever the stats change. */
export const STATUS_BAR_COMMAND = 'desktopStatusBar';

const STATUS_BAR_HEIGHT = 26;

export function statusBarMessage(text: string): { command: string; text: string } {
    return { command: STATUS_BAR_COMMAND, text };
}

export const STATUS_BAR_CSS = `
#root { padding-bottom: ${STATUS_BAR_HEIGHT}px; }
#desktop-status-bar {
    position: fixed; left: 0; right: 0; bottom: 0; z-index: 10;
    box-sizing: border-box; height: ${STATUS_BAR_HEIGHT}px; padding: 0 8px;
    display: flex; align-items: stretch;
    background: var(--vscode-editor-background); color: var(--vscode-editor-foreground);
    border-top: 1px solid var(--vscode-panel-border);
}
#desktop-status-bar button {
    padding: 0 8px; border: 0; background: transparent; color: inherit;
    font: inherit; font-size: 12px; cursor: pointer;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
#desktop-status-bar button:hover { background: var(--vscode-list-hoverBackground); }
#desktop-status-bar button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
@media print { #desktop-status-bar { display: none; } }
`;

function escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function buildStatusBarHtml(text: string): string {
    return `<footer id="desktop-status-bar"><button type="button" title="Open Details">${escapeHtml(text)}</button></footer>`;
}

/**
 * Runs in the page, before the view's bundle: `showDetails` is the message the views' own Details
 * buttons post. The bar's own message is stopped here, because some views (Work Items, Repository
 * Heatmap) re-render on any message, which would drop keyboard focus on every stats change.
 */
export const STATUS_BAR_SCRIPT = `(function(){
var button=document.querySelector('#desktop-status-bar button');
button.addEventListener('click',function(){acquireVsCodeApi().postMessage({command:'showDetails'});});
window.addEventListener('message',function(event){
var message=event.data;
if(!message||message.command!=='${STATUS_BAR_COMMAND}'){return;}
event.stopImmediatePropagation();
if(typeof message.text==='string'){button.textContent=message.text;}
});
})();`;
