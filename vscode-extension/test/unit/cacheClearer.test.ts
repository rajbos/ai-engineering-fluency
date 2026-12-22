import './vscode-shim-register';
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { CacheClearer, type CacheClearerHost } from '../../src/services/cacheClearer';
import { StatsStore } from '../../src/services/statsStore';

function setup(options: { open?: ('efficiency' | 'diagnostics')[]; durable?: boolean; runningPasses?: number } = {}) {
	const calls: string[] = [];
	let passes = options.runningPasses ?? 0;
	const stats = new StatsStore();
	stats.record('daily', [], stats.generation);
	const panel = (id: 'efficiency' | 'diagnostics') => options.open?.includes(id) ? {} : undefined;
	const host = {
		panels: { efficiency: panel('efficiency'), diagnostics: panel('diagnostics') },
		cacheManager: {
			cache: new Map([['a', {}], ['b', {}]]),
			clearAllCachedData: () => { calls.push(`clear sessions (running: ${passes})`); },
			deleteSharedSnapshot: async () => { calls.push(`delete snapshot (daily: ${stats.daily === undefined ? 'gone' : 'kept'})`); return options.durable ?? true; },
		},
		outputChannel: { show: () => undefined },
		stats,
		refresher: {
			hasRunningWork: () => passes > 0,
			waitForRunningWork: async () => { passes--; calls.push('wait'); },
			updateTokenStats: async () => { calls.push('refresh'); return undefined; },
		},
		githubActivity: { clearGitHubActivityCaches: async () => { calls.push('clear github'); } },
		dashboardPanel: { lastDashboardData: { old: true } as unknown },
		diagnosticsPanel: {
			diagnosticsHasLoadedFiles: true, diagnosticsCachedFiles: [{}],
			ttftScanCache: { clear: () => { calls.push('clear ttft'); } },
			loadDiagnosticDataInBackground: () => { calls.push('reload diagnostics'); },
		},
		efficiencyPanel: { _lastEfficiencyViewData: {} as unknown, requestEfficiencyRebuild: () => { calls.push('rebuild efficiency'); } },
		log: () => undefined,
		warn: () => { calls.push('warn'); },
		error: (message: string, error?: unknown) => { throw new Error(`${message} ${String(error)}`); },
	};
	return { host, calls, stats, clearer: new CacheClearer(host as unknown as CacheClearerHost) };
}

function assertDropped({ host, stats }: ReturnType<typeof setup>): void {
	assert.equal(stats.daily, undefined);
	assert.equal(host.dashboardPanel.lastDashboardData, undefined);
	assert.equal(host.efficiencyPanel._lastEfficiencyViewData, undefined);
	assert.equal(host.diagnosticsPanel.diagnosticsHasLoadedFiles, false);
	assert.deepEqual(host.diagnosticsPanel.diagnosticsCachedFiles, []);
}

test('clearCache waits until no work is left, then drops everything before its next await', async () => {
	const context = setup({ runningPasses: 3 });
	await context.clearer.clearCache();
	assert.deepEqual(context.calls, [
		'wait', 'wait', 'wait', 'clear sessions (running: 0)', 'delete snapshot (daily: gone)', 'clear github', 'clear ttft', 'refresh',
	]);
	assertDropped(context);
});

test('clearCache rebuilds an open Efficiency view after the refresh, and warns when the clear is not durable', async () => {
	const { clearer, calls } = setup({ open: ['efficiency'], durable: false });
	await clearer.clearCache();
	assert.deepEqual(calls.slice(-3), ['warn', 'refresh', 'rebuild efficiency']);
});

test('a clear overtakes a computation that is still running', async () => {
	const { clearer, stats } = setup();
	const startedAt = stats.generation;
	await clearer.clearCache();
	assert.equal(stats.record('daily', [], startedAt), false);
});

test('onPeerClear drops the same data without touching what the other window already cleared', () => {
	const context = setup();
	context.clearer.onPeerClear();
	assertDropped(context);
	assert.deepEqual(context.calls, ['clear ttft']);
});

test('onPeerClear reloads the views nothing else would refresh', () => {
	const { clearer, calls } = setup({ open: ['efficiency', 'diagnostics'] });
	clearer.onPeerClear();
	assert.deepEqual(calls, ['clear ttft', 'rebuild efficiency', 'reload diagnostics']);
});
