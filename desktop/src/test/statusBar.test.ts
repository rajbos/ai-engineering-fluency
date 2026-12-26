import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { buildStatusBarHtml, STATUS_BAR_SCRIPT, statusBarMessage } from '../statusBar';

function runStatusBar() {
    const button = { textContent: 'initial', click: () => { /* set below */ }, addEventListener(_type: string, fn: () => void) { this.click = fn; } };
    const posted: unknown[] = [];
    let onMessage: (event: { data: unknown; stopImmediatePropagation: () => void }) => void = () => { /* set by the script */ };
    runInNewContext(STATUS_BAR_SCRIPT, {
        document: { querySelector: () => button },
        window: { addEventListener: (_type: string, fn: typeof onMessage) => { onMessage = fn; } },
        acquireVsCodeApi: () => ({ postMessage: (message: unknown) => posted.push(message) }),
    });
    return {
        button,
        posted,
        /** Delivers a message; true when the view's own listeners would still get it. */
        send: (data: unknown) => {
            let reachesView = true;
            onMessage({ data, stopImmediatePropagation: () => { reachesView = false; } });
            return reachesView;
        },
    };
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

test('only its own message changes the text, and it never reaches the view', () => {
    const { button, send } = runStatusBar();
    assert.equal(send({ command: 'updateStats', text: 'other' }), true);
    assert.equal(send(null), true);
    assert.equal(send({ command: 'desktopStatusBar', text: 5 }), false);
    assert.equal(button.textContent, 'initial');
    assert.equal(send(statusBarMessage('Tokens: 2M today')), false, 'the view must not re-render for it');
    assert.equal(button.textContent, 'Tokens: 2M today');
});
