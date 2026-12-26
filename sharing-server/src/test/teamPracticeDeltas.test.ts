import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { upsertUpload, type UploadEntry } from '../db.js';
import { getTeamInsights, type TeamInsights } from '../teamInsights.js';
import { computeTeamPracticeDeltasFromRows, previousWindowDays } from '../teamPracticeDeltas.js';
import { formatPracticeChange } from '../routes/teamPracticeDeltasCard.js';
import { renderTeamInsights } from '../routes/teamPage.js';
import { api } from '../routes/api.js';
import { SENTINEL, TODAY, useTeamFixture } from './teamFixture.js';

const { user } = useTeamFixture({ dirPrefix: '.team-practice-deltas-test-', firstGithubId: 830000 });

const CANDIDATE_A = 'aaaaaaaaaaaaaaaa';
/** Previous 7-day window for TODAY = 2026-03-01 is 2026-02-16 .. 2026-02-22. */
const PREVIOUS_DAY = '2026-02-20';

function upload(userId: number, overrides: Partial<UploadEntry> = {}): void {
	upsertUpload(userId, {
		day: TODAY, model: 'shared-model', datasetId: `${SENTINEL}-dataset`,
		workspaceId: `${SENTINEL}-workspace-id`, workspaceName: 'shared-repo',
		machineId: `${SENTINEL}-machine-id`, machineName: `${SENTINEL}-machine-name`,
		editor: 'shared-editor', fluencyMetrics: { privateValue: SENTINEL },
		inputTokens: 100, outputTokens: 0, interactions: 1, ...overrides,
	});
}

function practice(moments: number, skillCalls: number, candidateSessions: number): NonNullable<UploadEntry['practice']> {
	return {
		skillCandidates: [{ id: CANDIDATE_A, sessions: candidateSessions }],
		corrections: { moments, userCorrections: 0, sessions: moments + 1, sessionsWithCorrections: moments ? 1 : 0 },
		skillsByName: { pdf: skillCalls },
	};
}

function signal(team: number, previousTeam: number, own: number, previousOwn: number) {
	return {
		team, previousTeam, teamChangePercent: previousTeam ? (team - previousTeam) / previousTeam * 100 : null,
		own, previousOwn, ownChangePercent: previousOwn ? (own - previousOwn) / previousOwn * 100 : null,
	};
}

function keys(value: object, allowed: string[]): void {
	assert.deepEqual(Object.keys(value).sort(), [...allowed].sort());
}

function assertDeltasAllowlist(deltas: TeamInsights['practice']['deltas']): void {
	keys(deltas, ['previousStartDay', 'previousEndDay', 'correctionMoments', 'skillCalls', 'skillCandidateSessions', 'mcpCalls']);
	for (const s of [deltas.correctionMoments, deltas.skillCalls, deltas.skillCandidateSessions, deltas.mcpCalls]) {
		keys(s, ['team', 'previousTeam', 'teamChangePercent', 'own', 'previousOwn', 'ownChangePercent']);
		for (const value of Object.values(s)) assert.ok(value === null || typeof value === 'number');
	}
}

describe('previous comparison window', () => {
	test('is the N UTC dates immediately before the period, across month and leap-day boundaries', () => {
		assert.deepEqual(previousWindowDays('2026-02-23', 7), ['2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22']);
		assert.deepEqual(previousWindowDays('2024-03-02', 3), ['2024-02-28', '2024-02-29', '2024-03-01']);
		assert.deepEqual(previousWindowDays('2026-01-01', 1), ['2025-12-31']);
	});

	test('each supported period compares against the same number of preceding dates', () => {
		const viewer = user();
		const expected: Record<number, [string, string]> = {
			7: ['2026-02-16', '2026-02-22'],
			30: ['2026-01-01', '2026-01-30'],
			90: ['2025-09-03', '2025-12-01'],
		};
		for (const days of [7, 30, 90]) {
			const result = getTeamInsights(viewer.id, days);
			assert.equal(result.practice.deltas.previousStartDay, expected[days][0], `${days}d start`);
			assert.equal(result.practice.deltas.previousEndDay, expected[days][1], `${days}d end`);
			assert.equal(previousWindowDays(result.startDay, days).length, days);
		}
	});
});

describe('practice deltas projection', () => {
	test('empty team: all-zero signals with null change percentages', () => {
		const viewer = user();
		const deltas = getTeamInsights(viewer.id, 7).practice.deltas;
		assertDeltasAllowlist(deltas);
		for (const key of ['correctionMoments', 'skillCalls', 'skillCandidateSessions', 'mcpCalls'] as const) {
			assert.deepEqual(deltas[key], signal(0, 0, 0, 0));
		}
	});

	test('team totals and own totals per window; outside-window and future rows excluded', () => {
		const viewer = user();
		const peer = user();
		// Current window.
		upload(viewer.id, { practice: practice(2, 3, 4), activity: { mcpByServer: { github: 5 } } });
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-2`, workspaceName: 'peer-repo', practice: practice(6, 1, 2), activity: { mcpByServer: { 'peer-mcp': 1 } } });
		// Previous window.
		upload(viewer.id, { day: PREVIOUS_DAY, practice: practice(4, 3, 1), activity: { mcpByServer: { github: 2 } } });
		upload(peer.id, { day: '2026-02-16', workspaceId: `${SENTINEL}-ws-2`, practice: practice(0, 1, 1) });
		// Neither window: before the previous one, and in the future.
		upload(peer.id, { day: '2026-02-15', practice: practice(99, 99, 99), activity: { mcpByServer: { github: 99 } } });
		upload(viewer.id, { day: '2026-03-02', practice: practice(99, 99, 99), activity: { mcpByServer: { github: 99 } } });

		const result = getTeamInsights(viewer.id, 7);
		const { deltas } = result.practice;
		assertDeltasAllowlist(deltas);
		assert.deepEqual(deltas.correctionMoments, signal(8, 4, 2, 4));
		assert.equal(deltas.correctionMoments.teamChangePercent, 100);
		assert.equal(deltas.correctionMoments.ownChangePercent, -50);
		assert.deepEqual(deltas.skillCalls, signal(4, 4, 3, 3));
		assert.deepEqual(deltas.skillCandidateSessions, signal(6, 2, 4, 1));
		assert.deepEqual(deltas.mcpCalls, signal(6, 2, 5, 2));
		// Current-period totals match the trend series on the same page.
		const sum = (points: Array<{ team: number; own: number }>) => points.reduce((t, p) => ({ team: t.team + p.team, own: t.own + p.own }), { team: 0, own: 0 });
		assert.deepEqual(sum(result.practice.trends.corrections), { team: 8, own: 2 });
		assert.deepEqual(sum(result.practice.trends.mcpCalls), { team: 6, own: 5 });
		assert.ok(!JSON.stringify(deltas).includes(SENTINEL));
		assert.ok(!JSON.stringify(deltas).includes('peer-'));
	});

	test('a signal that was zero in the previous window has a null change, not Infinity', () => {
		const viewer = user();
		upload(viewer.id, { practice: practice(3, 0, 0) });
		const { correctionMoments } = getTeamInsights(viewer.id, 7).practice.deltas;
		assert.deepEqual(correctionMoments, signal(3, 0, 3, 0));
		assert.equal(correctionMoments.teamChangePercent, null);
		assert.equal(correctionMoments.ownChangePercent, null);
	});

	test('inactive viewer sees team deltas with a zero-valued own side', () => {
		const viewer = user();
		const peer = user();
		upload(peer.id, { practice: practice(5, 2, 1) });
		upload(peer.id, { day: PREVIOUS_DAY, practice: practice(10, 2, 1) });
		const result = getTeamInsights(viewer.id, 7);
		assert.equal(result.self.rank, null);
		assert.deepEqual(result.practice.deltas.correctionMoments, signal(5, 10, 0, 0));
		assert.equal(result.practice.deltas.correctionMoments.teamChangePercent, -50);
	});

	test('sibling rows of one upload count once; skill-candidate sessions are not capped at the table size', () => {
		const viewer = user();
		const candidates = Array.from({ length: 12 }, (_, index) => ({ id: index.toString(16).padStart(16, '0'), sessions: 1 }));
		const entry = { practice: { ...practice(2, 1, 0), skillCandidates: candidates }, activity: { mcpByServer: { github: 1 } } };
		upload(viewer.id, entry);
		upload(viewer.id, { ...entry, model: 'second-model', activity: { mcpByServer: { github: 1 } } });
		const result = getTeamInsights(viewer.id, 7);
		assert.equal(result.practice.skillCandidates.length, 10);
		assert.deepEqual(result.practice.deltas.correctionMoments, signal(2, 0, 2, 0));
		assert.deepEqual(result.practice.deltas.skillCalls, signal(1, 0, 1, 0));
		assert.deepEqual(result.practice.deltas.skillCandidateSessions, signal(12, 0, 12, 0));
		// MCP counters are additive across sibling rows, as in the trends and adoption table.
		assert.deepEqual(result.practice.deltas.mcpCalls, signal(2, 0, 2, 0));
	});

	test('pure form tolerates malformed JSON and invalid candidate ids', () => {
		const rows = [
			// No machine_id: callers of the published helper may build rows without it.
			{ id: 1, user_id: 1, dataset_id: 'd', day: '2026-02-02', workspace_id: 'w', workspace_name: null, practice_json: '{not json', activity_json: '[]' },
			{ id: 2, user_id: 1, dataset_id: 'd', day: '2026-02-01', workspace_id: 'w', workspace_name: null, machine_id: 'm', practice_json: JSON.stringify({ skillCandidates: [{ id: 'NOT-A-HASH', sessions: 5 }, { id: CANDIDATE_A, sessions: -3 }, { id: CANDIDATE_A, sessions: 2 }] }), activity_json: null },
		];
		const deltas = computeTeamPracticeDeltasFromRows(rows, 1, ['2026-02-02'], ['2026-02-01']);
		assert.deepEqual(deltas.skillCandidateSessions, signal(0, 2, 0, 2));
		assert.deepEqual(deltas.correctionMoments, signal(0, 0, 0, 0));
		assert.equal(deltas.previousStartDay, '2026-02-01');
		assert.equal(deltas.previousEndDay, '2026-02-01');
	});
});

describe('practice deltas over HTTP and on /team', () => {
	const app = new Hono().route('/api', api);

	test('GET /api/team-insights carries the deltas for the authenticated viewer only', async () => {
		const viewer = user();
		const peer = user();
		upload(viewer.id, { practice: practice(1, 1, 1) });
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-2`, practice: practice(3, 0, 0) });
		upload(peer.id, { day: PREVIOUS_DAY, workspaceId: `${SENTINEL}-ws-2`, practice: practice(2, 0, 0) });

		assert.equal((await app.request('/api/team-insights?days=7')).status, 401);
		globalThis.fetch = async () => Response.json({
			id: viewer.github_id, login: viewer.github_login, name: viewer.github_name, avatar_url: viewer.avatar_url,
		});
		// A userId query parameter must not switch the "own" side to the peer.
		const response = await app.request('/api/team-insights?days=7&userId=' + peer.id, {
			headers: { Authorization: `Bearer gho_fixture00000000000000000000000000000-deltas-${viewer.github_id}` },
		});
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
		const result = await response.json() as TeamInsights;
		assertDeltasAllowlist(result.practice.deltas);
		assert.deepEqual(result.practice.deltas.correctionMoments, signal(4, 2, 1, 0));
		assert.ok(!JSON.stringify(result).includes(SENTINEL));
	});

	test('/team renders the change card with team and own numbers, no peer identity', () => {
		const viewer = user();
		const peer = user();
		upload(viewer.id, { practice: practice(1, 2, 0) });
		upload(viewer.id, { day: PREVIOUS_DAY, practice: practice(2, 2, 0) });
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-2`, workspaceName: 'peer-repo', practice: practice(4, 0, 0) });
		const html = renderTeamInsights(getTeamInsights(viewer.id, 7), 'nonce');
		assert.ok(html.includes('id="team-practice-deltas"'));
		assert.ok(html.includes('Change vs previous 7 days'));
		assert.ok(html.includes('2026-02-16 to 2026-02-22'));
		const table = html.split('id="team-practice-deltas-table"')[1]?.split('</table>')[0] ?? '';
		// Correction moments: team 5 vs 2, you 1 vs 2.
		assert.ok(table.includes('<th scope="row">Correction moments</th>\n  <td>5</td><td>2</td><td>+3 (+150.0%)</td>\n  <td>1</td><td>2</td><td>−1 (−50.0%)</td>'));
		assert.ok(table.includes('<td>2</td><td>2</td><td>No change</td>'));
		assert.ok(!table.includes('peer-repo'));
		assert.ok(!html.includes(SENTINEL));
	});

	test('/team shows the change card instead of the empty state when only the previous window has data', () => {
		const viewer = user();
		upload(viewer.id, {});
		upload(viewer.id, { day: PREVIOUS_DAY, practice: practice(3, 0, 0) });
		const html = renderTeamInsights(getTeamInsights(viewer.id, 7), 'nonce');
		assert.ok(html.includes('id="team-practice-deltas"'));
		assert.ok(!html.includes('No practice insights were uploaded in this period yet.'));
		assert.ok(html.includes('−3 (−100.0%)'));
	});

	test('formatPracticeChange', () => {
		assert.equal(formatPracticeChange(5, 5, 0), 'No change');
		assert.equal(formatPracticeChange(0, 0, null), 'No change');
		assert.equal(formatPracticeChange(4, 0, null), '+4 (new)');
		assert.equal(formatPracticeChange(1500, 1000, 50), '+500 (+50.0%)');
		assert.equal(formatPracticeChange(1, 3, -66.666), '−2 (−66.7%)');
	});
});
