/**
 * WV-02 (docs/SECURITY-TESTING.md): `openFile` / `openFileFromList` only open a config or skill file
 * the host discovered for Usage Analysis, and `viewTabOpened` only records a known view and a short
 * tab id. Out-of-contract arguments are refused.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import {
	checkWebviewConfigFilePath,
	checkWebviewConfigFilePaths,
	collectConfigFilePaths,
	parseViewTabVisit,
} from '../../src/webviewMessageGuards';
import { FEATURE_VIEW_IDS } from '../../src/whatsNew/catalog';

const curationStats = {
	curationAnalysis: {
		underusedMcpServers: [
			{ server: 'github', configFiles: ['C:\\Users\\dev\\repo\\.vscode\\mcp.json'] },
			{ server: 'two-files', configFiles: ['C:\\Users\\dev\\AppData\\Roaming\\Code\\User\\mcp.json', 'D:\\other\\.vscode\\mcp.json'] },
		],
		tools: [{ name: 'my-skill', source: 'skill', configFiles: ['C:\\Users\\dev\\repo\\.github\\skills\\my-skill\\SKILL.md', 42, ''] }],
	},
};

test('collects every configFiles entry the curation analysis lists', () => {
	assert.deepEqual([...collectConfigFilePaths(curationStats)].sort(), [
		'C:\\Users\\dev\\AppData\\Roaming\\Code\\User\\mcp.json',
		'C:\\Users\\dev\\repo\\.github\\skills\\my-skill\\SKILL.md',
		'C:\\Users\\dev\\repo\\.vscode\\mcp.json',
		'D:\\other\\.vscode\\mcp.json',
	]);
	assert.equal(collectConfigFilePaths(null).size, 0);
});

test('openFile accepts a discovered file, case- and separator-insensitively on Windows', () => {
	const allowed = collectConfigFilePaths(curationStats);
	const logs: string[] = [];
	const log = (m: string) => logs.push(m);
	assert.equal(checkWebviewConfigFilePath('C:\\Users\\dev\\repo\\.vscode\\mcp.json', allowed, 'openFile', log, 'win32'), 'C:\\Users\\dev\\repo\\.vscode\\mcp.json');
	assert.equal(checkWebviewConfigFilePath('c:/users/dev/repo/.vscode/mcp.json', allowed, 'openFile', log, 'win32'), 'c:/users/dev/repo/.vscode/mcp.json');
	assert.equal(logs.length, 0);
});

test('openFile refuses any path the host did not discover, and malformed values', () => {
	const allowed = collectConfigFilePaths(curationStats);
	const logs: string[] = [];
	const refused = [
		'C:\\Users\\dev\\.ssh\\id_rsa',
		'C:\\Users\\dev\\repo\\.vscode\\settings.json',
		'C:\\Users\\dev\\repo\\.vscode\\..\\.vscode\\mcp.json',
		'\\\\attacker.invalid\\share\\mcp.json',
		'.vscode/mcp.json',
		'file:///C:/Users/dev/repo/.vscode/mcp.json',
		42,
		undefined,
	];
	for (const value of refused) {
		assert.equal(checkWebviewConfigFilePath(value, allowed, 'openFile', m => logs.push(m), 'win32'), undefined, String(value));
	}
	assert.equal(logs.length, refused.length);
	assert.match(logs[0], /^⛔ \[openFile\] Refused webview-supplied path ".*": not a file the app discovered$/);
	assert.equal(checkWebviewConfigFilePath('C:\\Users\\dev\\repo\\.vscode\\mcp.json', new Set<string>(), 'openFile', () => undefined, 'win32'), undefined,
		'nothing may be opened before Usage Analysis has listed any file');
});

test('openFileFromList keeps only the discovered entries', () => {
	const allowed = collectConfigFilePaths(curationStats);
	const logs: string[] = [];
	const result = checkWebviewConfigFilePaths(
		['C:\\Users\\dev\\AppData\\Roaming\\Code\\User\\mcp.json', 'C:\\Windows\\System32\\drivers\\etc\\hosts', 7, 'D:\\other\\.vscode\\mcp.json'],
		allowed, 'openFileFromList', m => logs.push(m), 'win32');
	assert.deepEqual(result, ['C:\\Users\\dev\\AppData\\Roaming\\Code\\User\\mcp.json', 'D:\\other\\.vscode\\mcp.json']);
	assert.equal(logs.length, 2);
	assert.deepEqual(checkWebviewConfigFilePaths('C:\\Users\\dev\\repo\\.vscode\\mcp.json', allowed, 'openFileFromList', () => undefined, 'win32'), []);
});

test('viewTabOpened records known views with short tab ids only', () => {
	for (const view of FEATURE_VIEW_IDS) {
		assert.deepEqual(parseViewTabVisit(view, undefined), { view });
	}
	assert.deepEqual(parseViewTabVisit('usage', 'repos-prs'), { view: 'usage', tab: 'repos-prs' });
	assert.deepEqual(parseViewTabVisit('efficiency', ''), { view: 'efficiency' });
	for (const [view, tab] of [
		['unknown-view', undefined], ['', 'x'], [42, 'x'], ['__proto__', undefined], ['constructor', undefined],
		['usage', 'x'.repeat(65)], ['usage', 'a b'], ['usage', '<img src=x>'], ['usage', 7], ['usage', {}],
	] as const) {
		assert.equal(parseViewTabVisit(view, tab), undefined, `${String(view)} / ${String(tab)}`);
	}
});

test('every tab id the webviews report passes the viewTabOpened check', () => {
	// Compiled to out/vscode-extension/test/unit; the webview sources stay under src/.
	const webviewDir = path.resolve(__dirname, '../../../../src/webview');
	const tabIds = new Set<string>();
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) { walk(full); continue; }
			if (!/\.(ts|html)$/.test(entry.name)) { continue; }
			for (const m of fs.readFileSync(full, 'utf8').matchAll(/data-tab="([^"$]+)"/g)) { tabIds.add(m[1]); }
		}
	};
	walk(webviewDir);
	assert.ok(tabIds.size > 0, 'found data-tab ids to check');
	for (const tab of tabIds) {
		assert.notEqual(parseViewTabVisit('usage', tab), undefined, tab);
	}
});
