import test from 'node:test';
import * as assert from 'node:assert/strict';
import { DashboardPanel, type DashboardPanelHost } from '../../src/panels/dashboardPanel';
import { StatsStore } from '../../src/services/statsStore';

function createPanel(entities: unknown[]): DashboardPanel {
	const host = {
		backend: {
			getSettings: () => ({ enabled: true, sharingProfile: 'teamIdentified', datasetId: 'default', lookbackDays: 30, userIdentityMode: 'teamAlias', userId: 'alice' }),
			resolveEffectiveUserId: async () => 'alice',
			getAllAggEntitiesForRange: async () => entities,
		},
		calculateEstimatedCost: () => 1.5,
		calculateMaturityScores: async () => ({ overallStage: 3, overallLabel: 'Local', categories: [{ category: 'Tools', icon: 'T', stage: 3, tips: [] }] }),
		periodStats: { calculateDetailedStats: async () => ({ dailyStats: [] }) },
		stats: new StatsStore(),
		log: () => {},
		warn: () => {},
	};
	return new DashboardPanel(host as unknown as DashboardPanelHost);
}

test('getDashboardData aggregates prefixed entities into personal totals and a ranked leaderboard', async () => {
	const panel = createPanel([
		{ userId: 'u:alice', datasetId: 'ds:default', machineId: 'mc:m1', workspaceId: 'w:w1', model: 'm:gpt-4o', day: 'd:2026-01-02', inputTokens: 10, outputTokens: 5, interactions: 2 },
		{ userId: 'u:bob', datasetId: 'ds:default', machineId: 'mc:m2', workspaceId: 'w:w2', model: 'm:gpt-4o', day: 'd:2026-01-01', inputTokens: 100, outputTokens: 'n/a', interactions: 1,
			schemaVersion: 4, agentModeCount: 3, toolCallsJson: '{"total":2,"byTool":{"bash":2}}', contextRefsJson: '{"file":1,"byKind":{"copilot.file":1}}', mcpToolsJson: '{"total":1,"byServer":{"github":{"total":1}}}', modelSwitchingJson: 'not json' },
	]);

	const data = await (panel as unknown as { getDashboardData(): Promise<any> }).getDashboardData();

	assert.equal(data.personal.totalTokens, 15);
	assert.equal(data.personal.totalInteractions, 2);
	assert.equal(data.personal.totalCost, 1.5);
	assert.deepEqual(data.personal.devices, ['m1']);
	assert.deepEqual(data.personal.modelUsage['gpt-4o'], { inputTokens: 10, outputTokens: 5, sessions: 0 });
	assert.deepEqual(data.team.members.map((m: any) => [m.userId, m.rank, m.totalTokens]), [['bob', 1, 100], ['alice', 2, 15]]);
	assert.equal(data.team.totalTokens, 115);
	assert.equal(data.team.averageTokensPerUser, 57.5);
	assert.equal(data.team.firstDate, '2026-01-01');
	assert.equal(data.team.lastDate, '2026-01-02');
	assert.equal(typeof data.team.members[0].fluencyStage, 'number');
	assert.equal(data.team.members[1].fluencyLabel, 'Local');
});
