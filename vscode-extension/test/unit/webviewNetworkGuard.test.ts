import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// WV-05 (docs/SECURITY-TESTING.md): the interaction smoke fails when a panel
// attempts a request beyond the harness page's own local resources. These tests
// pin down what counts as "expected" and that every channel is recorded.
const requireFromHere = createRequire(__filename);

function findRepoRoot(): string {
	let dir = __dirname;
	for (let i = 0; i < 10; i++) {
		if (fs.existsSync(path.join(dir, 'scripts', 'webview-network-guard.js'))) {
			return dir;
		}
		dir = path.dirname(dir);
	}
	throw new Error(`Could not locate the repo root from ${__dirname}`);
}

type Unexpected = Array<{ kind: string; url: string }>;
const guard = requireFromHere(path.join(findRepoRoot(), 'scripts', 'webview-network-guard.js')) as {
	isExpectedRequest: (url: string, allowedRoots: string[], platform?: string) => boolean;
	watchNetwork: (page: unknown, allowedRoots: string[]) => Promise<Unexpected>;
};

const ROOT = path.resolve('/harness/page');
const DIST = path.resolve('/repo/vscode-extension/dist/webview');
const ROOTS = [ROOT, DIST];
const fileUrl = (p: string) => pathToFileURL(p).href;

test('the harness page, its bundle directory and inline URLs are expected', () => {
	for (const url of [
		fileUrl(path.join(ROOT, 'details.html')),
		fileUrl(path.join(DIST, 'details.js')),
		fileUrl(path.join(DIST, 'codicons', 'codicon.ttf')),
		'data:image/svg+xml;charset=utf-8,%3Csvg%3E',
		'blob:null/4f1c',
		'about:blank',
	]) {
		assert.equal(guard.isExpectedRequest(url, ROOTS), true, url);
	}
});

test('every remote scheme and every unparsable URL is unexpected', () => {
	for (const url of [
		'https://avatars.githubusercontent.com/u/1?v=4',
		'http://127.0.0.1:8080/beacon',
		'http://localhost/x.png',
		'https://fonts.googleapis.com/css2?family=Inter',
		'wss://example.com/socket',
		'ws://localhost:1234/',
		'ftp://example.com/x',
		'vscode-resource://x/y',
		'command:workbench.action.openSettings',
		'file://server/share/leak.png',
		'not a url',
		'',
	]) {
		assert.equal(guard.isExpectedRequest(url, ROOTS), false, url);
	}
});

test('a local file outside the allowed roots is unexpected, including prefix look-alikes and traversal', () => {
	assert.equal(guard.isExpectedRequest(fileUrl(path.resolve('/home/user/.copilot/data.db')), ROOTS), false);
	assert.equal(guard.isExpectedRequest(fileUrl(`${DIST}-evil${path.sep}x.js`), ROOTS), false, 'sibling dir sharing a name prefix');
	assert.equal(guard.isExpectedRequest(`${fileUrl(DIST)}/../../../secret.json`, ROOTS), false, 'traversal out of the bundle dir');
});

test('Windows paths match the allowed roots case-insensitively', () => {
	const winRoot = 'C:\\Repo\\vscode-extension\\dist\\webview';
	if (process.platform === 'win32') {
		assert.equal(guard.isExpectedRequest('file:///c:/repo/VSCODE-EXTENSION/dist/webview/chart.js', [winRoot], 'win32'), true);
	}
	// On POSIX the same differently-cased path is a different file.
	assert.equal(guard.isExpectedRequest(fileUrl(path.resolve('/repo/DIST/x.js')), [path.resolve('/repo/dist')], 'linux'), false);
});

/** A stand-in Playwright page/context pair that can emit the events watchNetwork listens for. */
type SocketRoute = (ws: { url: () => string; close: () => void }) => void;
function fakePage() {
	const sockets: Array<{ pattern: unknown; handler: SocketRoute }> = [];
	const context = Object.assign(new EventEmitter(), {
		routeWebSocket: async (pattern: unknown, handler: SocketRoute) => { sockets.push({ pattern, handler }); },
	});
	const page = { context: () => context };
	return { page, context, sockets };
}
const request = (url: string, resourceType = 'image') => ({ url: () => url, resourceType: () => resourceType });

test('watchNetwork records unexpected requests and popups once each, and ignores local loads', async () => {
	const { page, context } = fakePage();
	const unexpected = await guard.watchNetwork(page, ROOTS);

	context.emit('request', request(fileUrl(path.join(DIST, 'usage.js')), 'script'));
	context.emit('request', request('data:image/png;base64,AAAA'));
	context.emit('page', { url: () => 'about:blank' });
	assert.deepEqual(unexpected, [], 'local loads and a blank popup are not findings');

	context.emit('request', request('https://avatars.githubusercontent.com/u/1'));
	context.emit('request', request('https://avatars.githubusercontent.com/u/1'));
	context.emit('request', request('https://example.com/opened', 'document'));
	context.emit('page', { url: () => 'https://example.com/opened' });

	assert.deepEqual(unexpected, [
		{ kind: 'request (image)', url: 'https://avatars.githubusercontent.com/u/1' },
		{ kind: 'request (document)', url: 'https://example.com/opened' },
		{ kind: 'popup', url: 'https://example.com/opened' },
	]);
});

test('watchNetwork routes every WebSocket, records it and closes it', async () => {
	// Playwright fires no `websocket` event for a socket a route intercepts, so
	// the recorder has to be the route; it must still never connect.
	const { page, sockets } = fakePage();
	const unexpected = await guard.watchNetwork(page, ROOTS);
	assert.equal(sockets.length, 1);
	assert.ok((sockets[0].pattern as RegExp).test('wss://telemetry.example.com/'), 'every socket URL matches');
	let closed = 0;
	sockets[0].handler({ url: () => 'wss://telemetry.example.com/', close: () => { closed++; } });
	assert.equal(closed, 1, 'the socket is closed, never connected');
	assert.deepEqual(unexpected, [{ kind: 'websocket', url: 'wss://telemetry.example.com/' }]);
});

test('the interaction smoke wires the guard into every page it opens', () => {
	const source = fs.readFileSync(path.join(findRepoRoot(), 'scripts', 'interaction-smoke.js'), 'utf8');
	assert.match(source, /require\('\.\/webview-network-guard\.js'\)/);
	assert.match(source, /await blockNetwork\(page\);\r?\n\s*network\.push\(\{ phase, attempted: await watchNetwork\(page, \[path\.dirname\(pageFile\), DIST_DIR\]\) \}\);/, 'openPage attaches the recorder after blockNetwork, so its socket route wins');
	assert.match(source, /kind: 'unexpected-network-request'/, 'attempted requests become findings');
	const opens = source.match(/await openPage\(/g) || [];
	const withSink = source.match(/await openPage\(browser, pageFile, view, defaults, network, /g) || [];
	assert.ok(opens.length >= 3);
	assert.equal(withSink.length, opens.length, 'every page the smoke opens records into the same sink');
});
