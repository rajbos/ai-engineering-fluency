/**
 * Runs the real extension headlessly: activates it over the bundled sample sessions, opens every view
 * through its command, and disposes it. The tracker is split over many classes that reach each
 * other through host interfaces, so this is what notices a link that only breaks at runtime.
 */
import './vscode-shim-register';
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import vscode = require('vscode');
import { makeTmpFixtureDir } from './tmpFixtureDirs';

type Handler = (...args: unknown[]) => unknown;

interface FakePanel {
	viewType: string;
	disposed: boolean;
	viewColumn: number;
	visible: boolean;
	posted: { command?: string }[];
	send(message: object): Promise<void>;
	dispose(): void;
	webview: { html: string };
}

/** The `vscode` surface activation needs beyond the shared shim. */
function installHost(): { commands: Map<string, Handler>; panels: FakePanel[]; output: string[] } {
	const commands = new Map<string, Handler>();
	const panels: FakePanel[] = [];
	const output: string[] = [];
	const disposable = { dispose: () => undefined };
	const api = vscode as unknown as Record<string, Record<string, unknown>>;
	const install = (namespace: string, members: Record<string, unknown>): void => {
		api[namespace] = Object.assign(api[namespace] ?? {}, members);
	};
	install('commands', {
		registerCommand: (id: string, handler: Handler) => { commands.set(id, handler); return disposable; },
		executeCommand: async (id: string, ...args: unknown[]) => commands.get(id)?.(...args),
	});
	install('window', {
		createOutputChannel: () => ({ appendLine: (line: string) => { output.push(line); }, append: () => undefined, show: () => undefined, dispose: () => undefined }),
		createStatusBarItem: () => ({ text: '', show: () => undefined, hide: () => undefined, dispose: () => undefined }),
		onDidChangeWindowState: () => disposable,
		onDidChangeActiveColorTheme: () => disposable,
		createWebviewPanel: (viewType: string) => {
			let onMessage: Handler = () => undefined;
			let onDispose: Handler = () => undefined;
			const panel = {
				viewType, disposed: false, viewColumn: 1, visible: true, active: true, title: '', posted: [] as object[],
				webview: {
					html: '', cspSource: 'test:', asWebviewUri: (uri: unknown) => uri,
					postMessage: async (message: object) => { panel.posted.push(message); return true; },
					onDidReceiveMessage: (handler: Handler) => { onMessage = handler; return disposable; },
				},
				reveal: () => undefined,
				onDidChangeViewState: () => disposable,
				onDidDispose: (handler: Handler) => { onDispose = handler; return disposable; },
				dispose: () => { if (!panel.disposed) { panel.disposed = true; onDispose(); } },
				send: async (message: object) => { await onMessage(message); },
			};
			panels.push(panel);
			return panel;
		},
	});
	install('workspace', {
		onDidChangeConfiguration: () => disposable,
		onDidChangeWorkspaceFolders: () => disposable,
		onDidGrantWorkspaceTrust: () => disposable,
	});
	install('authentication', { getSession: async () => undefined, getAccounts: async () => [], onDidChangeSessions: () => disposable });
	install('extensions', { getExtension: () => undefined, all: [], onDidChange: () => disposable });
	install('env', { appName: 'Visual Studio Code', machineId: 'm', sessionId: 's', uriScheme: 'vscode', remoteName: undefined });
	install('lm', { tools: [], selectChatModels: async () => [] });
	const values: Record<string, unknown> = {
		version: '1.100.0', UIKind: { Desktop: 1, Web: 2 }, StatusBarAlignment: { Left: 1, Right: 2 },
		ThemeColor: class { constructor(readonly id: string) {} },
		MarkdownString: class { value = ''; isTrusted = false; supportHtml = false; supportThemeIcons = false; appendMarkdown(text: string) { this.value += text; return this; } appendText(text: string) { this.value += text; return this; } },
		RelativePattern: class {}, EventEmitter: class { event = () => disposable; fire() { /* no listeners */ } dispose() { /* nothing held */ } },
	};
	for (const [name, value] of Object.entries(values)) { (vscode as unknown as Record<string, unknown>)[name] ??= value; }
	return { commands, panels, output };
}

/** Points every location the extension discovers sessions in at an empty folder. */
function useEmptyHome(home: string): () => void {
	const names = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME'];
	const saved = names.map(name => [name, process.env[name]] as const);
	for (const name of names) { process.env[name] = home; }
	return () => {
		for (const [name, value] of saved) {
			if (value === undefined) { delete process.env[name]; } else { process.env[name] = value; }
		}
	};
}

/** Copies the bundled sample chat sessions, moved in time so the newest one is from today. */
function copySampleSessions(home: string): string {
	const source = path.resolve(__dirname, '../../../../test/fixtures/sample-session-data/chatSessions');
	const target = path.join(home, 'sample');
	fs.mkdirSync(target);
	const files = fs.readdirSync(source).map(name => ({ name, text: fs.readFileSync(path.join(source, name), 'utf8') }));
	const timestamps = files.flatMap(file => file.text.match(/\b1\d{12}\b/g) ?? []).map(Number);
	const shift = Date.now() - 60_000 - Math.max(...timestamps);
	for (const file of files) {
		fs.writeFileSync(path.join(target, file.name), file.text.replace(/\b1\d{12}\b/g, value => String(Number(value) + shift)));
	}
	return target;
}

function createContext(home: string): vscode.ExtensionContext {
	const memento = () => {
		const store = new Map<string, unknown>();
		return { get: (key: string, fallback?: unknown) => store.get(key) ?? fallback, update: async (key: string, value: unknown) => { store.set(key, value); }, keys: () => [...store.keys()], setKeysForSync: () => undefined };
	};
	const root = path.resolve(__dirname, '../../../..');
	return {
		subscriptions: [], globalState: memento(), workspaceState: memento(),
		secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined, onDidChange: () => ({ dispose: () => undefined }) },
		extensionUri: vscode.Uri.file(root), extensionPath: root, extensionMode: 3,
		extension: { id: 'RobBos.ai-engineering-fluency', packageJSON: { version: '0.0.0' } },
		globalStorageUri: vscode.Uri.file(path.join(home, 'storage')), storageUri: vscode.Uri.file(path.join(home, 'workspace')),
		logUri: vscode.Uri.file(path.join(home, 'logs')), asAbsolutePath: (relative: string) => path.join(root, relative),
	} as unknown as vscode.ExtensionContext;
}

const VIEWS: [command: string, bundle: string][] = [
	['showDetails', 'details.js'],
	['showChart', 'chart.js'],
	['showUsageAnalysis', 'usage.js'],
	['showMaturity', 'maturity.js'],
	['showFluencyLevelViewer', 'fluency-level-viewer.js'],
	['showEnvironmental', 'environmental.js'],
	['showEfficiency', 'efficiency.js'],
	['generateDiagnosticReport', 'diagnostics.js'],
];

async function waitFor(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 60_000;
	while (!condition()) {
		assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
		await new Promise(resolve => setTimeout(resolve, 25));
	}
}

test('activates, opens every view through its command, refreshes it, and disposes cleanly', async () => {
	const home = fs.realpathSync(makeTmpFixtureDir('extension-activation-'));
	const restoreEnv = useEmptyHome(home);
	const { commands, panels, output } = installHost();
	const context = createContext(home);
	(vscode as unknown as { __mock: { setConfig(values: object): void } }).__mock.setConfig({ 'aiEngineeringFluency.sampleDataDirectory': copySampleSessions(home) });
	const rejections: unknown[] = [];
	const onRejection = (reason: unknown): void => { rejections.push(reason); };
	process.on('unhandledRejection', onRejection);
	try {
		assert.equal(os.homedir(), home, 'must never read the real session logs');
		// Loaded after the home folder is redirected, because some modules resolve it once.
		const extension = await import('../../src/extension.js');
		const api = await extension.activate(context);
		assert.equal(typeof api.registerButton, 'function');
		assert.equal(typeof api.openSessionLog, 'function');

		for (const [command, bundle] of VIEWS) {
			const handler = commands.get(`aiEngineeringFluency.${command}`);
			assert.ok(handler, `${command} is registered`);
			const before = panels.length;
			await handler();
			assert.equal(panels.length, before + 1, `${command} opens one panel`);
			const panel = panels[before];
			await waitFor(() => panel.webview.html.includes(bundle), `${command} to render ${bundle}`);
			assert.match(panel.webview.html, /window\.__MODEL_PRICING__=/, `${command} gets the shared scripts`);
			await panel.send({ command: 'refresh' });
		}

		await waitFor(() => output.some(line => line.includes('sample')), 'the sample sessions to be used');
		const details = panels[0].webview.html.match(/window\.__INITIAL_DETAILS__ = (.*);<\/script>/);
		assert.ok(details, 'Details embeds its data');
		assert.ok(JSON.parse(details[1]).last30Days.tokens > 0, 'the sample sessions are counted');

		// A button registered while the views are open is pushed to each of them.
		const registration = api.registerButton({ id: 'test', label: 'Test' }, () => undefined);
		for (const panel of panels) {
			assert.ok(panel.posted.some(message => message.command === 'extensionPointButtonsUpdated'), `${panel.viewType} gets the new button`);
		}
		registration.dispose();

		// Clear Cache drops every shared number and reads the sessions again.
		const before = panels[0].posted.length;
		await commands.get('aiEngineeringFluency.clearCache')?.();
		assert.ok(output.some(line => line.includes('Token statistics reloaded successfully.')), 'the clear ends in a full reload');
		assert.ok(panels[0].posted.length > before || panels[0].webview.html.includes('__INITIAL_DETAILS__'), 'Details shows numbers again');

		for (const subscription of [...context.subscriptions].reverse()) { subscription.dispose(); }
		assert.ok(panels.every(panel => panel.disposed), 'every panel is disposed with the extension');
		await new Promise(resolve => setTimeout(resolve, 100));
		assert.deepEqual(rejections, []);
		assert.deepEqual(output.filter(line => /\b(TypeError|ReferenceError|is not a function|Cannot read propert)/.test(line)), []);
	} finally {
		process.off('unhandledRejection', onRejection);
		restoreEnv();
	}
});
