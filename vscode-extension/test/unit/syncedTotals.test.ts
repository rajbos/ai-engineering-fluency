import './vscode-shim-register';
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type * as vscode from 'vscode';

import { ChartPanel, type ChartPanelHost } from '../../src/panels/chartPanel';
import { PeriodStatsService, type PeriodStatsServiceHost } from '../../src/services/periodStatsService';
import { SyncedTotals, type SyncedTotalsDeps, type SyncedTotalsHost } from '../../src/services/syncedTotals';
import type { SessionFilePreload } from '../../src/refreshPolicy';
import type { SessionFileCache } from '../../../src/types';
import { serializeUsageSyncFile, sha256Hex, syncSessionId, type UsageSyncRow } from '../../../src/usageSync';
import { toLocalDayKey } from '../../../src/utils/dayKeys';

const HOME = path.join(path.sep, 'home', 'dev');
const STORAGE = path.join(path.sep, 'storage');
const LOCAL = path.join(HOME, '.claude', 'projects', 'app', '11111111-2222-3333-4444-555555555555.jsonl');
const GONE = path.join(HOME, '.claude', 'projects', 'app', '66666666-2222-3333-4444-555555555555.jsonl');
const START = new Date();
const TODAY = toLocalDayKey(START);
const MINUTE = 60_000;

function row(session: string, tokens: number): UsageSyncRow {
	return { session, day: TODAY, editor: 'Claude Code', interactions: 1, tokens, costUsd: 0.5, models: { m: { inputTokens: tokens, outputTokens: 0 } } };
}

const localEntry = {
	tokens: 100, actualTokens: 100, interactions: 2, mtime: START.getTime(), modelUsage: { m: { inputTokens: 100, outputTokens: 0, sessions: 1 } },
	dailyRollups: { [TODAY]: { tokens: 100, actualTokens: 100, thinkingTokens: 0, interactions: 2, modelUsage: { m: { inputTokens: 100, outputTokens: 0, sessions: 1 } } } },
} as unknown as SessionFileCache;

interface Options {
	enabled?: boolean; setting?: string; signedOut?: boolean; sampleData?: boolean;
	token?: string | null; status?: number;
	cache?: Array<[string, SessionFileCache]>;
}

function harness(options: Options = {}) {
	const state = { now: START.getTime(), requests: 0, modified: 0, refreshes: 0, text: undefined as string | undefined, enabled: options.enabled ?? true, setting: options.setting ?? 'octo/usage' };
	const logs: string[] = [];
	const content = serializeUsageSyncFile({
		version: 1, environment: { id: 'box-1', name: 'Box', type: 'container' }, month: TODAY.slice(0, 7), updatedAt: START.toISOString(),
		rows: [row(syncSessionId(LOCAL, HOME), 100), row(syncSessionId(GONE, HOME), 30), row('elsewhere', 7)],
	});
	const fetchFn = (async (url: string) => {
		state.requests++;
		if (options.status) { return new Response('{}', { status: options.status }); }
		return new Response(JSON.stringify(url.includes('/git/trees/')
			? { truncated: false, tree: [{ path: `usage/v1/box-1/${TODAY.slice(0, 7)}.json`, type: 'blob', sha: sha256Hex(content) }] }
			: { encoding: 'base64', content: Buffer.from(content).toString('base64') }));
	}) as unknown as typeof fetch;
	const host: SyncedTotalsHost = {
		cacheManager: {
			cache: new Map(options.cache ?? [[LOCAL, localEntry]]),
			usageHistory: { toAggregateInputs: () => [{ editorType: 'Claude Code', sessionData: localEntry, mtime: 0, lastInteraction: undefined, sessionFile: GONE }] },
		} as unknown as SyncedTotalsHost['cacheManager'],
		context: { globalStorageUri: { fsPath: STORAGE } as vscode.Uri },
		github: { _githubSignedOutByUser: options.signedOut ?? false },
		refresher: { updateTokenStats: async () => { state.refreshes++; } },
		isSampleDataModeActive: () => options.sampleData ?? false,
		log: message => { logs.push(message); },
	};
	const deps: SyncedTotalsDeps = {
		enabled: () => state.enabled, repositorySetting: () => state.setting,
		getToken: async () => (options.token === null ? undefined : 'gho_synthetic'),
		modifiedAt: async () => (state.text === undefined ? undefined : state.modified),
		readText: async () => state.text,
		writePrivate: async (_file, text) => { state.text = text; state.modified++; },
		homeDir: HOME, now: () => new Date(state.now), github: { fetchFn },
	};
	return { totals: new SyncedTotals(host, deps), state, logs, host };
}

const idsOf = (totals: SyncedTotals): string[] => totals.sessions().map(session => session.id);

test('fetches the usage, asks for one refresh for the first copy, and counts only sessions this machine never had', async () => {
	const { totals, state } = harness();
	await totals.refresh();
	assert.deepEqual([state.requests, state.refreshes], [2, 1]);
	await totals.load();
	assert.deepEqual(idsOf(totals), ['elsewhere'], 'neither a session that is here nor one kept after its log was deleted');

	state.now += 14 * MINUTE;
	await totals.refresh();
	assert.equal(state.requests, 2, 'not again within 15 minutes');
	state.now += 2 * MINUTE;
	await totals.refresh();
	assert.deepEqual([state.requests, state.refreshes], [3, 1], 'one request when nothing changed, and no extra refresh');
});

test('another window\'s check counts for this one', async () => {
	const first = harness();
	await first.totals.refresh();
	const second = harness();
	Object.assign(second.state, { text: first.state.text, modified: 1, now: START.getTime() + 5 * MINUTE });
	await second.totals.refresh();
	assert.equal(second.state.requests, 0);
	assert.deepEqual(idsOf(second.totals), ['elsewhere']);
});

test('off, not set up, signed out or with sample data nothing is requested or counted', async () => {
	const { state: { text } } = await (async () => { const h = harness(); await h.totals.refresh(); return h; })();
	for (const options of [{ enabled: false }, { setting: '' }, { setting: 'no-repository' }, { sampleData: true }] as Options[]) {
		const { totals, state } = harness(options);
		Object.assign(state, { text, modified: 1, now: START.getTime() + 60 * MINUTE });
		await totals.refresh();
		await totals.load();
		assert.deepEqual([state.requests, idsOf(totals)], [0, []], JSON.stringify(options));
	}
	const signedOut = harness({ signedOut: true });
	await signedOut.totals.refresh();
	assert.equal(signedOut.state.requests, 0);

	const turnedOff = harness();
	Object.assign(turnedOff.state, { text, modified: 1 });
	await turnedOff.totals.load();
	assert.equal(idsOf(turnedOff.totals).length, 1);
	turnedOff.state.setting = 'octo/other';
	assert.deepEqual(idsOf(turnedOff.totals), [], 'the copy of another repository does not count, not even before the next load');
});

test('a failure or missing access waits, keeps the last usage and never logs the repository', async () => {
	const denied = harness({ token: null });
	await denied.totals.refresh();
	assert.deepEqual([denied.state.requests, denied.logs], [0, []]);

	const failing = harness({ status: 500 });
	await failing.totals.refresh();
	const { requests } = failing.state;
	await failing.totals.refresh();
	assert.equal(failing.state.requests, requests, 'no new attempt right away');
	assert.equal(failing.logs.length, 1);
	assert.ok(!failing.logs[0].includes('octo'));
	failing.state.now += 16 * MINUTE;
	await failing.totals.refresh();
	assert.ok(failing.state.requests > requests);
});

function periodStatsOf(h: ReturnType<typeof harness>): PeriodStatsService {
	return new PeriodStatsService({
		syncedTotals: h.totals, modelPricing: {}, refresher: { isSessionDataCountable: () => true },
		cacheManager: { cache: h.host.cacheManager.cache, usageHistory: { toAggregateInputs: () => [] } },
		githubActivity: { ensureCloudAgentCreditsLoaded: async () => undefined, _cloudAgentCreditsByMonth: undefined },
		github: { copilotQuotaReading: undefined }, getEditorTypeFromPath: () => 'Claude Code',
		calculateEstimatedCost: () => 0, isSampleDataModeActive: () => false,
		log: () => undefined, warn: (message: string) => assert.fail(message), error: (message: string, error: unknown) => assert.fail(`${message} ${error}`),
	} as unknown as PeriodStatsServiceHost);
}

test('the period totals and the Chart include them, the stored days do not', async () => {
	const h = harness();
	await h.totals.refresh();
	const preloaded = [{ sessionFile: LOCAL, sessionData: localEntry, details: {}, mtime: START.getTime(), wasCached: true }] as unknown as SessionFilePreload[];
	const { stats, dailyStats } = await periodStatsOf(h).calculateDetailedStats(undefined, preloaded);
	assert.deepEqual([stats.today.tokens, stats.today.sessions], [107, 2]);
	assert.deepEqual(stats.month.syncedUsage, { sessions: 1, tokens: 7, costUsd: 0.5 });
	assert.equal(stats.lastMonth.syncedUsage, undefined);
	const today = dailyStats.find(day => day.date === TODAY);
	assert.equal(today?.tokens, 100);

	const chart = new ChartPanel({
		syncedTotals: h.totals, statsLoading: { active: false }, modelPricing: {}, dashboardPanel: { isBackendConfigured: () => false }, getCompactNumbersSetting: () => true,
	} as unknown as ChartPanelHost);
	assert.equal(chart.buildChartData(dailyStats).totalTokens, 107);
	h.state.enabled = false;
	assert.equal(chart.buildChartData(dailyStats).totalTokens, 100);
	const off = await periodStatsOf(h).calculateDetailedStats(undefined, preloaded);
	assert.deepEqual([off.stats.today.tokens, off.stats.today.syncedUsage], [100, undefined]);
});
