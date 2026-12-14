/**
 * WV-02 (docs/SECURITY-TESTING.md): malformed and out-of-contract arguments in webview
 * `postMessage` commands that reach a privileged host action are refused.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import {
	WEBVIEW_DEBUG_COUNTER_KEYS,
	WEBVIEW_DEBUG_FLAG_KEYS,
	checkWebviewLocalPath,
	checkWebviewLocalPaths,
	findWebviewLocalPathProblem,
	isWebviewDebugCounterUpdate,
	isWebviewDebugFlagUpdate,
} from '../../src/webviewMessageGuards';

test('accepts ordinary absolute local paths on each platform', () => {
	assert.equal(findWebviewLocalPathProblem('C:\\Users\\dev\\.vscode\\mcp.json', 'win32'), undefined);
	assert.equal(findWebviewLocalPathProblem('D:/repo/.github/skills/x/SKILL.md', 'win32'), undefined);
	assert.equal(findWebviewLocalPathProblem('/home/dev/.config/Code/User/mcp.json', 'linux'), undefined);
	assert.equal(findWebviewLocalPathProblem('/Users/dev/repo', 'darwin'), undefined);
});

test('accepts WSL UNC paths, which session discovery produces', () => {
	assert.equal(findWebviewLocalPathProblem('\\\\wsl$\\Ubuntu\\home\\dev\\.copilot', 'win32'), undefined);
	assert.equal(findWebviewLocalPathProblem('\\\\wsl.localhost\\Ubuntu\\home\\dev', 'win32'), undefined);
	assert.equal(findWebviewLocalPathProblem('//WSL.LOCALHOST/Debian/tmp', 'win32'), undefined);
});

test('refuses non-string, empty and oversized values', () => {
	for (const value of [undefined, null, 42, true, {}, ['C:\\a'], '']) {
		assert.equal(findWebviewLocalPathProblem(value, 'win32'), 'not a non-empty string', String(value));
	}
	assert.match(findWebviewLocalPathProblem('/' + 'a'.repeat(5000), 'linux') ?? '', /longer than/);
});

test('refuses relative paths, traversal and NUL bytes', () => {
	assert.equal(findWebviewLocalPathProblem('mcp.json', 'win32'), 'not an absolute path');
	assert.equal(findWebviewLocalPathProblem('.vscode/mcp.json', 'linux'), 'not an absolute path');
	assert.equal(findWebviewLocalPathProblem('C:\\Users\\dev\\..\\..\\Windows\\System32\\x', 'win32'), 'contains a ".." segment');
	assert.equal(findWebviewLocalPathProblem('/home/dev/../../etc/passwd', 'linux'), 'contains a ".." segment');
	assert.equal(findWebviewLocalPathProblem('/home/dev/a\0.json', 'linux'), 'contains a NUL character');
});

test('refuses URIs that are not file paths', () => {
	for (const value of ['file:///C:/x', 'https://example.invalid/x', 'command:workbench.action.terminal.new', 'vscode://x']) {
		assert.equal(findWebviewLocalPathProblem(value, 'win32'), 'not an absolute path', value);
		assert.equal(findWebviewLocalPathProblem(value, 'linux'), 'not an absolute path', value);
	}
});

test('refuses network shares and Win32 device paths on Windows', () => {
	assert.equal(findWebviewLocalPathProblem('\\\\attacker.invalid\\share\\x.json', 'win32'), 'a network (UNC) path');
	assert.equal(findWebviewLocalPathProblem('//attacker.invalid/share/x.json', 'win32'), 'a network (UNC) path');
	assert.equal(findWebviewLocalPathProblem('\\\\?\\C:\\Windows\\x', 'win32'), 'a Win32 device or extended-length path');
	assert.equal(findWebviewLocalPathProblem('\\\\.\\PhysicalDrive0', 'win32'), 'a Win32 device or extended-length path');
	assert.equal(findWebviewLocalPathProblem('\\\\.\\pipe\\x', 'win32'), 'a Win32 device or extended-length path');
});

test('checkWebviewLocalPath returns the path or logs a truncated, tagged refusal', () => {
	const logs: string[] = [];
	assert.equal(checkWebviewLocalPath('/home/dev/a.json', 'openFile', m => logs.push(m), 'linux'), '/home/dev/a.json');
	assert.equal(logs.length, 0);
	assert.equal(checkWebviewLocalPath('\\\\attacker.invalid\\s\\' + 'x'.repeat(1000), 'revealPath', m => logs.push(m), 'win32'), undefined);
	assert.equal(logs.length, 1);
	assert.match(logs[0], /^⛔ \[revealPath\] Refused webview-supplied path ".*": a network \(UNC\) path$/);
	assert.ok(logs[0].length < 400, 'the logged value is truncated');
	assert.equal(checkWebviewLocalPath({ path: '/x' }, 'openFile', m => logs.push(m), 'linux'), undefined);
	assert.match(logs[1], /path object: not a non-empty string/);
});

test('checkWebviewLocalPaths keeps only the acceptable entries of an array', () => {
	const logs: string[] = [];
	const result = checkWebviewLocalPaths(['/a/mcp.json', 7, '../b', '/c/mcp.json', '//x/../y'], 'openFileFromList', m => logs.push(m), 'linux');
	assert.deepEqual(result, ['/a/mcp.json', '/c/mcp.json']);
	assert.equal(logs.length, 3);
	for (const notArray of [undefined, '/a/mcp.json', { 0: '/a' }]) {
		assert.deepEqual(checkWebviewLocalPaths(notArray, 'openFileFromList', () => undefined, 'linux'), []);
	}
});

test('debug counter updates accept only the known keys and non-negative integers', () => {
	for (const key of WEBVIEW_DEBUG_COUNTER_KEYS) {
		assert.equal(isWebviewDebugCounterUpdate(key, 0), true);
		assert.equal(isWebviewDebugCounterUpdate(key, 12), true);
		for (const bad of [-1, 1.5, NaN, Infinity, '3', true, null]) {
			assert.equal(isWebviewDebugCounterUpdate(key, bad), false, `${key}=${String(bad)}`);
		}
	}
	for (const key of ['sharing.consent', 'news.fluencyScoreBanner.v1.dismissed', '', '__proto__', 7]) {
		assert.equal(isWebviewDebugCounterUpdate(key, 1), false, String(key));
	}
});

test('debug flag updates accept only the known keys and booleans', () => {
	for (const key of WEBVIEW_DEBUG_FLAG_KEYS) {
		assert.equal(isWebviewDebugFlagUpdate(key, true), true);
		assert.equal(isWebviewDebugFlagUpdate(key, false), true);
		assert.equal(isWebviewDebugFlagUpdate(key, 'true'), false);
		assert.equal(isWebviewDebugFlagUpdate(key, 1), false);
	}
	for (const key of ['extension.openCount', 'news.unknownMcpTools.dismissedVersion', 'anything.else', 'constructor']) {
		assert.equal(isWebviewDebugFlagUpdate(key, true), false, key);
	}
});

test('the allowlists match the keys the Diagnostics debug table offers a Set button for', () => {
	// Compiled to out/vscode-extension/test/unit; the webview source stays under src/.
	const source = fs.readFileSync(path.resolve(__dirname, '../../../../src/webview/diagnostics/main.ts'), 'utf8');
	const rowKeys = (kind: string) => [...source.matchAll(new RegExp(`kind: "${kind}", key: '([^']+)'`, 'g'))].map(m => m[1]).sort();
	assert.deepEqual(rowKeys('counter'), [...WEBVIEW_DEBUG_COUNTER_KEYS].sort());
	assert.deepEqual(rowKeys('flag'), [...WEBVIEW_DEBUG_FLAG_KEYS].sort());
});
