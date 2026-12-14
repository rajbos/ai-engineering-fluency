import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handlePanelWindowOpen, isInAppPanelUrl, openExternalIfAllowed, shouldBlockPanelNavigation } from '../navigationPolicy';

/** Records what would have been handed to `shell.openExternal`. */
function recorder(): { opened: string[]; open: (url: string) => Promise<void> } {
    const opened: string[] = [];
    return { opened, open: async (url: string) => { opened.push(url); } };
}

/** Lets the policy's deferred `open` call run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const REFUSED = [
    'file:///C:/Windows/System32/calc.exe',
    'file://attacker-host/share/payload.exe',
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'ms-msdt:/id PCWDiagnostic',
    'search-ms:query=sentinel',
    'smb://attacker-host/share',
    'vscode://command/workbench.action.terminal.new',
    'command:workbench.action.terminal.new',
    'app://static/main.js',
    'about:blank',
    'chrome://settings',
    '/relative/path',
    '//attacker-host/path',
    '',
    '   ',
];

test('http and https links are handed to the OS browser', async () => {
    const r = recorder();
    assert.equal(openExternalIfAllowed('https://example.test/docs', r.open), true);
    assert.equal(openExternalIfAllowed('  http://example.test/  ', r.open), true);
    await settle();
    assert.deepEqual(r.opened, ['https://example.test/docs', 'http://example.test/']);
});

test('every other scheme, relative URL or non-string is refused and never opened', async () => {
    const r = recorder();
    for (const url of [...REFUSED, undefined, null, 42, { toString: () => 'https://example.test' }]) {
        assert.equal(openExternalIfAllowed(url, r.open), false, String(url));
    }
    await settle();
    assert.deepEqual(r.opened, []);
});

test('an OS that rejects the URL does not surface an unhandled rejection', async () => {
    assert.equal(openExternalIfAllowed('https://example.test', () => Promise.reject(new Error('no handler'))), true);
    assert.equal(openExternalIfAllowed('https://example.test', () => { throw new Error('no handler'); }), true);
    await settle();
});

test('window.open never creates an Electron window, whatever the URL', async () => {
    const r = recorder();
    assert.deepEqual(handlePanelWindowOpen('https://example.test/a', r.open), { action: 'deny' });
    for (const url of REFUSED) {
        assert.deepEqual(handlePanelWindowOpen(url, r.open), { action: 'deny' }, url);
    }
    await settle();
    assert.deepEqual(r.opened, ['https://example.test/a']);
});

test('navigation inside the app\'s own panel pages is allowed and opens nothing', async () => {
    const r = recorder();
    assert.equal(shouldBlockPanelNavigation('app://panel/details', r.open), false);
    assert.equal(shouldBlockPanelNavigation('app://panel/chart#top', r.open), false);
    await settle();
    assert.deepEqual(r.opened, []);
});

test('navigation anywhere else is cancelled; only an http/https target goes to the OS browser', async () => {
    const r = recorder();
    assert.equal(shouldBlockPanelNavigation('https://example.test/page', r.open), true);
    for (const url of REFUSED) {
        assert.equal(shouldBlockPanelNavigation(url, r.open), true, url);
    }
    await settle();
    assert.deepEqual(r.opened, ['https://example.test/page']);
});

test('only the app://panel host counts as an in-app page', () => {
    assert.equal(isInAppPanelUrl('app://panel/usage'), true);
    for (const url of ['app://static/x.js', 'app://panel.attacker-host/x', 'app://attacker-host@panel.evil/', 'APP-x://panel/', 'https://panel/', 'not a url', undefined]) {
        assert.equal(isInAppPanelUrl(url), false, String(url));
    }
});

test('main.ts never calls shell.openExternal directly: every call goes through the policy', () => {
    const mainSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.ts'), 'utf8');
    assert.doesNotMatch(mainSource, /shell\.openExternal\s*\(/);
    assert.match(mainSource, /setWindowOpenHandler\(\(\{ url \}\) => handlePanelWindowOpen\(/);
    assert.match(mainSource, /shouldBlockPanelNavigation\(navUrl,/);
});
