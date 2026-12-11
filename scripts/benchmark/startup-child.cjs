'use strict';
/*
 * One measured start of the built extension, run by startup-bench.cjs in a child process whose home
 * folder holds generated sessions. Loads <vscode-extension>/dist/extension.js with a stand-in for the
 * `vscode` module, activates it, and waits for its first full refresh. No editor is launched.
 *
 *   node startup-child.cjs <vscode-extension-dir> <storage-dir>
 *
 * Prints one `RESULT {json}` line.
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const childProcess = require('child_process');
const { performance, monitorEventLoopDelay } = require('perf_hooks');

const extDir = path.resolve(process.argv[2]);
const storageDir = path.resolve(process.argv[3]);
const bundle = path.join(extDir, 'dist', 'extension.js');
const TIMEOUT_MS = 180_000;

// ── Blocking calls ─────────────────────────────────────────────────────────
// Every synchronous fs / child_process call made by the extension on this thread, keyed by who made
// it. Counting, unlike timing, gives the same answer on a fast machine and a busy one. Worker threads
// have their own module instances, so what they do is not counted: blocking there is fine.

const blocking = new Map();

/** "readFileSync < outer function < its caller" for a stack inside the bundle, else undefined. */
function siteOf(name, stack) {
	const lines = stack.split('\n').slice(2);
	if (lines.some((l) => l.includes('node:internal/modules'))) { return undefined; } // require()
	const names = lines
		.filter((l) => l.includes('extension.js'))
		.map((l) => /at (?:async )?(?:new )?([\w$.<>]+) /.exec(l)?.[1])
		.filter((n) => n && n !== 'Object.<anonymous>')
		.slice(0, 2);
	return names.length > 0 ? [name, ...names].join(' < ') : undefined;
}

function countCalls(target) {
	for (const name of Object.keys(target)) {
		const original = target[name];
		if (!name.endsWith('Sync') || typeof original !== 'function') { continue; }
		const counted = function (...args) {
			const site = siteOf(name, new Error().stack);
			if (site) { blocking.set(site, (blocking.get(site) ?? 0) + 1); }
			return original.apply(this, args);
		};
		target[name] = Object.assign(counted, original); // keeps realpathSync.native and friends
	}
}

Error.stackTraceLimit = 30;
countCalls(fs);
countCalls(childProcess);

// ── A stand-in for `vscode` ────────────────────────────────────────────────

/** Answers any property access or call with itself, so API the benchmark does not care about is inert. */
function inert() {
	const self = new Proxy(function () { /* inert */ }, {
		get(_t, key) {
			if (key === 'then') { return undefined; } // not a promise
			if (key === Symbol.toPrimitive) { return () => ''; }
			if (key === Symbol.iterator) { return function* () { /* empty */ }; }
			return self;
		},
		set: () => true,
		apply: () => self,
		construct: () => self,
	});
	return self;
}

const disposable = { dispose() { /* nothing */ } };
const uri = (fsPath) => ({ fsPath, path: fsPath, scheme: 'file', toString: () => `file://${fsPath}`, with: () => uri(fsPath) });
const memento = () => {
	const store = new Map();
	return {
		get: (k, d) => (store.has(k) ? store.get(k) : d),
		update: async (k, v) => { store.set(k, v); },
		keys: () => [...store.keys()],
		setKeysForSync() { /* nothing */ },
	};
};

const log = [];
let onLog = () => { /* set by run() */ };
function logLine(line) { log.push(line); onLog(line); }
const channel = new Proxy({}, {
	get: (_t, key) => (key === 'then' ? undefined
		: ['append', 'appendLine', 'info', 'warn', 'error', 'debug', 'trace'].includes(key) ? (line) => logLine(String(line))
			: () => undefined),
});

/** An API namespace: `known` members, `onDid…` events, and inert for everything else. */
function namespace(known) {
	const rest = inert();
	return new Proxy(known, {
		get: (t, key) => (key in t ? t[key] : typeof key === 'string' && key.startsWith('onDid') ? () => disposable : rest[key]),
	});
}

class EventEmitter {
	constructor() { this.event = () => disposable; }
	fire() { /* nothing listens */ }
	dispose() { /* nothing */ }
}

const configuration = () => ({
	get: (_key, fallback) => fallback,
	has: () => false,
	inspect: () => undefined,
	update: async () => undefined,
});

// `inert` is its prototype rather than a proxy around it: the bundle copies the module's own members.
const vscode = Object.setPrototypeOf({
	EventEmitter,
	Uri: { file: uri, parse: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
	ExtensionMode: { Production: 1, Development: 2, Test: 3 },
	ExtensionKind: { UI: 1, Workspace: 2 },
	UIKind: { Desktop: 1, Web: 2 },
	StatusBarAlignment: { Left: 1, Right: 2 },
	ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
	MarkdownString: class { constructor(value = '') { this.value = value; } appendMarkdown(s) { this.value += s; return this; } appendText(s) { this.value += s; return this; } },
	ThemeColor: class { },
	Disposable: class { dispose() { /* nothing */ } static from() { return disposable; } },
	version: '1.120.0',
	env: namespace({ language: 'en', appName: 'Visual Studio Code', appRoot: storageDir, sessionId: `bench-${process.pid}`, machineId: 'bench', uiKind: 1, remoteName: undefined, isTelemetryEnabled: false }),
	extensions: namespace({ all: [], getExtension: () => undefined }),
	authentication: namespace({ getSession: async () => undefined, getAccounts: async () => [] }),
	commands: namespace({ registerCommand: () => disposable, executeCommand: async () => undefined }),
	window: namespace({
		createOutputChannel: () => channel,
		createStatusBarItem: () => ({ show() { /* nothing */ }, hide() { /* nothing */ }, dispose() { /* nothing */ } }),
		showInformationMessage: async () => undefined,
		showWarningMessage: async () => undefined,
		showErrorMessage: async () => undefined,
		registerWebviewPanelSerializer: () => disposable,
		state: { focused: true },
	}),
	workspace: namespace({ workspaceFolders: undefined, isTrusted: true, getConfiguration: configuration }),
	l10n: { t: (key) => key },
	lm: namespace({ tools: [], selectChatModels: async () => [] }),
}, inert());

const load = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : load.call(this, request, ...rest); };

// ── The measured start ─────────────────────────────────────────────────────

async function run() {
	fs.mkdirSync(storageDir, { recursive: true });
	const secrets = new Map();
	const context = {
		subscriptions: [],
		extensionUri: uri(extDir),
		extensionPath: extDir,
		extensionMode: 1,
		extension: { id: 'RobBos.ai-engineering-fluency', packageJSON: JSON.parse(fs.readFileSync(path.join(extDir, 'package.json'), 'utf8')) },
		globalStorageUri: uri(storageDir),
		storageUri: uri(storageDir),
		logUri: uri(storageDir),
		globalState: memento(),
		workspaceState: memento(),
		secrets: { get: async (k) => secrets.get(k), store: async (k, v) => { secrets.set(k, v); }, delete: async (k) => { secrets.delete(k); }, onDidChange: () => disposable },
		asAbsolutePath: (p) => path.join(extDir, p),
	};

	const extension = require(bundle);
	blocking.clear(); // only what happens from activation on
	const delay = monitorEventLoopDelay({ resolution: 10 });
	delay.enable();
	const busyStart = performance.eventLoopUtilization();
	const started = performance.now();
	const result = { firstPaintMs: null, sessions: null };

	const done = new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`no full refresh within ${TIMEOUT_MS / 1000}s`)), TIMEOUT_MS);
		onLog = (line) => {
			if (line.includes('Instant first paint')) { result.firstPaintMs = performance.now() - started; }
			const m = /Full refresh .* completed in .*?: (\d+) session file/.exec(line);
			if (!m) { return; }
			clearTimeout(timer);
			result.sessions = Number(m[1]);
			resolve();
		};
	});
	await Promise.all([extension.activate(context), done]);
	result.busyMs = performance.eventLoopUtilization(busyStart).active;
	result.worstStallMs = delay.max / 1e6;
	result.blocking = Object.fromEntries([...blocking].sort((a, b) => b[1] - a[1]));

	// The next start reads the snapshot this one saves, right after the line waited for above.
	const snapshot = path.join(storageDir, 'cache_prod.snapshot.json');
	for (let i = 0; i < 100 && !fs.existsSync(snapshot); i++) { await new Promise((r) => setTimeout(r, 100)); }
	console.log(`RESULT ${JSON.stringify(result)}`);
}

process.on('unhandledRejection', (e) => { logLine(`unhandledRejection ${e?.stack ?? e}`); });
run().then(() => process.exit(0), (e) => {
	console.error(`${e?.stack ?? e}\nLast log lines:\n${log.slice(-25).join('\n')}`);
	process.exit(1);
});
