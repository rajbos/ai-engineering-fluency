/// <reference path="../../src/types/jsdom.d.ts" />
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { JSDOM } from 'jsdom';

/**
 * End-to-end message-flow tests for the Diagnostics webview (part of the Item 3 audit of the
 * other five webviews after PR #1919's shared-handler fix).
 *
 * The host sends `backendStorageInfoLoaded` *before* the slower `diagnosticDataLoaded` message
 * (see `sendBackendStorageInfoEarly` in extension.ts) specifically so the Backend Storage tab
 * can populate early. Because the webview's own `bootstrap()` awaits a dynamic import before it
 * builds the DOM (`renderLayout`), that early message can genuinely arrive before the layout —
 * and its containers — exist. These tests bundle and execute the *real*
 * `src/webview/diagnostics/main.ts` in jsdom to prove that an early arrival is captured (not
 * silently dropped) and is not subsequently discarded by the first full render.
 */

// Compiled tests live at <ext>/out/vscode-extension/test/unit, so four levels up is <ext>.
const EXT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const ENTRY = path.join(EXT_ROOT, 'src', 'webview', 'diagnostics', 'main.ts');

let bundlePromise: Promise<string> | undefined;

function bundleDiagnosticsWebview(): Promise<string> {
	bundlePromise ??= esbuild.build({
		entryPoints: [ENTRY],
		bundle: true,
		write: false,
		format: 'iife',
		platform: 'browser',
		target: 'es2020',
		nodePaths: [path.join(EXT_ROOT, 'node_modules')],
		loader: { '.css': 'text', '.svg': 'dataurl', '.png': 'dataurl' },
		logLevel: 'silent',
	}).then((result) => result.outputFiles[0].text);
	return bundlePromise;
}

function buildInitialData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		report: 'Diagnostic Report\n==================',
		sessionFiles: [],
		detailedSessionFiles: [],
		cacheInfo: { size: 0, sizeInMB: 0, lastUpdated: null, location: 'VS Code Global State', storagePath: null },
		backendStorageInfo: null,
		backendConfigured: false,
		isDebugMode: false,
		globalStateCounters: {
			openCount: 0, unknownMcpOpenCount: 0, fluencyBannerDismissed: false,
			unknownMcpDismissedVersion: '', efficiencyTabBannerDismissed: false,
		},
		githubAuth: { authenticated: false },
		sessionFolders: [],
		displaySettings: { showTokens: true, showCost: true, monthlyBudget: null },
		quotaEntitlements: null,
		skillCallsByEditor: null,
		otelComparison: null,
		...overrides,
	};
}

function configuredBackendStorageInfo(): Record<string, unknown> {
	return {
		azure: {
			enabled: true, isConfigured: true, storageAccount: 'myuniquestorageaccount', subscriptionId: 'sub-1',
			resourceGroup: 'rg-1', aggTable: 'agg', eventsTable: 'events', authMode: 'entraId',
			sharingProfile: 'team', lastSyncTime: null, deviceCount: 1, sessionCount: 10, recordCount: 5,
		},
		teamServer: {
			enabled: false, isConfigured: false, endpointUrl: '', sharingProfile: 'team',
			lastSyncTime: null, fluencyLastSyncTime: null, sessionCount: 0,
		},
	};
}

interface Harness {
	window: any;
	posted: any[];
	post: (message: Record<string, unknown>) => void;
	postSync: (message: Record<string, unknown>) => void;
	text: (selector: string) => string | null;
	settle: () => Promise<void>;
}

/**
 * The locale every webview test renders under.
 *
 * A bare `toLocaleString()` resolves against the *realm's* default locale, and the realm here is
 * Node — so without this pin these tests would format numbers and dates using the host's Windows
 * regional format (`en-NL` on a Dutch machine → "2.000"). A real webview is a Chromium renderer,
 * whose locale comes from VS Code's display language and ignores the Windows regional format
 * entirely (`en-GB` on that same machine → "2,000"). Pinning keeps the tests deterministic
 * everywhere *and* keeps them describing what the shipped webview actually renders; English
 * locales agree on the comma thousands separator, so assertions on it are safe to hardcode.
 *
 * Dates are a different story: en-US renders 1/2/2026 where en-GB renders 02/01/2026. Assert on
 * formatted dates only if you accept this pinned locale as the contract.
 */
const WEBVIEW_TEST_LOCALE = 'en-US'; // No change needed, already correct

/**
 * Makes locale-less `toLocale*()` calls inside the jsdom realm resolve to {@link WEBVIEW_TEST_LOCALE}
 * instead of the host's locale. Must run before the bundle is evaluated.
 */
function pinRealmLocale(window: any): void {
	const pin = (proto: any, method: string): void => {
		const original = proto[method];
		proto[method] = function (this: unknown, locales?: unknown, options?: unknown) {
			return original.call(this, locales ?? WEBVIEW_TEST_LOCALE, options);
		};
	};
	pin(window.Number.prototype, 'toLocaleString');
	pin(window.Date.prototype, 'toLocaleString');
	pin(window.Date.prototype, 'toLocaleDateString');
	pin(window.Date.prototype, 'toLocaleTimeString');
}

/**
 * Boots the bundled webview in jsdom. `initialData` mirrors `window.__INITIAL_DIAGNOSTICS__`.
 * Unlike the usage-panel harness, this does NOT await settling before returning — callers that
 * need to dispatch a message *before* `bootstrap()`'s pending dynamic import resolves (i.e.
 * before `renderLayout` has run) must do so immediately, then call `settle()` themselves.
 */
function bootWebviewUnsettled(initialData: Record<string, unknown> | null, savedState?: Record<string, unknown>): Harness {
	const bundle = getSyncBundle();
	const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
		runScripts: 'outside-only',
		pretendToBeVisual: true,
		url: 'https://example.org/',
	});
	const window = dom.window as any;
	pinRealmLocale(window); // No change needed, already called
	const posted: any[] = [];
	window.acquireVsCodeApi = () => ({
		postMessage: (message: unknown) => { posted.push(message); },
		getState: () => savedState,
		setState: () => undefined,
	});
	// jsdom's ElementInternals is a stub; <vscode-button> calls setFormValue on it.
	window.HTMLElement.prototype.attachInternals = () => ({
		setFormValue() { /* no-op */ }, setValidity() { /* no-op */ }, form: null, states: new Set(), role: null,
	});
	if (initialData) { window.__INITIAL_DIAGNOSTICS__ = initialData; }

	window.eval(bundle);

	const settle = async (): Promise<void> => {
		for (let i = 0; i < 20; i++) { await new Promise((resolve) => setImmediate(resolve)); }
	};

	return {
		window,
		posted,
		settle,
		post: (message) => {
			const event = new window.MessageEvent('message', { data: message, origin: window.location.origin });
			Object.defineProperty(event, 'source', { value: {} });
			window.dispatchEvent(event);
		},
		// Alias kept distinct from `post` to make call sites self-documenting about intent:
		// dispatched synchronously, immediately after boot, before any await has run.
		postSync(message) {
			this.post(message);
		},
		text: (selector) => {
			const el = window.document.querySelector(selector);
			return el ? el.textContent.replace(/\s+/g, ' ').trim() : null;
		},
	};
}

let syncBundle: string | undefined;
function getSyncBundle(): string {
	if (syncBundle === undefined) { throw new Error('Bundle not preloaded — call preloadBundle() first'); }
	return syncBundle;
}
async function preloadBundle(): Promise<void> {
	syncBundle ??= await bundleDiagnosticsWebview();
}

test('API Quota lists account budgets through the shared renderer and follows live updates', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({
		accountBudgets: [
			{ accountId: '1', label: 'octo-personal', status: 'ok', balance: { budgetUsd: 39, budgetAiCredits: 3900, remainingAiCredits: 1500, usedAiCredits: 2400, pctAvailable: 38.5 } },
			{ accountId: '2', label: 'octo-work', status: 'unavailable', reason: 'no-session' },
		],
	}));
	await harness.settle();

	const list = (): any => harness.window.document.getElementById('diag-account-budgets');
	assert.ok(list().textContent.includes('GitHub accounts in VS Code'));
	assert.ok(list().textContent.includes('$24.00 / $39.00 used'));
	assert.ok(list().textContent.includes('Sign in with this account from the Accounts menu'));
	assert.ok(list().innerHTML.includes('width:61.50%'), 'same usage bar as the Billing tab');

	harness.post({ command: 'accountBudgetsUpdated', accountBudgets: [{ accountId: '3', label: 'octo-new', status: 'no-quota' }] });
	await harness.settle();
	assert.ok(list().textContent.includes('octo-new'));
	assert.ok(!list().textContent.includes('octo-personal'));
});

test('diagnostics action buttons post exactly once, whether the click lands on the button or a child span', async () => {
	await preloadBundle();
	const buttons: Array<{ id: string; command: string }> = [
		{ id: 'btn-clear-cache', command: 'clearCache' },
		{ id: 'btn-clear-cache-tab', command: 'clearCache' },
		{ id: 'btn-reset-insights-tab', command: 'resetInsightsState' },
		{ id: 'btn-reset-debug-counters', command: 'resetDebugCounters' },
		{ id: 'btn-reset-discovered-editors', command: 'resetDiscoveredEditors' },
	];
	for (const { id, command } of buttons) {
		for (const clickOn of ['button', 'span']) {
			const harness = bootWebviewUnsettled(buildInitialData({ isDebugMode: true }));
			await harness.settle();
			const button = harness.window.document.getElementById(id);
			assert.ok(button, `${id} must render`);
			const clickTarget = clickOn === 'span' ? button.querySelector('span') : button;
			assert.ok(clickTarget, `${id} must have a ${clickOn}`);
			clickTarget.click();
			assert.equal(
				harness.posted.filter((message) => message.command === command).length,
				1,
				`${id}: a click on the ${clickOn} must post ${command} exactly once`,
			);
		}
	}
});

test('clear cache shows progress on the clicked button and recovers when the host confirms', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData());
	await harness.settle();
	const button = harness.window.document.getElementById('btn-clear-cache');
	button.querySelector('span').click();
	assert.equal(button.disabled, true);
	assert.match(button.textContent, /Clearing/);
	assert.ok(button.querySelector('span'), 'the progress state keeps its child spans');

	harness.post({ command: 'cacheCleared' });
	await harness.settle();
	assert.equal(button.disabled, false);
	assert.match(button.textContent, /Cache Cleared/);
});

test('Backend Storage tab renders normally when no early message arrives', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ backendStorageInfo: configuredBackendStorageInfo() }));
	await harness.settle();

	const rendered = harness.text('#tab-backend');
	assert.ok(rendered?.includes('Configured & Enabled'), `expected configured status, got: ${rendered}`);
});

test('Backend Storage tab shows the loading placeholder until data arrives', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData());
	await harness.settle();

	const rendered = harness.text('#tab-backend');
	assert.ok(rendered?.includes('Loading backend storage status'), `expected placeholder, got: ${rendered}`);
});

test('a backendStorageInfoLoaded message delivered before the layout renders is not discarded by the first paint', async () => {
	// The host sends this message as early as possible (sendBackendStorageInfoEarly), racing the
	// webview's own bootstrap() which awaits a dynamic import before building any DOM. Dispatching
	// synchronously right after eval — before the pending import microtask resolves — reproduces
	// that race deterministically: renderLayout() has not run yet, so no #tab-backend exists.
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ backendStorageInfo: null }));

	assert.equal(harness.window.document.getElementById('tab-backend'), null, 'layout must not exist yet');
	harness.postSync({ command: 'backendStorageInfoLoaded', backendStorageInfo: configuredBackendStorageInfo(), githubAuth: { authenticated: true, username: 'octocat' } });

	await harness.settle();

	const rendered = harness.text('#tab-backend');
	assert.ok(
		rendered?.includes('Configured & Enabled'),
		`the early message's data must survive into the first paint, got: ${rendered}`,
	);
	assert.ok(
		!rendered?.includes('Loading backend storage status'),
		'the first paint must not silently fall back to the placeholder once real data already arrived',
	);
});

test('a githubAuth value from an early backendStorageInfoLoaded message also survives the first paint', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ backendStorageInfo: null, githubAuth: { authenticated: false } }));

	harness.postSync({
		command: 'backendStorageInfoLoaded',
		backendStorageInfo: configuredBackendStorageInfo(),
		githubAuth: { authenticated: true, username: 'octocat' },
	});
	await harness.settle();

	const rendered = harness.text('#tab-github');
	assert.ok(rendered?.includes('octocat'), `expected the authenticated GitHub user to render, got: ${rendered}`);
});

test('a backendStorageInfoLoaded message delivered before the layout renders is not discarded by the first paint', async () => {
	// The host sends this message as early as possible (sendBackendStorageInfoEarly), racing the
	// webview's own bootstrap() which awaits a dynamic import before building any DOM. Dispatching
	// synchronously right after eval — before the pending import microtask resolves — reproduces
	// that race deterministically: renderLayout() has not run yet, so no #tab-backend exists.
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ backendStorageInfo: null }));

	assert.equal(harness.window.document.getElementById('tab-backend'), null, 'layout must not exist yet');
	harness.postSync({ command: 'backendStorageInfoLoaded', backendStorageInfo: configuredBackendStorageInfo(), githubAuth: { authenticated: true, username: 'octocat' } });

	await harness.settle();

	const rendered = harness.text('#tab-backend');
	assert.ok(
		rendered?.includes('Configured & Enabled'),
		`the early message's data must survive into the first paint, got: ${rendered}`,
	);
	assert.ok(
		!rendered?.includes('Loading backend storage status'),
		'the first paint must not silently fall back to the placeholder once real data already arrived',
	);
});

test('Diagnostics navigation and buttons remain interactive while session files are being analyzed', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ detailedSessionFiles: [] }));
	await harness.settle();

	harness.post({ command: 'sessionFilesLoadProgress', processed: 40, total: 500 });
	const doc = harness.window.document;
	assert.match(harness.text('#session-loading-subtext') ?? '', /40 \/ 500/);
	(doc.querySelector('.group-tab[data-group="settings"]') as HTMLButtonElement).click();
	assert.ok(doc.querySelector('.group-tab[data-group="settings"]')?.classList.contains('active'));
	(doc.getElementById('btn-issue') as HTMLButtonElement).click();
	assert.equal(harness.posted.at(-1)?.command, 'openIssue');
});

test('Usage Sources tab shows a detecting message while comparison data is still loading', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ otelComparison: undefined }));
	await harness.settle();

	const rendered = harness.text('#tab-otel-delta');
	assert.ok(rendered?.includes('OpenTelemetry Detection Running'), `expected detecting title, got: ${rendered}`);
	assert.ok(rendered?.includes('Detecting Copilot CLI OpenTelemetry export data'), `expected detecting body, got: ${rendered}`);
});

/** querySelectorAll as a typed array (the jsdom typings used here do not make NodeList iterable). */
function elements(root: { querySelectorAll(selector: string): unknown }, selector: string): Element[] {
	return Array.from(root.querySelectorAll(selector) as ArrayLike<Element>);
}

function usageComparison(): Record<string, unknown> {
	const row = (overrides: Record<string, unknown>): Record<string, unknown> => ({
		file: 'f', models: ['claude-opus-5.5'], lastActivity: null, storeTokens: null, otelTokens: 0, fileTokens: null, fileSource: null,
		reportedSource: 'otel', otelHasFusionCalls: false, ...overrides,
	});
	const sessions = [
		row({ sessionId: 'aaaaaaaa-0000-4000-8000-000000000001', storeTokens: 1_000_000, otelTokens: 48_400_000, reportedTokens: 48_400_000 }),
		row({ sessionId: 'bbbbbbbb-0000-4000-8000-000000000002', storeTokens: 2_000_000, otelTokens: 2_000_000, fileTokens: 2_000_000, fileSource: 'shutdown', reportedTokens: 2_000_000, reportedSource: 'store' }),
		row({ sessionId: 'cccccccc-0000-4000-8000-000000000003', models: ['<img src=x onerror=alert(1)>'], otelTokens: 0, fileTokens: 3_000_000, fileSource: 'usage-records', reportedTokens: 3_000_000, reportedSource: 'usage-records', otelHasFusionCalls: true }),
	];
	return {
		otelDirExists: true, otelFileCount: 1, otelSessionsIndexed: 5, sessionsChecked: 40, sessionsMatched: 3,
		totalReportedTokens: 53_400_000, sessionsCrossChecked: 3, sessionsAgreeing: 1, addedByOtelTokens: 47_400_000,
		reportedBySource: { store: 1, otel: 1, shutdown: 0, 'usage-records': 1 },
		sessions,
	};
}

test('Usage Sources tab shows what each record holds and which one is reported, without framing it as missing data', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ otelComparison: usageComparison() }));
	await harness.settle();
	const doc = harness.window.document;
	const tab = doc.getElementById('tab-otel-delta')!;
	const text = tab.textContent ?? '';

	assert.match(text, /Where Copilot CLI Token Counts Come From/);
	assert.match(text, /reports the fullest one/);
	assert.match(text, /5 session\(s\) are in the OTel export; 3 of them match one of the 40 Copilot CLI session\(s\)/);
	assert.doesNotMatch(text, /Delta|Previous Estimate|missed/, 'the old estimate-versus-exact framing is gone');

	const cards = elements(tab, '.summary-card').map(card => (card.textContent ?? '').replace(/\s+/g, ' ').trim());
	assert.equal(cards.length, 4);
	assert.match(cards[0], /Sessions In The OTel Export 3/);
	assert.match(cards[1], /Reported Tokens 53\.4M/);
	assert.match(cards[2], /Records That Agree 1 of 3/);
	assert.match(cards[3], /Filled In By The OTel Export 47\.4M/);

	const rows = elements(tab, 'tbody tr');
	assert.equal(rows.length, 3);
	const cells = (row: Element): string[] => elements(row, 'th, td').map(cell => (cell.textContent ?? '').trim());
	assert.deepEqual(cells(rows[0]), ['aaaaaaaa', 'claude-opus-5.5', '1.0M', '48.4M', '—', '48.4M', 'OTel export', 'Billing table holds 2% of this session']);
	assert.deepEqual(cells(rows[1]).slice(2), ['2.0M', '2.0M', '2.0M', '2.0M', 'Billing table', 'Records agree']);
	assert.deepEqual(cells(rows[2]).slice(2), ['—', '0', '3.0M', '3.0M', 'Session file', 'OTel export holds 0% of this session (Fusion calls carry no token counts there)']);

	// A record holding part of the session is dimmed; the reported one and agreeing ones are not.
	const partial = (row: Element): string[] => elements(row, '.usage-source-partial').map(cell => (cell.textContent ?? '').trim());
	assert.deepEqual(partial(rows[0]), ['1.0M']);
	assert.deepEqual(partial(rows[1]), []);
	assert.deepEqual(partial(rows[2]), ['0']);

	assert.equal(tab.querySelector('img'), null, 'model names from the export are rendered as text');
	assert.match(cells(rows[2])[1], /<img src=x/);
});

test('Usage Sources tab renders from the host\'s dictionary, placeholders included', async () => {
	await preloadBundle();
	const localization = {
		'diagnostics.usageSources.tab': 'TAB-XX',
		'diagnostics.usageSources.title': 'TITLE-XX',
		'diagnostics.usageSources.explain': 'before {0} after <b>',
		'diagnostics.usageSources.col.reported': 'REPORTED-XX',
		'diagnostics.usageSources.col.note': 'NOTE-XX',
		'diagnostics.usageSources.counts': '{2}|{1}|{0}',
		'diagnostics.usageSources.card.agreeValue': '{0}/{1}',
		'diagnostics.usageSources.source.store': 'STORE-XX',
		'diagnostics.usageSources.source.otel': 'OTEL-XX',
		'diagnostics.usageSources.source.file': 'FILE-XX',
		'diagnostics.usageSources.note.agree': 'AGREE-XX',
		'diagnostics.usageSources.note.partial': '{0} => {1}',
		'diagnostics.usageSources.note.partialFusion': '{0} => {1} (fusion)',
	};
	const harness = bootWebviewUnsettled(buildInitialData({ otelComparison: usageComparison(), localization }));
	await harness.settle();
	const doc = harness.window.document;
	const tab = doc.getElementById('tab-otel-delta')!;
	const text = tab.textContent ?? '';

	assert.match(doc.querySelector('.tab[data-tab="otel-delta"]')?.textContent ?? '', /TAB-XX/);
	assert.match(text, /TITLE-XX/);
	assert.match(text, /before REPORTED-XX after <b>/, 'the column name is placed in the sentence, and translated text is not parsed as HTML');
	assert.equal(tab.querySelector('.info-box strong')?.textContent, 'REPORTED-XX');
	assert.match(text, /40\|3\|5/, 'placeholders may come in any order');
	assert.match(elements(tab, '.summary-card')[2].textContent ?? '', /1\/3/);

	const headers = elements(tab, 'thead th').map(th => (th.textContent ?? '').trim());
	assert.ok(headers.some(h => h.includes('REPORTED-XX')) && headers.some(h => h.includes('NOTE-XX')), `translated column headers, got: ${headers.join(' | ')}`);
	const rows = elements(tab, 'tbody tr').map(row => elements(row, 'th, td').map(cell => (cell.textContent ?? '').trim()));
	assert.deepEqual(rows[0].slice(6), ['OTEL-XX', 'STORE-XX => 2']);
	assert.deepEqual(rows[1].slice(6), ['STORE-XX', 'AGREE-XX']);
	assert.deepEqual(rows[2].slice(6), ['FILE-XX', 'OTEL-XX => 0 (fusion)']);
});

test('Usage Sources tab explains the export is optional when none is found', async () => {
	await preloadBundle();
	const empty = { ...usageComparison(), otelDirExists: false, otelFileCount: 0, otelSessionsIndexed: 0, sessionsMatched: 0, sessions: [] };
	const harness = bootWebviewUnsettled(buildInitialData({ otelComparison: empty }));
	await harness.settle();
	const text = harness.text('#tab-otel-delta') ?? '';
	assert.match(text, /The export is optional/);
	assert.match(text, /already exact wherever its billing table or the session's own log has them/);
	assert.match(text, /COPILOT_OTEL_FILE_EXPORTER_PATH/);
	assert.doesNotMatch(text, /instead of estimating/);
});

test('Usage Sources tab recomputes its cards for the chosen period', async () => {
	await preloadBundle();
	const comparison = usageComparison();
	(comparison.sessions as Array<Record<string, unknown>>)[1].lastActivity = new Date().toISOString();
	const harness = bootWebviewUnsettled(buildInitialData({ otelComparison: comparison }));
	await harness.settle();
	const doc = harness.window.document;
	const select = doc.getElementById('otel-delta-period') as HTMLSelectElement;
	select.value = 'today';
	select.dispatchEvent(new harness.window.Event('change'));

	const tab = doc.getElementById('tab-otel-delta')!;
	const cards = elements(tab, '.summary-card').map(card => (card.textContent ?? '').replace(/\s+/g, ' ').trim());
	assert.match(cards[0], /Sessions In The OTel Export 1/);
	assert.match(cards[1], /Reported Tokens 2\.0M/);
	assert.match(cards[2], /Records That Agree 1 of 1/);
	assert.match(cards[3], /Filled In By The OTel Export 0/);
	assert.equal(tab.querySelectorAll('tbody tr').length, 1);
});

test('restoring the Usage Sources tab reveals the Diagnostics leaf bar and marks it active', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData(), { activeTab: 'otel-delta' });
	await harness.settle();

	const doc = harness.window.document;
	const groupTab = doc.querySelector('.group-tab[data-group="diagnostics"]');
	const leafBar = doc.querySelector('.leaf-tabs[data-group="diagnostics"]');
	const otelTabButton = doc.querySelector('.tab[data-tab="otel-delta"]');
	const otelTabContent = doc.getElementById('tab-otel-delta');

	assert.ok(groupTab?.classList.contains('active'), 'expected the Diagnostics group tab to be active');
	assert.notEqual(leafBar?.style.display, 'none', 'expected the Diagnostics leaf tab bar to be visible');
	assert.ok(otelTabButton?.classList.contains('active'), 'expected the Usage Sources tab button to be active');
	assert.ok(otelTabContent?.classList.contains('active'), 'expected the Usage Sources tab content to be active');
});

test('a switchTab message (e.g. the What\'s New "Take me there" action) navigates to the requested tab and group', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData());
	await harness.settle();

	harness.post({ command: 'switchTab', tab: 'otel-delta' });
	await harness.settle();

	const doc = harness.window.document;
	assert.ok(doc.querySelector('.group-tab[data-group="diagnostics"]')?.classList.contains('active'), 'expected the Diagnostics group tab to be active');
	assert.ok(doc.querySelector('.tab[data-tab="otel-delta"]')?.classList.contains('active'), 'expected the Usage Sources tab button to be active');
	assert.ok(doc.getElementById('tab-otel-delta')?.classList.contains('active'), 'expected the Usage Sources tab content to be active');
});

test('a switchTab message that arrives before the layout renders still lands on the requested tab', async () => {
	// Mirrors the backendStorageInfoLoaded early-arrival tests above: the message listener is
	// registered before renderLayout() runs (bootstrap() awaits a dynamic import first), so a
	// switchTab request — e.g. from the What's New "Take me there" action — can legitimately
	// arrive before any tab button exists yet.
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData());

	assert.equal(harness.window.document.getElementById('tab-otel-delta'), null, 'layout must not exist yet');
	harness.postSync({ command: 'switchTab', tab: 'otel-delta' });

	await harness.settle();

	const doc = harness.window.document;
	assert.ok(doc.querySelector('.group-tab[data-group="diagnostics"]')?.classList.contains('active'), 'expected the Diagnostics group tab to be active');
	assert.ok(doc.querySelector('.tab[data-tab="otel-delta"]')?.classList.contains('active'), 'expected the Usage Sources tab button to be active');
});

test('a switchTab message naming an unknown tab is ignored rather than breaking navigation', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData());
	await harness.settle();

	harness.post({ command: 'switchTab', tab: 'not-a-real-tab' });
	await harness.settle();

	const doc = harness.window.document;
	assert.ok(doc.querySelector('.tab[data-tab="report"]')?.classList.contains('active'), 'expected the default report tab to remain active');
});

// --- Shared data tables -------------------------------------------------------------------

function diagSession(file: string, hoursAgo: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const at = new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString();
	return {
		file, size: 100, modified: at, interactions: 2, tokens: 1_000, contextReferences: {},
		firstInteraction: at, lastInteraction: at, editorSource: 'VS Code', title: file, ...overrides,
	};
}

function tableRows(harness: Harness, tableId: string): any[] {
	return Array.from(harness.window.document.querySelectorAll(`#data-table-root-${tableId} tbody tr`));
}

function cellTexts(harness: Harness, tableId: string, column: number): string[] {
	return tableRows(harness, tableId).map((row) => row.children[column]?.textContent.replace(/\s+/g, ' ').trim());
}

/** The last posted message, copied out of the jsdom realm so deepEqual compares plain objects. */
function lastPosted(harness: Harness): Record<string, unknown> {
	return { ...harness.posted.at(-1) };
}

function clickSort(harness: Harness, tableId: string, columnId: string): void {
	const button = harness.window.document.querySelector(`[data-table-id="${tableId}"][data-table-sort="${columnId}"]`);
	assert.ok(button, `expected a sort button for ${tableId}/${columnId}`);
	(button as HTMLButtonElement).click();
}

test('session table: newest first, children follow their parent in every sort order, and titles are escaped', async () => {
	await preloadBundle();
	const xssTitle = '<img src=x onerror=alert(1)>';
	const harness = bootWebviewUnsettled(buildInitialData({
		detailedSessionFiles: [
			diagSession('other.json', 2, { tokens: 1_000, title: xssTitle }),
			diagSession('child.json', 3, { tokens: 5_000, title: 'Child', parentInfo: { uuid: 'p', name: 'Parent', sessionFile: 'parent.json' } }),
			diagSession('parent.json', 1, { tokens: 100, title: 'Parent', childInfo: [{ uuid: 'c', name: 'Child', sessionFile: 'child.json' }], totalChildCount: 1 }),
		],
	}));
	await harness.settle();
	const tableId = 'diagnostics-sessions';

	const titles = () => tableRows(harness, tableId).map((row) => row.querySelector('a.session-file-link:not(.hierarchy-parent)')?.getAttribute('data-file'));
	assert.deepEqual(titles(), ['parent.json', 'child.json', 'other.json'], 'default order is newest first, child kept under its parent');
	assert.ok(tableRows(harness, tableId)[1].classList.contains('child-session-row'));
	assert.deepEqual(cellTexts(harness, tableId, 0), ['1', '2', '3']);

	clickSort(harness, tableId, 'tokens');
	assert.deepEqual(titles(), ['other.json', 'parent.json', 'child.json'], 'a child sorts with its parent, not by its own tokens');
	clickSort(harness, tableId, 'tokens');
	assert.deepEqual(titles(), ['parent.json', 'child.json', 'other.json']);

	const root = harness.window.document.getElementById(`data-table-root-${tableId}`);
	// Editor logos are <img class="editor-logo">; any other image would be the injected title.
	assert.equal(root.querySelector('img:not(.editor-logo)'), null, 'a session title must never become markup');
	assert.ok(root.textContent.includes(xssTitle));

	// Links keep working after the table re-rendered itself for the sort.
	(tableRows(harness, tableId)[0].querySelector('a.session-file-link') as HTMLAnchorElement).click();
	assert.deepEqual(lastPosted(harness), { command: 'openSessionFile', file: 'parent.json' });
	(tableRows(harness, tableId)[2].querySelector('a.view-formatted-link') as HTMLAnchorElement).click();
	assert.deepEqual(lastPosted(harness), { command: 'openFormattedJsonlFile', file: 'other.json' });
	(tableRows(harness, tableId)[1].querySelector('a.hierarchy-parent') as HTMLAnchorElement).click();
	assert.deepEqual(lastPosted(harness), { command: 'openSessionFile', file: 'parent.json' });
});

test('session table pages its rows and a filter change returns to the first page', async () => {
	await preloadBundle();
	const files = Array.from({ length: 12 }, (_, i) => diagSession(`s${i + 1}.json`, i + 1, { editorSource: i < 11 ? 'VS Code' : 'Cursor' }));
	const harness = bootWebviewUnsettled(buildInitialData({ detailedSessionFiles: files }));
	await harness.settle();
	const tableId = 'diagnostics-sessions';
	const doc = harness.window.document;

	assert.equal(tableRows(harness, tableId).length, 10);
	(doc.querySelector(`[data-table-id="${tableId}"][data-table-direction="next"]`) as HTMLButtonElement).click();
	assert.deepEqual(cellTexts(harness, tableId, 0), ['11', '12']);

	(doc.querySelector('.editor-panel[data-editor="VS Code"]') as HTMLElement).click();
	assert.equal(tableRows(harness, tableId).length, 10, 'filtering starts again at page 1');
	assert.match(doc.querySelector(`#data-table-root-${tableId} .data-table-page-info`)?.textContent ?? '', /1.*2/);
});

test('session folders table: most sessions first, a total footer, and links that survive a re-sort', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({
		report: 'Report',
		sessionFolders: [
			{ dir: '/a', count: 2, editorName: 'VS Code' },
			{ dir: '/b<i>', count: 5 },
		],
	}));
	await harness.settle();
	const tableId = 'diagnostics-session-folders';
	const doc = harness.window.document;

	assert.deepEqual(cellTexts(harness, tableId, 0), ['/b<i>', '/a']);
	assert.equal(doc.querySelector(`#data-table-root-${tableId} tbody i`), null);
	assert.equal(doc.querySelector(`#data-table-root-${tableId} tfoot`)?.textContent.replace(/\s+/g, ''), 'Total:7');
	assert.ok(tableRows(harness, tableId)[0].querySelector('.report-editor-link'), 'an unknown editor folder can be reported');

	clickSort(harness, tableId, 'folder');
	assert.deepEqual(cellTexts(harness, tableId, 0), ['/a', '/b<i>']);
	(tableRows(harness, tableId)[1].querySelector('.reveal-link') as HTMLAnchorElement).click();
	assert.deepEqual(lastPosted(harness), { command: 'revealPath', path: '/b<i>' });
	(tableRows(harness, tableId)[1].querySelector('.report-editor-link') as HTMLAnchorElement).click();
	assert.deepEqual(lastPosted(harness), { command: 'reportNewEditorPath', path: '/b<i>' });
});

test('Azure configuration details render as an unpaged key/value table', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ backendStorageInfo: configuredBackendStorageInfo() }));
	await harness.settle();
	const root = harness.window.document.getElementById('data-table-root-diagnostics-azure-config');

	assert.ok(root, 'expected the Azure configuration table');
	assert.equal(root.querySelector('thead'), null, 'key/value tables have no header row');
	assert.equal(root.querySelector('.data-table-pager, .data-table-summary'), null, 'key/value tables are not paged');
	const pairs = Array.from(root.querySelectorAll('tbody tr')).map((row: any) => [row.querySelector('th[scope="row"]')?.textContent, row.querySelector('td')?.textContent]);
	assert.deepEqual(pairs[0], ['Storage Account', 'myuniquestorageaccount']);
	assert.equal(pairs.length, 5);
});

test('the Research group is gone and the tabs that stayed sit in the Diagnostics group', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData());
	await harness.settle();
	const doc = harness.window.document;

	assert.equal(doc.querySelector('[data-group="research"]'), null);
	const leafTabs = Array.from(doc.querySelectorAll('.leaf-tabs[data-group="diagnostics"] .tab')).map((tab: any) => tab.dataset.tab);
	assert.deepEqual(leafTabs, ['report', 'sessions', 'cache', 'path-analyzer', 'model-usage', 'otel-delta']);
	assert.match(doc.querySelector('.tab[data-tab="model-usage"]')?.textContent ?? '', /Pricing Check/);
	for (const moved of ['tool-analysis', 'skill-usage', 'ttft']) {
		assert.equal(doc.querySelector(`[data-tab="${moved}"]`), null, `${moved} has moved out of Diagnostics`);
		assert.equal(doc.getElementById(`tab-${moved}`), null, `${moved} has moved out of Diagnostics`);
	}
});

for (const moved of ['tool-analysis', 'skill-usage', 'ttft']) {
	test(`a saved view state pointing at the removed ${moved} tab lands on the report`, async () => {
		await preloadBundle();
		const harness = bootWebviewUnsettled(buildInitialData(), { activeTab: moved });
		await harness.settle();
		const doc = harness.window.document;
		assert.ok(doc.querySelector('.tab[data-tab="report"]')?.classList.contains('active'));
		assert.ok(doc.querySelector('.group-tab[data-group="diagnostics"]')?.classList.contains('active'));
	});
}

test('a saved tab the host hides falls back to the report instead of leaving the view blank', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData(), { activeTab: 'model-usage' });
	// The host's CSS is in the page before the bundle renders (rendering waits on a dynamic import).
	const hostCss = harness.window.document.createElement('style');
	hostCss.textContent = '.tab[data-tab="model-usage"] { display: none !important; }';
	harness.window.document.head.appendChild(hostCss);
	await harness.settle();

	const doc = harness.window.document;
	assert.ok(doc.querySelector('.tab[data-tab="report"]')?.classList.contains('active'), 'expected the report tab to be active');
	assert.ok(doc.getElementById('tab-report')?.classList.contains('active'), 'expected the report content to be shown');
	assert.ok(!doc.getElementById('tab-model-usage')?.classList.contains('active'), 'the hidden tab must not be activated');
});

test('without a host hiding it, a saved Model Usage tab is still restored', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData(), { activeTab: 'model-usage' });
	await harness.settle();
	assert.ok(harness.window.document.querySelector('.tab[data-tab="model-usage"]')?.classList.contains('active'));
});

/** Boots with session files loaded; the tab is only opened when a test says so. */
async function bootWithLoadedFiles(detailedSessionFiles: unknown[] = []): Promise<Harness> {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData());
	await harness.settle();
	harness.post({ command: 'sessionFilesLoaded', detailedSessionFiles });
	await harness.settle();
	return harness;
}

const openPricingCheck = async (harness: Harness): Promise<void> => {
	harness.window.document.querySelector('.tab[data-tab="model-usage"]').click();
	await harness.settle();
};

const pricingCheckRequests = (harness: Harness): any[] => harness.posted.filter((m) => m.command === 'analyzeModelUsage');

test('Pricing Check scans only once its tab is opened, because each scan reads every session file', async () => {
	const harness = await bootWithLoadedFiles();
	assert.equal(pricingCheckRequests(harness).length, 0);

	await openPricingCheck(harness);

	assert.deepEqual(pricingCheckRequests(harness).map((m) => m.timeRange), ['all']);
});

test('a switchTab message onto Pricing Check also starts the scan', async () => {
	const harness = await bootWithLoadedFiles();

	harness.post({ command: 'switchTab', tab: 'model-usage' });
	await harness.settle();

	assert.equal(pricingCheckRequests(harness).length, 1);
});

test('finished session loading refreshes Pricing Check results already on screen', async () => {
	const harness = await bootWithLoadedFiles();
	await openPricingCheck(harness);
	harness.post({ command: 'modelUsageResult', editor: 'all', timeRange: 'all', fileCount: 0, filesWithUsage: 0, rows: [], totalCost: 0 });
	harness.window.document.querySelector('.tab[data-tab="report"]').click();
	await harness.settle();
	const before = pricingCheckRequests(harness).length;

	harness.post({ command: 'sessionFilesLoaded', detailedSessionFiles: [] });
	await harness.settle();

	assert.equal(pricingCheckRequests(harness).length, before + 1);
});

test('Pricing Check says what it counts, and the picker shows counts for the chosen range', async () => {
	const harness = await bootWithLoadedFiles([{ file: 'a', editorSource: 'Cursor', size: 1, modified: '', interactions: 1, contextReferences: {}, firstInteraction: null, lastInteraction: null }]);
	await openPricingCheck(harness);
	const doc = harness.window.document;
	const select = doc.getElementById('model-usage-editor-select');
	assert.match(harness.text('#tab-model-usage') ?? '', /every session file found on this computer/);
	select.value = 'Cursor';

	harness.post({ command: 'modelUsageScanProgress', processed: 3, total: 9 });
	assert.match(harness.text('#model-usage-status') ?? '', /\(3\/9\)/);

	harness.post({
		command: 'modelUsageResult', editor: 'Cursor', timeRange: 'lastMonth', fileCount: 0, filesWithUsage: 0, rows: [], totalCost: 0,
		editorCounts: { 'Claude Code': 40 },
	});

	assert.equal(harness.text('#model-usage-status'), '');
	const options = Array.from(select.options).map((o: any) => o.textContent.trim());
	assert.ok(options.some((o) => o.endsWith('Claude Code (40)')), options.join(' | '));
	assert.ok(options.some((o) => o.endsWith('Cursor (0)')), 'the selected editor stays pickable with no files in this range');
	assert.equal(select.value, 'Cursor');
});

test('Pricing Check warns about unreadable files, and shows no total when the scan fails', async () => {
	const harness = await bootWithLoadedFiles();
	await openPricingCheck(harness);

	harness.post({
		command: 'modelUsageResult', editor: 'all', timeRange: 'all', fileCount: 1, filesWithUsage: 1, totalCost: 1.5, unreadableCount: 2,
		rows: [{ model: 'gpt-x', sessionCount: 1, inputTokens: 1, outputTokens: 1, cachedReadTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 0, estimatedCost: 1.5 }],
	});
	assert.match(harness.text('#model-usage-results') ?? '', /2 session file\(s\) could not be read/);
	assert.match(harness.text('#model-usage-results') ?? '', /\$1\.50/);

	harness.post({ command: 'modelUsageResult', editor: 'all', timeRange: 'all', scanFailed: true });
	assert.match(harness.text('#model-usage-results') ?? '', /Could not scan session files/);
	assert.doesNotMatch(harness.text('#model-usage-results') ?? '', /\$/);
});

test('Pricing Check says a price is missing instead of showing $0.00, and how many tokens that leaves out', async () => {
	const harness = await bootWithLoadedFiles();
	await openPricingCheck(harness);
	const row = (model: string, hasKnownPrice: boolean, estimatedCost = 0) => ({ model, sessionCount: 1, inputTokens: 1000, outputTokens: 200, cachedReadTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 0, estimatedCost, hasKnownPrice });
	const show = (rows: unknown[]) => {
		harness.post({ command: 'modelUsageResult', editor: 'all', timeRange: 'all', fileCount: 1, filesWithUsage: 1, totalCost: 1.5, rows });
		const cells = Array.from(harness.window.document.querySelectorAll('#model-usage-results tbody tr'), (tr: any) => Array.from(tr.querySelectorAll('td'), (td: any) => td.textContent.trim()));
		return new Map(cells.map((c: any) => [c[0], c.at(-1)]));
	};

	const costs = show([row('gpt-x', true, 1.5), row('free-model', true), row('brand-new-model', false), row('auto', false)]);
	assert.equal(costs.get('gpt-x'), '$1.50');
	assert.equal(costs.get('free-model'), '$0.00', 'a model listed as free keeps its $0.00');
	assert.equal(costs.get('brand-new-model'), 'No known price');
	assert.equal(costs.get('auto'), 'Model not recorded');
	assert.match(harness.text('#model-usage-results') ?? '', /Leaves out 2\.4K tokens without a known price/);

	show([row('gpt-x', true, 1.5), row('free-model', true)]);
	assert.doesNotMatch(harness.text('#model-usage-results') ?? '', /Leaves out/);
});

test('GitHub Auth tab: a session the host already restored shows as Authenticated on first paint', async () => {
	// The bootstrap payload carried no githubAuth, so the tab said "Not Authenticated" until the
	// full diagnostics load finished — while the log already said the session was found.
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ githubAuth: { authenticated: true, username: 'octocat' } }));
	await harness.settle();
	const rendered = harness.text('#tab-github');
	assert.ok(rendered?.includes('Authenticated') && !rendered.includes('Not Authenticated'), `got: ${rendered}`);
	assert.ok(rendered?.includes('octocat'));
});

test('GitHub Auth tab: the early backendStorageInfoLoaded message updates it without waiting for diagnosticDataLoaded', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData());
	await harness.settle();
	assert.ok(harness.text('#tab-github')?.includes('Not Authenticated'), 'starts signed out');
	harness.post({ command: 'backendStorageInfoLoaded', backendStorageInfo: configuredBackendStorageInfo(), githubAuth: { authenticated: true, username: 'octocat' } });
	await harness.settle();
	const rendered = harness.text('#tab-github');
	assert.ok(rendered?.includes('octocat') && !rendered.includes('Not Authenticated'), `got: ${rendered}`);
});

test('GitHub Auth tab: a githubAuthUpdated push (e.g. sign-out in VS Code\'s Accounts menu) flips it to Not Authenticated', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ githubAuth: { authenticated: true, username: 'octocat' } }));
	await harness.settle();
	harness.post({ command: 'githubAuthUpdated', githubAuth: { authenticated: false } });
	await harness.settle();
	assert.ok(harness.text('#tab-github')?.includes('Not Authenticated'));
});

/** What the host posts for the Environments tab; synthetic. */
function syncedUsageView(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const usage = { sessions: 1, interactions: 4, tokens: 1500, costUsd: 0.25, toolCalls: 7 };
	return {
		checkedAt: '2026-12-28T10:00:00.000Z',
		report: {
			since: '2026-11-29',
			total: { sessions: 2, interactions: 8, tokens: 3000, costUsd: 0.5, lines: { added: 1200, removed: 30 }, toolCalls: 14 },
			environments: [{ id: 'laptop-1', name: 'Laptop', type: 'local', thisMachine: true, ...usage }, { id: 'box-1', name: 'Box', type: 'container', thisMachine: false, uploadedAt: '2026-12-25T10:00:00.000Z', lines: { added: 1200, removed: 30 }, ...usage }],
			repositories: [{ repository: 'github.com/octo/<b>lib</b>', environments: ['Laptop', 'Box'], ...usage }, { environments: ['Box'], ...usage }],
			tasks: [{ task: 'Debugging', tokens: 2000, costUsd: 0.4 }, { tokens: 1000, costUsd: 0.1 }],
			tools: [{ tool: 'mcp__<i>srv</i>__run', calls: 9, environments: ['Box', 'Laptop'] }, { tool: 'Bash', calls: 5, environments: ['Box'] }],
			sessions: [
				{ environment: 'Box', environmentId: 'box-1', thisMachine: false, session: 'abcdef1234567890', title: '<img src=x onerror=alert(1)>', editor: 'Claude Code', repository: 'github.com/octo/app', models: [], lastActivity: '2026-12-27T09:00:00.000Z', interactions: 4, tokens: 1500, costUsd: 0.25, subAgents: 2 },
				{ environment: 'Box', environmentId: 'box-1', thisMachine: false, session: 'fedcba0987654321', editor: 'Copilot CLI', models: [], lastActivity: '2026-12-26', interactions: 1, tokens: 10, costUsd: 0, subAgents: 0 },
			],
		},
		...overrides,
	};
}

const loadRequests = (harness: Harness): unknown[] =>
	// Copied out of the jsdom realm, whose objects are never deep-equal to ours.
	structuredClone(harness.posted.filter(message => message.command === 'loadSyncedUsage').map(({ command, signIn }) => ({ command, signIn })));
const ENVIRONMENTS_TAB = '.tab[data-tab="environments"]';

test('Environments tab: absent when the host does not offer it, also when a link asks for it', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData(), { activeTab: 'environments' });
	await harness.settle();
	harness.post({ command: 'switchTab', tab: 'environments' });
	assert.equal(harness.window.document.querySelector(ENVIRONMENTS_TAB), null);
	assert.ok(harness.window.document.getElementById('tab-report').classList.contains('active'));
	assert.deepEqual(loadRequests(harness), []);
});

test('Environments tab: without a repository it explains the setup, asks for no usage, and the button starts it', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ syncedUsageTab: 'setup' }));
	await harness.settle();
	const { document } = harness.window;
	document.querySelector(ENVIRONMENTS_TAB).click();
	assert.ok(document.getElementById('tab-environments').classList.contains('active'));
	const rendered = harness.text('#tab-environments') ?? '';
	for (const expected of ['Choosing a repository uploads nothing', 'ai-engineering-fluency sync', 'GitHub is not contacted before that']) { assert.ok(rendered.includes(expected), `${expected}: ${rendered}`); }
	harness.post({ command: 'diagnosticDataLoaded' });
	assert.deepEqual(loadRequests(harness), []);

	document.getElementById('btn-environments-setup').click();
	assert.equal(harness.posted.filter(message => message.command === 'setUpSyncedUsage').length, 1);
	assert.deepEqual(loadRequests(harness), []);
});

test('Environments tab: the repository can be chosen again, first of all when the setting is unusable', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ syncedUsageTab: 'usage' }), { activeTab: 'environments' });
	await harness.settle();
	const button = (): HTMLButtonElement => harness.window.document.getElementById('btn-environments-setup');
	harness.post({ command: 'syncedUsage', view: syncedUsageView() });
	assert.ok(button().classList.contains('secondary'));
	harness.post({ command: 'syncedUsage', view: { problem: 'invalid-repository' } });
	assert.ok(!button().classList.contains('secondary'));
	button().click();
	assert.equal(harness.posted.filter(message => message.command === 'setUpSyncedUsage').length, 1);
});

test('Environments tab: says whether this machine is uploaded, and a click changes it', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ syncedUsageTab: 'usage' }), { activeTab: 'environments' });
	await harness.settle();
	const { document } = harness.window;
	const show = (upload: Record<string, unknown>): string => {
		harness.post({ command: 'syncedUsage', view: syncedUsageView({ upload }) });
		return harness.text('#tab-environments') ?? '';
	};
	const requests = (): unknown[] => harness.posted.filter(message => message.command === 'setSyncedUsageUpload').map(message => message.enabled);

	const off = show({ enabled: false, titles: true });
	for (const expected of ['does not upload', 'Claude Code session titles', 'never prompts or file paths']) { assert.ok(off.includes(expected), expected); }
	document.getElementById('btn-environments-upload-on').focus();
	document.getElementById('btn-environments-upload-on').click();
	assert.deepEqual(requests(), [true]);

	assert.ok(show({ enabled: true, titles: true }).includes('including Claude Code session titles'));
	assert.equal(document.activeElement.id, 'btn-environments-upload-off', 'keyboard focus moves to the button that took its place');
	const failing = show({ enabled: true, titles: false, error: '<b>HTTP 500</b>' });
	assert.ok(failing.includes('without session titles') && failing.includes('<b>HTTP 500</b>'), failing);
	document.getElementById('btn-environments-upload-off').click();
	assert.deepEqual(requests(), [true, false]);

	harness.post({ command: 'syncedUsage', view: { problem: 'invalid-repository', upload: { enabled: true, titles: true } } });
	assert.equal(document.getElementById('btn-environments-upload-off'), null);
});

test('Environments tab: says whether other environments count in the totals, and a click changes it', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ syncedUsageTab: 'usage' }), { activeTab: 'environments' });
	await harness.settle();
	const { document } = harness.window;
	const show = (totals: Record<string, unknown>): string => {
		harness.post({ command: 'syncedUsage', view: syncedUsageView({ totals }) });
		return harness.text('#tab-environments') ?? '';
	};
	assert.ok(show({ included: true }).includes('count the usage of your other environments too'));
	document.getElementById('btn-environments-totals-off').focus();
	document.getElementById('btn-environments-totals-off').click();
	const failing = show({ included: false, error: '<b>no</b>' });
	assert.ok(failing.includes("count only this machine's usage") && failing.includes('<b>no</b>'), failing);
	assert.equal(document.activeElement.id, 'btn-environments-totals-on', 'keyboard focus moves to the button that took its place');
	document.getElementById('btn-environments-totals-on').click();
	assert.deepEqual(harness.posted.filter(message => message.command === 'setSyncedUsageTotals').map(message => message.enabled), [false, true]);
});

test('Environments tab: asks for the usage when opened, and lists other environments and their sessions', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ syncedUsageTab: 'usage' }));
	await harness.settle();
	const { document } = harness.window;
	assert.deepEqual(loadRequests(harness), [], 'nothing is requested before the tab is opened');

	document.querySelector(ENVIRONMENTS_TAB).click();
	assert.deepEqual(loadRequests(harness), [{ command: 'loadSyncedUsage', signIn: false }]);
	assert.ok(harness.text('#tab-environments [role="status"]')?.includes('Checking GitHub'));

	harness.post({ command: 'syncedUsage', view: syncedUsageView() });
	assert.ok(document.getElementById('tab-environments').classList.contains('active'), 'the new content stays open');
	const rendered = harness.text('#tab-environments') ?? '';
	for (const expected of ['Laptop (this machine)', 'Box', 'container', '<img src=x onerror=alert(1)>', '(no title, fedcba09)', 'github.com/octo/app', 'Dec 26, 2026', '1.5K', '$0.25', 'Dec 25, 2026', 'Never', 'github.com/octo/<b>lib</b>', 'Laptop, Box', '(unknown repository)', '+1,200 −30', 'Debugging', '(not uploaded)', 'mcp__<i>srv</i>__run', 'Box, Laptop']) {
		assert.ok(rendered.includes(expected), `shows ${expected}: ${rendered}`);
	}
	assert.equal(document.querySelector('#tab-environments img'), null, 'an uploaded title is text, never markup');

	// Newest first; a click on the header sorts the other way round.
	const firstTitle = (): string => document.querySelectorAll('#tab-environments table')[4].querySelector('tbody tr td:nth-child(3)').textContent;
	assert.ok(firstTitle().includes('<img'));
	document.querySelectorAll('#tab-environments table')[4].querySelector('thead button').click();
	assert.ok(firstTitle().includes('no title'));
});

test('Environments tab: usage without lines, tool calls or kinds of task still shows', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ syncedUsageTab: 'usage' }), { activeTab: 'environments' });
	await harness.settle();
	const usage = { sessions: 1, interactions: 4, tokens: 1500, costUsd: 0.25 };
	harness.post({ command: 'syncedUsage', view: { report: { since: '2026-11-29', total: usage, environments: [{ id: 'box-1', name: 'Box', type: 'container', thisMachine: false, ...usage }], sessions: [] } } });
	const rendered = harness.text('#tab-environments') ?? '';
	assert.ok(rendered.includes('Box') && rendered.includes('—'), rendered);
	assert.ok(!rendered.includes('Checking GitHub') && !rendered.includes('Most used tools'), rendered);
});

test('Environments tab: only the access button may prompt for a sign-in, and a refresh asks again', async () => {
	await preloadBundle();
	const harness = bootWebviewUnsettled(buildInitialData({ syncedUsageTab: 'usage' }), { activeTab: 'environments' });
	await harness.settle();
	const { document } = harness.window;
	assert.equal(loadRequests(harness).length, 1, 'a tab that is restored loads too');

	harness.post({ command: 'syncedUsage', view: { problem: 'no-access' } });
	document.getElementById('btn-environments-access').click();
	assert.deepEqual(loadRequests(harness).at(-1), { command: 'loadSyncedUsage', signIn: true });

	harness.post({ command: 'syncedUsage', view: syncedUsageView({ refreshing: true }) });
	harness.post({ command: 'diagnosticDataLoaded' });
	assert.equal(loadRequests(harness).length, 2, 'a check that is still running is not repeated');

	harness.post({ command: 'syncedUsage', view: syncedUsageView({ problem: 'failed', detail: 'GitHub answered HTTP 500', unreadable: 1, saveFailed: true, scanning: true }) });
	assert.equal(document.getElementById('btn-environments-access'), null);
	const rendered = harness.text('#tab-environments') ?? '';
	for (const expected of ['GitHub answered HTTP 500', '1 uploaded file(s)', 'not available offline', 'still being read', 'Laptop (this machine)']) { assert.ok(rendered.includes(expected), expected); }

	const check = document.getElementById('btn-environments-check');
	check.focus();
	check.click();
	assert.deepEqual(loadRequests(harness).at(-1), { command: 'loadSyncedUsage', signIn: false });
	harness.post({ command: 'syncedUsage', view: syncedUsageView() });
	assert.equal(document.activeElement.id, 'btn-environments-check', 'keyboard focus stays on the button');

	harness.post({ command: 'diagnosticDataLoaded' });
	assert.equal(loadRequests(harness).length, 4);
});
