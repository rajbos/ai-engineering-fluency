import test from 'node:test';
import * as assert from 'node:assert/strict';

import { disposePanels } from '../../src/panelDisposal';
import { PANEL_IDS, disposeOpenPanels, postToOpenPanels, type PanelId, type PanelSlots } from '../../src/panels/panelSlots';
import { extractBracesBlock, readTrackerSource } from './sourceStructureTestHelpers';

function fakePanel(onDispose?: () => void) {
	return { disposed: 0, dispose() { this.disposed++; onDispose?.(); } };
}

test('disposePanels: disposes every defined panel and skips undefined ones', () => {
	const a = fakePanel();
	const b = fakePanel();
	disposePanels([a, undefined, b]);
	assert.equal(a.disposed, 1);
	assert.equal(b.disposed, 1);
});

test('disposePanels: a throwing panel does not stop the rest, and the error is rethrown', () => {
	const bad = fakePanel(() => { throw new Error('boom'); });
	const good = fakePanel();
	assert.throws(() => disposePanels([bad, good]), /boom/);
	assert.equal(good.disposed, 1);
});

// ---------------------------------------------------------------------------
// Panel slots: disposal and broadcasts reach every view.
// ---------------------------------------------------------------------------

function openPanels(onDispose: (id: PanelId) => void = () => undefined, viewColumn: number | undefined = 1) {
	const posted: PanelId[] = [];
	const disposed: PanelId[] = [];
	const panels: PanelSlots = {};
	for (const id of PANEL_IDS) {
		panels[id] = {
			viewColumn,
			webview: { postMessage: () => { posted.push(id); } },
			dispose: () => { disposed.push(id); onDispose(id); },
		} as unknown as NonNullable<PanelSlots[PanelId]>;
	}
	return { panels, posted, disposed };
}

test('disposeOpenPanels: disposes every slot even though each panel clears its own while closing', () => {
	const { panels, disposed } = openPanels(id => { panels[id] = undefined; });
	disposeOpenPanels(panels);
	assert.deepEqual(disposed, [...PANEL_IDS]);
	assert.ok(PANEL_IDS.every(id => panels[id] === undefined));
});

test('disposeOpenPanels: closed views are skipped', () => {
	assert.doesNotThrow(() => disposeOpenPanels({}));
});

test('postToOpenPanels: reaches every open panel except the excluded views', () => {
	const { panels, posted } = openPanels();
	panels.chart = undefined;
	postToOpenPanels(panels, { command: 'x' }, ['logViewer']);
	assert.deepEqual(posted, PANEL_IDS.filter(id => id !== 'chart' && id !== 'logViewer'));
});

test('postToOpenPanels: skips a panel that is not in an editor column', () => {
	const { panels, posted } = openPanels(undefined, undefined);
	for (const id of PANEL_IDS) { (panels[id] as unknown as { viewColumn?: number }).viewColumn = undefined; }
	postToOpenPanels(panels, { command: 'x' });
	assert.deepEqual(posted, []);
});

test('every view keeps its WebviewPanel in a slot, and dispose() releases the slots', () => {
	const source = readTrackerSource();
	const ownFields = [...source.matchAll(/^\s*(?:private |public )?(?:readonly )?(\w*[pP]anel)\??\s*:\s*vscode\.WebviewPanel\b.*;$/gm)].map(match => match[1]);
	assert.deepEqual(ownFields, [], 'a panel held in its own field is missed by disposal and broadcasts; add it to PANEL_IDS');
	assert.match(extractBracesBlock(source, 'public dispose(): void {'), /disposeOpenPanels\(this\.panels\);/);
});
