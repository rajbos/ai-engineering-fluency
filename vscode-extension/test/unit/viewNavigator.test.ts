import test from 'node:test';
import * as assert from 'node:assert/strict';

import { ViewNavigator, type ViewNavigatorHost } from '../../src/services/viewNavigator';
import { isUsageAnalysisTab } from '../../src/usageAnalysisTabs';
import { flattenViewIndex } from '../../src/whatsNew/viewIndex';

/** A host recording what the usage panel is asked to do. `open` is the panel already showing, if any. */
function makeHost(open: boolean) {
	const calls: unknown[][] = [];
	const panel = {
		reveal: () => { calls.push(['reveal']); },
		webview: { postMessage: async (message: unknown) => { calls.push(['post', message]); return true; } },
	};
	const usageAnalysisPanel = {
		pendingAnalysisNavigation: { tab: 'stale' } as unknown,
		showUsageAnalysis: async () => { calls.push(['show']); },
		showUsageAnalysisOnTab: async (tab: string, anchor?: string) => { calls.push(['showOnTab', tab, anchor]); },
	};
	const host = {
		panels: { analysis: open ? panel : undefined },
		usageAnalysisPanel,
		log: () => {},
		warn: () => {},
	} as unknown as ViewNavigatorHost;
	return { navigator: new ViewNavigator(host), usageAnalysisPanel, calls };
}

test('view navigator: a usage entry with a known tab is a deep link to that tab', async () => {
	const entry = flattenViewIndex().find(e => e.view === 'usage' && e.nav.tab && isUsageAnalysisTab(e.nav.tab) && e.nav.anchor);
	assert.ok(entry, 'the view index has a usage section on a tab');
	const { navigator, usageAnalysisPanel, calls } = makeHost(true);

	await navigator.openViewIndexEntry(entry.id);

	assert.deepEqual(calls, [['showOnTab', entry.nav.tab, entry.nav.anchor]]);
	assert.deepEqual(usageAnalysisPanel.pendingAnalysisNavigation, { tab: 'stale' }, 'left to the opener');
});

test('view navigator: going to the open usage view cancels deep links still pending', async () => {
	const { navigator, usageAnalysisPanel, calls } = makeHost(true);

	await navigator.openView('usage');

	assert.equal(usageAnalysisPanel.pendingAnalysisNavigation, undefined);
	assert.deepEqual(calls, [['show'], ['reveal'], ['post', { command: 'cancelPendingNavigation' }]]);
});

test('view navigator: opening a closed usage view has no webview to cancel anything in', async () => {
	const { navigator, usageAnalysisPanel, calls } = makeHost(false);

	await navigator.openView('usage');

	assert.equal(usageAnalysisPanel.pendingAnalysisNavigation, undefined);
	assert.deepEqual(calls, [['show']]);
});
