import * as path from 'node:path';
import { after as nodeTestAfter } from 'node:test';
import Module = require('module');

type ConfigStore = Record<string, unknown>;

type VscodeMockState = {
	/** User-level (global) settings. */
	config: ConfigStore;
	/** Workspace-level settings, as a repository's `.vscode/settings.json` would set them. */
	workspaceConfig: ConfigStore;
	workspaceFolders: Array<{ uri: { fsPath: string; scheme?: string; toString: () => string } }> | undefined;
	isTrusted: boolean;
	clipboardText: string;
	clipboardThrow: boolean;
	lastInfoMessages: string[];
	lastWarningMessages: string[];
	lastErrorMessages: string[];
	nextPick: string | undefined;
	extensions: Record<string, unknown>;
	l10nBundle: Record<string, string> | null;
	language: string;
};

const state: VscodeMockState = {
	config: {},
	workspaceConfig: {},
	workspaceFolders: undefined,
	isTrusted: true,
	clipboardText: '',
	clipboardThrow: false,
	lastInfoMessages: [],
	lastWarningMessages: [],
	lastErrorMessages: [],
	nextPick: undefined,
	extensions: {},
	l10nBundle: null,
	language: 'en'
};

function normalizeGetKey(key: string): string {
	return String(key ?? '').trim();
}

function hasOwn(store: ConfigStore, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(store, key);
}

function createConfiguration(section: string) {
	const fullKeyOf = (key: string) => section ? `${section}.${normalizeGetKey(key)}` : normalizeGetKey(key);
	return {
		// Like VS Code, get() returns the merged value: a workspace value wins over the user's.
		get<T>(key: string, defaultValue?: T): T {
			const fullKey = fullKeyOf(key);
			if (hasOwn(state.workspaceConfig, fullKey)) {
				return state.workspaceConfig[fullKey] as T;
			}
			if (hasOwn(state.config, fullKey)) {
				return state.config[fullKey] as T;
			}
			return defaultValue as T;
		},
		inspect<T>(key: string): { key: string; globalValue?: T; workspaceValue?: T } {
			const fullKey = fullKeyOf(key);
			return {
				key: fullKey,
				globalValue: hasOwn(state.config, fullKey) ? state.config[fullKey] as T : undefined,
				workspaceValue: hasOwn(state.workspaceConfig, fullKey) ? state.workspaceConfig[fullKey] as T : undefined,
			};
		},
		async update(key: string, value: unknown, _target?: unknown): Promise<void> {
			const fullKey = section ? `${section}.${normalizeGetKey(key)}` : normalizeGetKey(key);
			state.config[fullKey] = value;
		}
	};
}

function consumeNextPick(): string | undefined {
	const p = state.nextPick;
	state.nextPick = undefined;
	return p;
}

function showMessage(kind: 'info' | 'warn' | 'error', message: string, _optionsOrItem?: any, ...items: any[]): Promise<string | undefined> {
	if (kind === 'info') {
		state.lastInfoMessages.push(message);
	}
	if (kind === 'warn') {
		state.lastWarningMessages.push(message);
	}
	if (kind === 'error') {
		state.lastErrorMessages.push(message);
	}

	const pick = consumeNextPick();
	if (typeof pick === 'string') {
		return Promise.resolve(pick);
	}

	// If no explicit nextPick, default to undefined (no selection).
	void items;
	return Promise.resolve(undefined);
}

function attachMock(target: any): void {
	if (target.__mock) {
		target.__mock.reset();
		return;
	}

	target.__mock = {
		state,
		reset(): void {
			state.config = {};
			state.workspaceConfig = {};
			state.workspaceFolders = undefined;
			state.isTrusted = true;
			state.clipboardText = '';
			state.clipboardThrow = false;
			state.lastInfoMessages = [];
			state.lastWarningMessages = [];
			state.lastErrorMessages = [];
			state.nextPick = undefined;
			state.extensions = {};
			state.l10nBundle = null;
			state.language = 'en';
		},
		setConfig(values: ConfigStore): void {
			state.config = { ...values };
		},
		/** Workspace-level values, layered over setConfig()'s user-level values by get(). */
		setWorkspaceConfig(values: ConfigStore): void {
			state.workspaceConfig = { ...values };
		},
		setWorkspaceFolders(folders: Array<{ fsPath: string; uriString?: string; scheme?: string }>): void {
			state.workspaceFolders = folders.map((f) => ({
				uri: {
					fsPath: f.fsPath,
					scheme: f.scheme ?? 'file',
					toString: () => f.uriString ?? `file://${f.fsPath.replace(/\\/g, '/')}`
				}
			}));
		},
		setIsTrusted(trusted: boolean): void {
			state.isTrusted = trusted;
		},
		setNextPick(value: string | undefined): void {
			state.nextPick = value;
		},
		setClipboardThrow(shouldThrow: boolean): void {
			state.clipboardThrow = shouldThrow;
		},
		setL10nBundle(bundle: Record<string, string> | null): void {
			state.l10nBundle = bundle;
		},
		setLanguage(language: string): void {
			state.language = language;
		}
	};

	target.ConfigurationTarget = target.ConfigurationTarget ?? { Global: 1 };
	target.ExtensionMode = target.ExtensionMode ?? { Production: 1, Development: 2, Test: 3 };
	target.ProgressLocation = target.ProgressLocation ?? { Notification: 15 };
	target.ViewColumn = target.ViewColumn ?? { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 };
	target.UIKind = target.UIKind ?? { Desktop: 1, Web: 2 };

	// l10n mock: mirrors real VS Code behavior for key-based calls — without a
	// bundle (the default) t() returns the raw key; setL10nBundle() simulates a
	// loaded l10n/bundle.l10n.<lang>.json.
	target.l10n = target.l10n ?? {
		t: (key: string, ...args: Array<string | number | boolean>): string => {
			const template = state.l10nBundle?.[key];
			if (template === undefined) {
				return key;
			}
			return template.replace(/\{(\d+)\}/g, (match, index) =>
				Number(index) < args.length ? String(args[Number(index)]) : match);
		}
	};

	// Add Uri class for tests
	target.Uri = target.Uri ?? class Uri {
		static parse(uriString: string): any {
			try {
				const url = new URL(uriString);
				return {
					fsPath: url.pathname.replace(/^\/([a-zA-Z]:)/, '$1'), // Convert /C:/path to C:/path
					toString: () => uriString
				};
			} catch {
				// Fallback for non-URL strings
				return {
					fsPath: uriString,
					toString: () => uriString
				};
			}
		}
		static file(path: string): any {
			return {
				fsPath: path,
				scheme: 'file',
				toString: () => `file://${path.replace(/\\/g, '/')}`
			};
		}
		static joinPath(base: any, ...pathSegments: string[]): any {
			const basePath = typeof base === 'string' ? base : (base?.fsPath ?? base?.toString() ?? '');
			const joined = [basePath, ...pathSegments].join('/').replace(/\/+/g, '/');
			return { fsPath: joined, toString: () => joined };
		}
	};

	target.workspace = target.workspace ?? {};
	target.workspace.getConfiguration = createConfiguration;
	Object.defineProperty(target.workspace, 'workspaceFolders', {
		get() {
			return state.workspaceFolders;
		},
		set(folders: any) {
			state.workspaceFolders = folders;
		}
	});
	Object.defineProperty(target.workspace, 'isTrusted', {
		get() {
			return state.isTrusted;
		},
		set(trusted: boolean) {
			state.isTrusted = trusted;
		}
	});
	target.workspace.registerTextDocumentContentProvider = target.workspace.registerTextDocumentContentProvider
		?? ((_scheme: string, _provider: unknown) => ({ dispose: () => {} }));

	target.window = target.window ?? {};
	target.window.showInformationMessage = (message: string, optionsOrItem?: any, ...items: any[]) => showMessage('info', message, optionsOrItem, ...items);
	target.window.showWarningMessage = (message: string, optionsOrItem?: any, ...items: any[]) => showMessage('warn', message, optionsOrItem, ...items);
	target.window.showErrorMessage = (message: string, optionsOrItem?: any, ...items: any[]) => showMessage('error', message, optionsOrItem, ...items);
	target.window.showInputBox = async (_options?: any): Promise<string | undefined> => {
		return consumeNextPick();
	};
	target.window.showQuickPick = async (items: any[], _options?: any): Promise<any> => {
		const pick = consumeNextPick();
		if (typeof pick === 'string' && Array.isArray(items)) {
			return items.find((i: any) => (typeof i === 'string' ? i : i?.label) === pick);
		}
		return undefined;
	};
	target.window.withProgress = async (_options: any, task: () => any): Promise<any> => await task();
	target.window.createWebviewPanel = (_viewType: string, _title: string, _showOptions: any, _options?: any) => {
		const listeners: Record<string, ((...args: any[]) => any)[]> = {};
		const webviewPanel: any = {
			webview: {
				html: '',
				cspSource: 'test-csp',
				asWebviewUri: (uri: any) => uri,
				postMessage: async (msg: any) => { webviewPanel._lastPostedMessage = msg; return true; },
				onDidReceiveMessage: (listener: (msg: any) => any) => {
					if (!listeners['message']) { listeners['message'] = []; }
					listeners['message'].push(listener);
					return { dispose: () => {} };
				}
			},
			_lastPostedMessage: undefined as any,
			_simulateMessage: async (msg: any) => {
				for (const l of listeners['message'] ?? []) { await l(msg); }
			},
			reveal: () => {},
			onDidDispose: (listener: () => any) => {
				if (!listeners['dispose']) { listeners['dispose'] = []; }
				listeners['dispose'].push(listener);
				return { dispose: () => {} };
			},
			_simulateDispose: () => {
				for (const l of listeners['dispose'] ?? []) { l(); }
			},
			dispose: () => {
				webviewPanel._simulateDispose();
			}
		};
		return webviewPanel;
	};
	target.window.createOutputChannel = (_name: string) => ({
		appendLine(_line: string) {
			// no-op
		},
		dispose() {
			// no-op
		}
	});

	target.env = target.env ?? {};
	target.env.machineId = target.env.machineId ?? 'test-machine-id-0000000000000000';
	Object.defineProperty(target.env, 'language', {
		get() {
			return state.language;
		}
	});
	const clipboardImpl = {
		async writeText(text: string): Promise<void> {
			if (state.clipboardThrow) {
				throw new Error('clipboard write failed');
			}
			state.clipboardText = text;
		}
	};
	// In the extension host, vscode.env.clipboard may already exist and may not be
	// writable. Best-effort override so tests can observe clipboardText.
	// Prefer overriding the `clipboard` property itself (getter), since `writeText`
	// can be read-only/non-writable.
	try {
		Object.defineProperty(target.env, 'clipboard', {
			get() {
				return clipboardImpl;
			},
			configurable: true
		});
	} catch {
		if (!target.env.clipboard) {
			try {
				target.env.clipboard = clipboardImpl;
			} catch {
				try {
					Object.defineProperty(target.env, 'clipboard', {
						value: clipboardImpl,
						configurable: true
					});
				} catch {
					// ignore
				}
			}
		}
	}

	// Patch writeText even when clipboard object already exists.
	try {
		(target.env.clipboard as any).writeText = clipboardImpl.writeText;
	} catch {
		try {
			Object.defineProperty(target.env.clipboard, 'writeText', {
				value: clipboardImpl.writeText,
				configurable: true
			});
		} catch {
			// ignore
		}
	}

	target.extensions = target.extensions ?? {};
	target.extensions.getExtension = target.extensions.getExtension ?? ((id: string) => {
		if (id === 'RobBos.ai-engineering-fluency' || id === 'RobBos.copilot-token-tracker') {
			return { isActive: true, packageJSON: { version: '0.0.0-test' }, activate: async () => {} };
		}
		return state.extensions[id] as any;
	});

	target.commands = target.commands ?? {};
	target.commands.getCommands = target.commands.getCommands ?? (async (_filterInternal?: boolean) => [
		'aiEngineeringFluency.refresh',
		'aiEngineeringFluency.showDetails',
		'aiEngineeringFluency.showChart',
		'aiEngineeringFluency.showMaturity',
		'aiEngineeringFluency.showReadiness',
		'aiEngineeringFluency.showFluencyLevelViewer',
		'aiEngineeringFluency.runLocalViewRegression',
		'aiEngineeringFluency.generateDiagnosticReport'
	]);

	target.MarkdownString = target.MarkdownString ?? class MarkdownString {
		value: string;
		isTrusted: boolean = false;
		supportThemeIcons: boolean = false;
		constructor(value?: string) {
			this.value = value ?? '';
		}
		appendMarkdown(value: string): any {
			this.value += value;
			return this;
		}
		appendText(value: string): any {
			this.value += value;
			return this;
		}
	};
}

const vscodeStub: any = {};
attachMock(vscodeStub);

const stubId = path.join(process.cwd(), '.vscode-test-stub.js');

// Seed module cache with our stub.
(require as any).cache[stubId] = {
	id: stubId,
	filename: stubId,
	loaded: true,
	exports: vscodeStub
};

const originalResolveFilename = (Module as any)._resolveFilename;

// Ensure `require('vscode')` resolves to our stub.
(Module as any)._resolveFilename = function (request: string, parent: any, isMain: boolean, options: any) {
	if (request === 'vscode') {
		return stubId;
	}
	// Webview code imports logo images, which esbuild inlines as data URLs; tsc leaves them as
	// require() calls that resolve against out/ where no images exist. Stub each as a fake data URL.
	const image = /\.(svg|png)$/i.exec(request);
	if (image) {
		const id = `__image_stub__:${request}`;
		if (!require.cache[id]) {
			const mime = image[1].toLowerCase() === 'svg' ? 'image/svg+xml' : 'image/png';
			const url = `data:${mime};base64,${Buffer.from(request.split('/').pop() ?? '').toString('base64')}`;
			require.cache[id] = { id, filename: id, loaded: true, exports: { __esModule: true, default: url } } as any;
		}
		return id;
	}
	return originalResolveFilename.call(this, request, parent, isMain, options);
};

// If vscode was already loaded (e.g., extension host), attach mocks to it too.
try {
	const existing = require('vscode');
	attachMock(existing);
} catch {
	// ignore
}

// Safety net: force exit after the limit if open handles (e.g. timers from
// imported extension code) prevent the process from exiting after tests.
// The timer is unref()'d so it won't keep the process alive on its own.
//
// A file still running its tests at the limit must fail: exiting 0 there made
// the runner report PASS with every remaining test silently dropped. The root
// after() hook is what tells the two cases apart, because it only runs once
// all of the file's tests have finished.
//
// Not armed in the `node --test` runner process itself: that process also
// `--require`s this shim, and an exit there silently ends a multi-file run -
// everything not yet finished is dropped, and no summary or coverage report
// (or coverage threshold) is ever reached.
// The per-file child processes node:test spawns carry NODE_TEST_CONTEXT.
const isTestRunnerParent = process.execArgv.includes('--test') && !process.env.NODE_TEST_CONTEXT;
if (!isTestRunnerParent) {
	const limitMs = Number(process.env.TEST_FILE_WATCHDOG_MS) || 120_000;
	let testsFinished = false;
	nodeTestAfter(() => {
		testsFinished = true;
	});
	setTimeout(() => {
		if (testsFinished) {
			process.exit(process.exitCode ?? 0);
		}
		process.stderr.write(`Test file watchdog: ${process.argv[1]} did not finish its tests within ${limitMs} ms; failing it. Speed up or split the file, or fix the hanging test.\n`);
		process.exit(1);
	}, limitMs).unref();
}

// Set up a minimal browser-like `window` global so webview utilities that
// call getWindowData() (modelUtils, formatUtils, etc.) work in Node.js tests.
// We populate the JSON config globals so tests that exercise model/estimator
// lookups get the real data rather than empty fallbacks.
(global as any).window = (global as any).window ?? {};
(global as any).window.__TOKEN_ESTIMATORS__ = require('../../../src/tokenEstimators.json');
(global as any).window.__MODEL_PRICING__    = require('../../../src/modelPricing.json');
(global as any).window.__TOOL_NAMES__       = require('../../../src/toolNames.json');
(global as any).window.__AUTOMATIC_TOOLS__  = require('../../../src/automaticTools.json');
