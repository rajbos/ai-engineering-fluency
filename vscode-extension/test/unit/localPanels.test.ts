import test from 'node:test';
import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';
import { LOCAL_PANEL_COMMANDS, localPanelOpener, registerLocalPanels, type LocalPanelsTrackerSource } from '../../src/localPanels';
import { WorkItemsPanel, type WorkItemsHost } from '../../src/workItemsPanel';
import { WrappedPanel, type WrappedHost } from '../../src/wrappedPanel';
import { WHATS_NEW_RELEASES, type FeatureViewId } from '../../src/whatsNew/catalog';

const extensionUri = vscode.Uri.file('/ext');

/** Swaps a `vscode.commands` function for the length of one test. */
function stubCommand<K extends 'executeCommand' | 'registerCommand'>(name: K, impl: (...args: any[]) => any): () => void {
	const commands = vscode.commands as any;
	const original = commands[name];
	commands[name] = impl;
	return () => { commands[name] = original; };
}

test('localPanelOpener: "Take me there" for Wrapped and Work runs the command that opens the panel', async () => {
	const ran: string[] = [];
	const restore = stubCommand('executeCommand', async (id: string) => { ran.push(id); });
	try {
		await localPanelOpener('wrapped')?.();
		await localPanelOpener('work-items')?.();
	} finally {
		restore();
	}
	assert.deepEqual(ran, ['aiEngineeringFluency.showWrapped', 'aiEngineeringFluency.showWorkItems']);
});

test('localPanelOpener: leaves every view extension.ts opens itself alone', () => {
	for (const view of ['details', 'usage', 'efficiency', 'diagnostics', 'logviewer'] as FeatureViewId[]) {
		assert.equal(localPanelOpener(view), undefined, view);
	}
});

test('every catalog feature on a local panel can be opened from What\'s New', () => {
	const local = WHATS_NEW_RELEASES.flatMap(r => r.features).filter(f => f.surface.view === 'wrapped' || f.surface.view === 'work-items');
	assert.ok(local.length >= 2, 'the 0.22.0 entry announces Wrapped and the Work view');
	for (const feature of local) {
		assert.ok(LOCAL_PANEL_COMMANDS[feature.surface.view], `${feature.id} has no opener`);
		// These panels have no tabs or sections, so a tab or anchor would be a button that goes nowhere.
		assert.equal(feature.surface.tab, undefined, feature.id);
		assert.equal(feature.surface.anchor, undefined, feature.id);
	}
});

test('WorkItemsPanel and WrappedPanel report being shown on open and on every reveal', () => {
	let workShown = 0;
	let wrappedShown = 0;
	const work = new WorkItemsPanel({ extensionUri, ecosystems: [], onShown: () => { workShown++; } } as unknown as WorkItemsHost);
	const wrapped = new WrappedPanel({ extensionUri, onShown: () => { wrappedShown++; } } as unknown as WrappedHost);
	work.show();
	work.show();
	wrapped.show();
	wrapped.show();
	assert.equal(workShown, 2);
	assert.equal(wrappedShown, 2);
});

test('registerLocalPanels: the Wrapped and Work commands record a visit under their catalog view id', () => {
	const handlers = new Map<string, () => unknown>();
	const restore = stubCommand('registerCommand', (id: string, handler: () => unknown) => {
		handlers.set(id, handler);
		return { dispose: () => {} };
	});
	const visits: FeatureViewId[] = [];
	try {
		registerLocalPanels({ extensionUri, globalStorageUri: vscode.Uri.file('/storage') } as unknown as vscode.ExtensionContext, {
			ecosystems: [],
			navigation: { recordViewVisit: (view: FeatureViewId) => { visits.push(view); } },
		} as unknown as LocalPanelsTrackerSource);
	} finally {
		restore();
	}
	for (const [view, command] of Object.entries(LOCAL_PANEL_COMMANDS)) {
		const handler = handlers.get(command!);
		assert.ok(handler, `${command} is not registered`);
		handler();
		assert.equal(visits.at(-1), view);
	}
	assert.deepEqual([...visits].sort(), ['work-items', 'wrapped']);
});
