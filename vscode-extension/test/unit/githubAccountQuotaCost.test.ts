import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import './githubAuthShimSetup';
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

function makeAccount(sampleData = false) {
	const stored: Array<CreditSnapshot | null> = [];
	const painted: PeriodStats[] = [];
	let detailsRefreshes = 0;
	const month = { estimatedCost: 14, estimatedCostCopilot: 10, billingGroupCosts: { 'GitHub Copilot': 10, Anthropic: 4 } } as unknown as PeriodStats;
	const detailed = { month } as DetailedStats;
	const host = {
		log: () => undefined, warn: () => undefined, error: () => undefined,
		githubActivity: { githubActivityScope: () => undefined },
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

test('an account without a metered quota stores nothing and removes nothing', async () => {
	const { internals, detailed, stored } = makeAccount();
	internals.logCopilotPlanResult({ planInfo: { copilot_plan: 'business', quota_snapshots: { premium_interactions: { entitlement: 0, unlimited: true } } } });
	internals.clearPreferredAccountBudgetState();
	internals.refreshBudgetDependentUi();
	await internals._quotaStoreQueue;
	assert.equal(detailed.month.estimatedCostCopilot, 10);
	assert.deepEqual(stored, []);
});

test('signing out removes a reading an earlier session stored, even without a lookup in this one', async () => {
	const { service, internals, stored } = makeAccount();
	await service.signOutFromGitHub();
	await internals._quotaStoreQueue;
	assert.deepEqual(stored, [null]);
});

test('sample data does not get the real account\'s usage', () => {
	const { internals, detailed } = makeAccount(true);
	internals.logCopilotPlanResult({ planInfo: planInfo(7_500) });
	internals.refreshBudgetDependentUi();
	assert.equal(detailed.month.estimatedCostCopilot, 10);
});
