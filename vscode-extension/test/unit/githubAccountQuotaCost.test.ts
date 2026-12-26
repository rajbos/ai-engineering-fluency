import { after, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { authStub } from './githubAuthShimSetup';
import type { CreditSnapshot } from '../../../src/creditLedger';
import type { DetailedStats, PeriodStats } from '../../../src/types';
import { GitHubAccountService, type GitHubAccountServiceHost } from '../../src/services/githubAccountService';
import { PeriodStatsService, type PeriodStatsServiceHost } from '../../src/services/periodStatsService';

/** The private steps a plan lookup, a sign-out and a budget refresh go through. */
interface AccountInternals {
	logCopilotPlanResult(result: { planInfo?: unknown }): boolean;
	clearPreferredAccountBudgetState(): void;
	refreshBudgetDependentUi(): void;
	_quotaStoreQueue: Promise<void>;
}

const planInfo = (remaining: number) => ({ copilot_plan: 'business', quota_snapshots: { premium_interactions: { entitlement: 10_000, quota_remaining: remaining } } });

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-cost-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** What the windows of one VS Code edition share: the storage folder and the stored readings, in order. */
function sharedState() {
	return { storageDir: fs.mkdtempSync(path.join(scratch, 'storage-')), stored: [] as Array<CreditSnapshot | null> };
}

function makeAccount(sampleData = false, shared = sharedState()) {
	const { storageDir, stored } = shared;
	// Each window has its own copy: VS Code does not pass changes on to open windows.
	const globalState = new Map<string, unknown>();
	const painted: PeriodStats[] = [];
	let detailsRefreshes = 0;
	const month = { estimatedCost: 14, estimatedCostCopilot: 10, billingGroupCosts: { 'GitHub Copilot': 10, Anthropic: 4 } } as unknown as PeriodStats;
	const detailed = { month } as DetailedStats;
	const host = {
		log: () => undefined, warn: () => undefined, error: () => undefined,
		context: { globalStorageUri: { fsPath: storageDir }, globalState: {
			get: (key: string, fallback?: unknown) => globalState.get(key) ?? fallback,
			update: async (key: string, value: unknown) => { globalState.set(key, value); },
		} },
		githubActivity: { githubActivityScope: () => undefined, _purgeGitHubActivityScope: async () => undefined },
		serverMemories: { invalidateServerMemoriesCache: () => undefined },
		panels: {},
		usageAnalysisPanel: { _buildCopilotApiBalance: () => null, analysisMessageReplay: { publish: async () => undefined } },
		stats: { detailed },
		statusBar: { updateStatusBarAndTooltip: (stats: DetailedStats) => { painted.push(stats.month); } },
		detailsPanel: { refreshDetailsPanelCosts: () => { detailsRefreshes++; } },
	} as unknown as GitHubAccountServiceHost;
	const service = new GitHubAccountService(host, async reading => { stored.push(reading); });
	(host as unknown as { periodStats: PeriodStatsService }).periodStats = new PeriodStatsService({ github: service, isSampleDataModeActive: () => sampleData } as unknown as PeriodStatsServiceHost);
	return { service, internals: service as unknown as AccountInternals, detailed, stored, painted, detailsRefreshes: () => detailsRefreshes };
}

/** The quota resets by UTC month; in the hours the local month differs there is no figure to test. */
const monthEdge = new Date().getMonth() !== new Date().getUTCMonth();

test('a quota reading raises the computed month\'s Copilot cost, and signing out takes it back', { skip: monthEdge }, async () => {
	const { internals, detailed, stored, painted, detailsRefreshes } = makeAccount();
	internals.logCopilotPlanResult({ planInfo: planInfo(7_500) });
	internals.refreshBudgetDependentUi();
	assert.equal(detailed.month.estimatedCostCopilot, 25);
	assert.equal(detailed.month.untrackedCopilotCostUsd, 15);
	assert.equal(painted.at(-1)?.billingGroupCosts?.['GitHub Copilot'], 25);
	assert.equal(detailsRefreshes(), 1);

	internals.refreshBudgetDependentUi();
	assert.equal(detailed.month.estimatedCostCopilot, 25, 'not added twice');
	assert.equal(detailsRefreshes(), 1, 'an unchanged cost does not repaint Details');

	internals.clearPreferredAccountBudgetState();
	internals.refreshBudgetDependentUi();
	assert.equal(detailed.month.estimatedCostCopilot, 10);
	await internals._quotaStoreQueue;
	assert.deepEqual(stored.map(r => r?.usedCredits ?? null), [2_500, null], 'stored for the other hosts, then removed');
});

test('a lookup without a metered quota stores nothing and removes nothing', async () => {
	const { internals, detailed, stored } = makeAccount();
	internals.logCopilotPlanResult({ planInfo: { copilot_plan: 'business', quota_snapshots: { premium_interactions: { entitlement: 0, unlimited: true } } } });
	internals.refreshBudgetDependentUi();
	await internals._quotaStoreQueue;
	assert.equal(detailed.month.estimatedCostCopilot, 10);
	assert.deepEqual(stored, []);
});

test('signing out removes a reading an earlier session stored, even without a lookup in this one', async () => {
	const { service, internals, stored } = makeAccount();
	await service.signOutFromGitHub();
	await internals._quotaStoreQueue;
	assert.deepEqual(stored, [null, null]);
});

test('after a sign-out in one window, another window stores no reading until the next sign-in', async () => {
	const shared = sharedState();
	const [first, second] = [makeAccount(false, shared), makeAccount(false, shared)];
	const lookUp = async () => {
		second.internals.logCopilotPlanResult({ planInfo: planInfo(7_500) });
		await second.internals._quotaStoreQueue;
	};
	await lookUp();
	assert.ok(shared.stored.at(-1), 'signed in: stored');

	await first.service.signOutFromGitHub();
	await first.internals._quotaStoreQueue;
	assert.equal(shared.stored.at(-1), null);
	await lookUp();
	assert.equal(shared.stored.at(-1), null, 'the second window is still signed in to VS Code, but stores nothing');

	const getSession = authStub.getSession;
	authStub.getSession = async () => ({ id: 's', accessToken: 't', scopes: [], account: { id: '1', label: 'octo' } });
	Object.assign(first.service, { loadAndLogCopilotPlanInfo: async () => undefined });
	try { await first.service.authenticateWithGitHub(); } finally { authStub.getSession = getSession; }
	await lookUp();
	assert.ok(shared.stored.at(-1), 'signed in again: stored');
});

test('sample data does not get the real account\'s usage', () => {
	const { internals, detailed } = makeAccount(true);
	internals.logCopilotPlanResult({ planInfo: planInfo(7_500) });
	internals.refreshBudgetDependentUi();
	assert.equal(detailed.month.estimatedCostCopilot, 10);
});

test('a sign-out that has to wait for a pending write keeps the time it was asked for', async () => {
	const { service, internals } = makeAccount();
	const calls: Array<{ reading: CreditSnapshot | null; at: Date }> = [];
	let release: () => void = () => undefined;
	const pending = new Promise<void>(resolve => { release = resolve; });
	Object.assign(service, { storeQuotaReading: async (reading: CreditSnapshot | null, at: Date) => {
		calls.push({ reading, at });
		if (calls.length === 1) { await pending; }
	} });
	internals.logCopilotPlanResult({ planInfo: planInfo(7_500) });
	internals.clearPreferredAccountBudgetState();
	const signedOutBy = Date.now();
	await new Promise(resolve => setTimeout(resolve, 20));
	release();
	await internals._quotaStoreQueue;
	assert.equal(calls.length, 2);
	assert.equal(calls[1].reading, null);
	assert.ok(calls[1].at.getTime() <= signedOutBy, 'not the time the queue got to it');
});
