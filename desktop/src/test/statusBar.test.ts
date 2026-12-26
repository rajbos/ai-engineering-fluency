import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { buildStatusBarHtml, STATUS_BAR_SCRIPT, statusBarMessage } from '../statusBar';

function runStatusBar() {
    const button = { textContent: 'initial', click: () => { /* set below */ }, addEventListener(_type: string, fn: () => void) { this.click = fn; } };
    const posted: unknown[] = [];
    let onMessage: (event: { data: unknown }) => void = () => { /* set by the script */ };
    runInNewContext(STATUS_BAR_SCRIPT, {
        document: { querySelector: () => button },
        window: { addEventListener: (_type: string, fn: typeof onMessage) => { onMessage = fn; } },
        acquireVsCodeApi: () => ({ postMessage: (message: unknown) => posted.push(message) }),
    });
    return { button, posted, send: (data: unknown) => onMessage({ data }) };
}

test('the status bar shows the usage line, escaped', () => {
    assert.match(buildStatusBarHtml('Tokens: 1.2M today | 34.5M last 30 days'), />Tokens: 1\.2M today \| 34\.5M last 30 days<\/button>/);
    assert.ok(!buildStatusBarHtml('<img src=x>').includes('<img'));
});

test('a click opens Details', () => {
    const { button, posted } = runStatusBar();
    button.click();
    assert.equal(JSON.stringify(posted), JSON.stringify([{ command: 'showDetails' }]));
});

test('only its own message changes the text', () => {
    const { button, send } = runStatusBar();
    send({ command: 'updateStats', text: 'other' });
    send(null);
    send({ command: 'desktopStatusBar', text: 5 });
    assert.equal(button.textContent, 'initial');
    send(statusBarMessage('Tokens: 2M today'));
    assert.equal(button.textContent, 'Tokens: 2M today');
});
