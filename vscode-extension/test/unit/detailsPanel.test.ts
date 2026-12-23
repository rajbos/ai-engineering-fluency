import test from 'node:test';
import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';
import { DetailsPanel, type DetailsPanelHost } from '../../src/panels/detailsPanel';

interface FakePanel {
	webview: { html: string };
	createdWith: unknown[];
	reveals: number;
	fireDispose(): void;
}

/** Records every webview panel created while `run` is busy. */
async function withPanels(run: (created: FakePanel[]) => Promise<void>): Promise<void> {
	const target = vscode as any;
	const original = target.window.createWebviewPanel;
	const created: FakePanel[] = [];
	target.window.createWebviewPanel = (...createdWith: unknown[]) => {
		let onDispose = (): void => undefined;
		const panel = {
			createdWith,
			reveals: 0,
			webview: { html: '', onDidReceiveMessage: () => undefined },
			reveal: () => { panel.reveals++; },
			onDidChangeViewState: () => undefined,
			onDidDispose: (listener: () => void) => { onDispose = listener; },
			fireDispose: () => onDispose(),
		};
		created.push(panel);
		return panel;
	};
	try {
		await run(created);
	} finally {
		target.window.createWebviewPanel = original;
	}
}

/** A host without cached stats, whose refresh stays pending: every open sits on the loading screen. */
function loadingHost(): DetailsPanelHost {
	return {
		extensionUri: vscode.Uri.file('/ext'),
		panels: {},
		log: () => undefined,
		navigation: { recordViewVisit: () => undefined },
		stats: { detailed: undefined, generation: 0 },
		refresher: { updateTokenStats: () => new Promise(() => undefined) },
		_refreshLoadingPanels: new Set(),
		statusBar: { statusBarItem: {} },
		getLoadingHtml: () => 'LOADING',
	} as unknown as DetailsPanelHost;
}

test('showDetails() creates one script-enabled panel limited to the bundled resources, then reveals it', async () => {
	await withPanels(async (created) => {
		const host = loadingHost();
		const details = new DetailsPanel(host);
		void details.showDetails();
		await details.showDetails();

		assert.equal(created.length, 1);
		assert.equal(host.panels.details, created[0]);
		assert.equal(created[0].reveals, 1);
		assert.equal(created[0].webview.html, 'LOADING');
		const [viewType, , , options] = created[0].createdWith as [string, string, unknown, vscode.WebviewOptions];
		assert.equal(viewType, 'copilotTokenDetails');
		assert.equal(options.enableScripts, true);
		assert.deepEqual(options.localResourceRoots?.map(uri => uri.fsPath.split(/[\\/]/).pop()), ['dist', 'media']);
	});
});

test('closing the Details panel clears its loading state, so it can be opened again', async () => {
	await withPanels(async (created) => {
		const host = loadingHost();
		const details = new DetailsPanel(host);
		void details.showDetails();
		assert.equal(details._detailsPanelIsLoading, true);
		assert.equal(host._refreshLoadingPanels.size, 1);

		created[0].fireDispose();
		assert.equal(host.panels.details, undefined);
		assert.equal(details._detailsPanelIsLoading, false);
		assert.equal(host._refreshLoadingPanels.size, 0);

		void details.showDetails();
		assert.equal(created.length, 2);
	});
});

test('a late dispose of a replaced Details panel leaves the replacement and its loading state alone', async () => {
	await withPanels(async (created) => {
		const host = loadingHost();
		const details = new DetailsPanel(host);
		void details.showDetails();
		host.panels.details = undefined;
		void details.showDetails();

		created[0].fireDispose();
		assert.equal(host.panels.details, created[1]);
		assert.equal(details._detailsPanelIsLoading, true);
		assert.deepEqual([...host._refreshLoadingPanels], [created[1]]);
	});
});
