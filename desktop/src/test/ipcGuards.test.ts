import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    MAX_COPY_TEXT_LENGTH,
    checkLocalPath,
    checkOpenFilePath,
    checkOpenFilePaths,
    collectConfigFilePaths,
    findOpenFilePathProblem,
    isFromWindowMainFrame,
    parseCopyText,
    parseInsightAction,
    parseRecentSessionsPeriod,
    parseWebviewMessage,
} from '../ipcGuards';

function fakeWindow(destroyed = false) {
    const mainFrame = { id: 'main-frame' };
    return { isDestroyed: () => destroyed, webContents: { mainFrame } };
}

test('isFromWindowMainFrame: only the expected window\'s top frame', () => {
    const win = fakeWindow();
    assert.equal(isFromWindowMainFrame({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, win), true);
    assert.equal(isFromWindowMainFrame({ sender: win.webContents, senderFrame: { id: 'child-frame' } }, win), false, 'a sub-frame');
    assert.equal(isFromWindowMainFrame({ sender: win.webContents, senderFrame: null }, win), false, 'a frame that navigated away');
    assert.equal(isFromWindowMainFrame({ sender: fakeWindow().webContents, senderFrame: win.webContents.mainFrame }, win), false, 'another window');
    assert.equal(isFromWindowMainFrame({ sender: win.webContents }, null), false, 'no window yet');
    const gone = fakeWindow(true);
    assert.equal(isFromWindowMainFrame({ sender: gone.webContents, senderFrame: gone.webContents.mainFrame }, gone), false, 'a destroyed window');
});

test('parseWebviewMessage: an object with a short string command', () => {
    assert.deepEqual(parseWebviewMessage({ command: 'refresh' }), { command: 'refresh' });
    assert.deepEqual(parseWebviewMessage({ command: 'openFile', path: 'x' }), { command: 'openFile', path: 'x' });
    for (const bad of [undefined, null, 'refresh', 5, [], ['refresh'], {}, { command: 5 }, { command: '' }, { command: 'x'.repeat(101) }]) {
        assert.equal(parseWebviewMessage(bad), undefined, JSON.stringify(bad));
    }
});

test('parseCopyText: bounded strings only', () => {
    assert.equal(parseCopyText('report'), 'report');
    assert.equal(parseCopyText(''), '');
    assert.equal(parseCopyText('x'.repeat(MAX_COPY_TEXT_LENGTH)), 'x'.repeat(MAX_COPY_TEXT_LENGTH));
    assert.equal(parseCopyText('x'.repeat(MAX_COPY_TEXT_LENGTH + 1)), undefined);
    for (const bad of [undefined, null, 5, {}, ['a']]) { assert.equal(parseCopyText(bad), undefined); }
});

test('collectConfigFilePaths: every configFiles entry, at any depth, ignoring non-strings and cycles', () => {
    const stats: Record<string, unknown> = {
        toolCuration: {
            availableTools: [
                { name: 'a', configFiles: ['C:\\Users\\dev\\.vscode\\mcp.json'] },
                { name: 'skill', configFiles: ['C:\\repo\\.github\\skills\\x\\SKILL.md', 5, '', null] },
            ],
            underusedMcpServers: [{ server: 's', configFiles: ['/home/dev/.config/Code/User/mcp.json'] }],
        },
        path: 'C:\\not\\a\\config\\file.exe',
    };
    stats.self = stats;
    assert.deepEqual([...collectConfigFilePaths(stats)].sort(), [
        '/home/dev/.config/Code/User/mcp.json',
        'C:\\Users\\dev\\.vscode\\mcp.json',
        'C:\\repo\\.github\\skills\\x\\SKILL.md',
    ]);
    assert.equal(collectConfigFilePaths(null).size, 0);
    assert.equal(collectConfigFilePaths(undefined).size, 0);
});

test('findOpenFilePathProblem: only a discovered file of acceptable shape', () => {
    const allowed = ['C:\\Users\\dev\\.vscode\\mcp.json', '\\\\wsl$\\Ubuntu\\home\\dev\\.copilot\\mcp.json'];
    assert.equal(findOpenFilePathProblem('C:\\Users\\dev\\.vscode\\mcp.json', allowed, 'win32'), undefined);
    assert.equal(findOpenFilePathProblem('c:/users/DEV/.vscode/mcp.json', allowed, 'win32'), undefined, 'Windows paths compare case- and separator-insensitively');
    assert.equal(findOpenFilePathProblem('\\\\wsl$\\Ubuntu\\home\\dev\\.copilot\\mcp.json', allowed, 'win32'), undefined);
    assert.equal(findOpenFilePathProblem('C:\\Windows\\System32\\calc.exe', allowed, 'win32'), 'not a file the app discovered');
    assert.equal(findOpenFilePathProblem('C:\\Users\\dev\\.vscode\\mcp.json', [], 'win32'), 'not a file the app discovered', 'nothing discovered yet');
    assert.equal(findOpenFilePathProblem('C:\\Users\\dev\\.vscode\\..\\.vscode\\mcp.json', allowed, 'win32'), 'contains a ".." segment');
    assert.equal(findOpenFilePathProblem('\\\\fileserver\\share\\mcp.json', ['\\\\fileserver\\share\\mcp.json'], 'win32'), 'a network (UNC) path', 'shape check applies even to a listed path');
    assert.equal(findOpenFilePathProblem('\\\\?\\C:\\x.json', ['\\\\?\\C:\\x.json'], 'win32'), 'a Win32 device or extended-length path');
    assert.equal(findOpenFilePathProblem('mcp.json', ['mcp.json'], 'win32'), 'not an absolute path');
    assert.equal(findOpenFilePathProblem('C:\\a\0.json', allowed, 'win32'), 'contains a NUL character');
    assert.equal(findOpenFilePathProblem(42, allowed, 'win32'), 'not a non-empty string');
    assert.equal(findOpenFilePathProblem('/home/dev/mcp.json', ['/home/dev/mcp.json'], 'linux'), undefined);
    assert.equal(findOpenFilePathProblem('/home/DEV/mcp.json', ['/home/dev/mcp.json'], 'linux'), 'not a file the app discovered', 'POSIX paths are case-sensitive');
});

test('checkOpenFilePath / checkLocalPath: return the path or log the refusal without echoing it', () => {
    const logs: string[] = [];
    const log = (m: string) => logs.push(m);
    assert.equal(checkOpenFilePath('/a/mcp.json', ['/a/mcp.json'], 'openFile', log, 'linux'), '/a/mcp.json');
    assert.equal(checkOpenFilePath('/bin/sh', ['/a/mcp.json'], 'openFile', log, 'linux'), undefined);
    assert.equal(checkLocalPath('C:\\Users\\dev\\session.jsonl', 'revealPath', log, 'win32'), 'C:\\Users\\dev\\session.jsonl');
    assert.equal(checkLocalPath('\\\\attacker\\share\\x', 'revealPath', log, 'win32'), undefined);
    assert.deepEqual(logs, [
        '[ipc] openFile: refused a webview-supplied path (not a file the app discovered)',
        '[ipc] revealPath: refused a webview-supplied path (a network (UNC) path)',
    ]);
});

test('main.ts IPC inventory: every handler checks its sender, and page paths never reach the shell unchecked', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.ts'), 'utf8');
    const onHandlers = [...source.matchAll(/ipcMain\.on\('([^']+)',[^\n]*\n([^\n]*)\n/g)];
    assert.deepEqual(onHandlers.map(m => m[1]).sort(), ['input-delay', 'input-observer-status', 'webview-message']);
    for (const [, channel, firstLine] of onHandlers) {
        assert.match(firstLine, /isFromWindowMainFrame\(event, mainWindow\)/, `${channel} checks its sender first`);
    }
    const handleHandlers = [...source.matchAll(/ipcMain\.handle\('([^']+)',([^\n]*)\n/g)];
    assert.ok(handleHandlers.length >= 6);
    for (const [, channel, rest] of handleHandlers) {
        assert.ok(channel.startsWith('team-server:'), `${channel} is a Team Server channel`);
        const body = source.slice(source.indexOf(`ipcMain.handle('${channel}'`), source.indexOf(`ipcMain.handle('${channel}'`) + 400);
        assert.match(rest + body, /fromTeamServerWindow\(event\)/, `${channel} checks its sender`);
    }
    assert.doesNotMatch(source, /shell\.openPath\(message\./, 'openFile never opens the raw message path');
    assert.doesNotMatch(source, /shell\.openExternal\(message\./, 'no page-supplied URL is opened');
    assert.match(source, /checkOpenFilePath\(message\.path,/);
});

test('aboutIpc.ts IPC inventory: every handler checks the About window and main frame before acting', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'aboutIpc.ts'), 'utf8');
    assert.match(source, /function fromAboutWindow[\s\S]*?isFromWindowMainFrame\(event, getWindow\(\)\)/);
    const actions: Record<string, string> = {
        'about:load': 'getAboutSnapshot()',
        'about:check': 'checkForUpdates(true)',
        'about:install': 'installUpdate()',
    };
    const handlers = [...source.matchAll(/ipcMain\.handle\('([^']+)'/g)];
    assert.deepEqual(handlers.map(m => m[1]).sort(), ['about:check', 'about:install', 'about:load']);
    for (const [, channel] of handlers) {
        const start = source.indexOf(`ipcMain.handle('${channel}'`);
        const next = source.indexOf('ipcMain.handle(', start + 1);
        const body = source.slice(start, next < 0 ? source.length : next);
        const guard = body.indexOf('fromAboutWindow(event, getWindow)');
        const action = body.indexOf(actions[channel]);
        assert.ok(guard >= 0, `${channel} checks the About window and main frame`);
        assert.ok(action > guard, `${channel} checks its sender before acting`);
    }
});

test('checkOpenFilePaths: only discovered files from a list, bounded, a non-list is nothing', () => {
    const allowed = new Set(['C:\\work\\.vscode\\mcp.json', 'C:\\work\\.github\\copilot-instructions.md']);
    const refused: string[] = [];
    const opened = checkOpenFilePaths(['C:\\work\\.vscode\\mcp.json', 'C:\\Windows\\System32\\cmd.exe', 42, null, 'C:\\work\\.github\\copilot-instructions.md'], allowed, 'openFileFromList', m => refused.push(m), 'win32');
    assert.deepEqual(opened, ['C:\\work\\.vscode\\mcp.json', 'C:\\work\\.github\\copilot-instructions.md']);
    assert.equal(refused.length, 3, 'each refused entry is logged');
    assert.deepEqual(checkOpenFilePaths('C:\\work\\.vscode\\mcp.json', allowed, 'openFileFromList', () => undefined, 'win32'), []);
    assert.deepEqual(checkOpenFilePaths(undefined, allowed, 'openFileFromList', () => undefined, 'win32'), []);
    const many = Array.from({ length: 200 }, () => 'C:\\work\\.vscode\\mcp.json');
    assert.equal(checkOpenFilePaths(many, allowed, 'openFileFromList', () => undefined, 'win32').length, 20, 'one message cannot ask for an unbounded number of opens');
});

test('parseInsightAction: a short id and one of the card actions', () => {
    assert.deepEqual(parseInsightAction({ id: 'long-context', action: 'dismiss' }), { id: 'long-context', action: 'dismiss' });
    for (const action of ['seen', 'snooze', 'done']) { assert.equal(parseInsightAction({ id: 'a', action })?.action, action); }
    assert.equal(parseInsightAction({ id: 'a', action: 'execute' }), undefined, 'execute is a command button, not a state change');
    assert.equal(parseInsightAction({ id: 'a', action: 'rm -rf' }), undefined);
    assert.equal(parseInsightAction({ id: '', action: 'seen' }), undefined);
    assert.equal(parseInsightAction({ id: 'x'.repeat(101), action: 'seen' }), undefined);
    for (const id of ['__proto__', 'constructor', 'prototype']) { assert.equal(parseInsightAction({ id, action: 'seen' }), undefined, id); }
    assert.equal(parseInsightAction({ id: 7, action: 'seen' }), undefined);
    assert.equal(parseInsightAction({}), undefined);
});

test('parseRecentSessionsPeriod: the look-backs the app answers, nothing else', () => {
    for (const period of ['last7', 'last30', 'currentMonth', 'last90']) { assert.equal(parseRecentSessionsPeriod(period), period); }
    for (const other of ['today', 'allTime', 'last14', 'lastMonth', '', 'constructor', undefined, 90, {}]) {
        assert.equal(parseRecentSessionsPeriod(other), undefined, String(other));
    }
});
