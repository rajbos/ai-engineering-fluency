import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { getAdminPracticeRows, getDb, upsertUpload, upsertUserFluencyScore, type UploadEntry } from '../db.js';
import { getTeamInsights, type TeamInsights } from '../teamInsights.js';
import { computeAdminPracticeInsights, computeTeamPracticeInsightsFromRows } from '../teamPracticeInsights.js';
import { renderAdminBreakdown } from '../routes/adminBreakdown.js';
import { renderTeamInsights } from '../routes/teamPage.js';
import { api } from '../routes/api.js';
import { validateEntry, validatePractice } from '../validation/uploadSchema.js';
import { SENTINEL, TODAY, useTeamFixture } from './teamFixture.js';

const { user } = useTeamFixture({ dirPrefix: '.team-practice-test-', firstGithubId: 810000 });

function upload(userId: number, overrides: Partial<UploadEntry> = {}): void {
	upsertUpload(userId, {
		day: TODAY, model: 'shared-model', datasetId: `${SENTINEL}-dataset`,
		workspaceId: `${SENTINEL}-workspace-id`, workspaceName: 'shared-repo',
		machineId: `${SENTINEL}-machine-id`, machineName: `${SENTINEL}-machine-name`,
		editor: 'shared-editor', fluencyMetrics: { privateValue: SENTINEL },
		inputTokens: 100, outputTokens: 0, interactions: 1, ...overrides,
	});
}

function keys(value: object, allowed: string[]): void {
	assert.deepEqual(Object.keys(value).sort(), [...allowed].sort());
}

/** The pure form has no `deltas`; the full projection (`getTeamInsights`) must carry them. */
function assertPracticeAllowlist(practice: Omit<TeamInsights['practice'], 'deltas'> & Partial<Pick<TeamInsights['practice'], 'deltas'>>): void {
	const { deltas } = practice;
	keys(practice, ['skillCandidates', 'corrections', 'skills', 'mcpAdoption', 'fluency', 'trends', ...(deltas ? ['deltas'] : [])]);
	if (deltas) {
		keys(deltas, ['previousStartDay', 'previousEndDay', 'correctionMoments', 'skillCalls', 'skillCandidateSessions', 'mcpCalls']);
		for (const signal of [deltas.correctionMoments, deltas.skillCalls, deltas.skillCandidateSessions, deltas.mcpCalls]) {
			keys(signal, ['team', 'previousTeam', 'teamChangePercent', 'own', 'previousOwn', 'ownChangePercent']);
		}
	}
	keys(practice.trends, ['corrections', 'skillCalls', 'mcpCalls']);
	for (const trend of [practice.trends.corrections, practice.trends.skillCalls, practice.trends.mcpCalls]) {
		for (const point of trend) keys(point, ['day', 'team', 'own']);
	}
	for (const candidate of practice.skillCandidates) keys(candidate, ['id', 'sessions', 'uploaders', 'ownSessions']);
	keys(practice.corrections, ['team', 'self', 'byRepository', 'trendsByRepository']);
	assert.deepEqual(practice.corrections.trendsByRepository.map(t => t.label), practice.corrections.byRepository.map(r => r.label));
	for (const trend of practice.corrections.trendsByRepository) {
		keys(trend, ['label', 'points']);
		for (const point of trend.points) keys(point, ['day', 'team', 'own']);
	}
	keys(practice.corrections.team, ['moments', 'userCorrections', 'sessions', 'sessionsWithCorrections', 'uploaders']);
	keys(practice.corrections.self, ['moments', 'userCorrections', 'sessions', 'sessionsWithCorrections']);
	for (const repo of practice.corrections.byRepository) {
		keys(repo, ['label', 'moments', 'userCorrections', 'sessions', 'sessionsWithCorrections', 'sharePercent',
			'uploaders', 'ownMoments', 'ownSessionsWithCorrections', 'ownSessions']);
	}
	for (const skill of practice.skills) keys(skill, ['name', 'calls', 'activeUsers', 'ownCalls']);
	for (const server of practice.mcpAdoption) keys(server, ['name', 'calls', 'uploaders', 'adoptionPercent', 'ownCalls']);
	keys(practice.fluency, ['scoredMembers', 'selfOverallStage', 'overall', 'categories']);
	for (const stage of practice.fluency.overall) keys(stage, ['stage', 'members']);
	for (const category of practice.fluency.categories) {
		keys(category, ['category', 'stages']);
		for (const stage of category.stages) keys(stage, ['stage', 'members']);
	}
}

const CANDIDATE_A = 'aaaaaaaaaaaaaaaa';
const CANDIDATE_B = 'bbbbbbbbbbbbbbbb';

function practice(overrides: Partial<NonNullable<UploadEntry['practice']>> = {}): NonNullable<UploadEntry['practice']> {
	return {
		skillCandidates: [{ id: CANDIDATE_A, sessions: 3 }],
		corrections: { moments: 4, userCorrections: 2, sessions: 9, sessionsWithCorrections: 3 },
		skillsByName: { pdf: 2 },
		...overrides,
	};
}

describe('team practice insights projection', () => {
	test('empty team returns the zero-shaped allowlisted practice object', () => {
		const viewer = user();
		const result = getTeamInsights(viewer.id, 7);
		assertPracticeAllowlist(result.practice);
		assert.deepEqual(result.practice.skillCandidates, []);
		assert.deepEqual(result.practice.corrections.team, { moments: 0, userCorrections: 0, sessions: 0, sessionsWithCorrections: 0, uploaders: 0 });
		assert.deepEqual(result.practice.corrections.self, { moments: 0, userCorrections: 0, sessions: 0, sessionsWithCorrections: 0 });
		assert.deepEqual(result.practice.corrections.byRepository, []);
		assert.deepEqual(result.practice.skills, []);
		assert.deepEqual(result.practice.mcpAdoption, []);
		assert.deepEqual(result.practice.fluency.overall, [1, 2, 3, 4].map(stage => ({ stage, members: 0 })));
		assert.equal(result.practice.fluency.scoredMembers, 0);
		assert.equal(result.practice.fluency.selfOverallStage, null);
		assert.ok(!JSON.stringify(result).includes(SENTINEL));
	});

	test('two machines of one user add up in the team, admin and delta totals, without exposing the machine', () => {
		const viewer = user();
		for (const machineId of [`${SENTINEL}-laptop`, `${SENTINEL}-container`]) {
			// Sibling model rows of one machine still count once.
			upload(viewer.id, { machineId, practice: practice() });
			upload(viewer.id, { machineId, model: 'other-model', practice: practice() });
		}
		const result = getTeamInsights(viewer.id, 7);
		assertPracticeAllowlist(result.practice);
		const corrections = { moments: 8, userCorrections: 4, sessions: 18, sessionsWithCorrections: 6 };
		assert.deepEqual(result.practice.corrections.team, { ...corrections, uploaders: 1 });
		assert.deepEqual(result.practice.corrections.self, corrections);
		assert.deepEqual(result.practice.skills, [{ name: 'pdf', calls: 4, activeUsers: 1, ownCalls: 4 }]);
		assert.deepEqual(result.practice.skillCandidates, [{ id: CANDIDATE_A, sessions: 6, uploaders: 1, ownSessions: 6 }]);
		assert.equal(result.practice.deltas.skillCandidateSessions.team, 6);
		assert.ok(!JSON.stringify(result).includes(SENTINEL));

		// SQLite's date('now') ignores the mocked clock, so use a window that always covers TODAY.
		const [admin] = computeAdminPracticeInsights(getAdminPracticeRows(100_000));
		assert.deepEqual(admin.corrections, corrections);
		assert.equal(admin.skillCandidateSessions, 6);
		assert.deepEqual(admin.topSkills, [{ name: 'pdf', calls: 4 }]);
	});

	test('skill candidates group across uploaders by hash and dedup sibling rows of one (user, day)', () => {
		const viewer = user();
		const peer = user();
		// Two model rows of the same (day, workspace) carry the same day-level candidate list.
		upload(viewer.id, { practice: practice() });
		upload(viewer.id, { model: 'other-model', practice: practice({ skillCandidates: [{ id: CANDIDATE_A, sessions: 3 }] }) });
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-2`, workspaceName: 'other-repo', practice: practice({ skillCandidates: [{ id: CANDIDATE_A, sessions: 5 }, { id: CANDIDATE_B, sessions: 2 }] }) });
		const result = getTeamInsights(viewer.id, 7);
		assertPracticeAllowlist(result.practice);
		assert.deepEqual(result.practice.skillCandidates, [
			{ id: CANDIDATE_A, sessions: 8, uploaders: 2, ownSessions: 3 },
			{ id: CANDIDATE_B, sessions: 2, uploaders: 1, ownSessions: 0 },
		]);
		assert.ok(!JSON.stringify(result).includes(SENTINEL));
	});

	test('corrections aggregate per repository with share of sessions, self numbers and unnamed bucket', () => {
		const viewer = user();
		const peer = user();
		upload(viewer.id, { practice: practice({ corrections: { moments: 4, userCorrections: 2, sessions: 9, sessionsWithCorrections: 3 } }) });
		upload(viewer.id, { model: 'other-model', practice: practice({ corrections: { moments: 4, userCorrections: 2, sessions: 9, sessionsWithCorrections: 3 } }) });
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-2`, workspaceName: 'peer-repo', practice: practice({ corrections: { moments: 6, userCorrections: 1, sessions: 10, sessionsWithCorrections: 2 } }) });
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-3`, workspaceName: undefined, model: 'unnamed-model', practice: practice({ corrections: { moments: 1, userCorrections: 0, sessions: 4, sessionsWithCorrections: 1 } }) });
		const result = getTeamInsights(viewer.id, 7);
		const { corrections } = result.practice;
		assert.deepEqual(corrections.team, { moments: 11, userCorrections: 3, sessions: 23, sessionsWithCorrections: 6, uploaders: 2 });
		assert.deepEqual(corrections.self, { moments: 4, userCorrections: 2, sessions: 9, sessionsWithCorrections: 3 });
		assert.deepEqual(corrections.byRepository, [
			{ label: 'peer-repo', moments: 6, userCorrections: 1, sessions: 10, sessionsWithCorrections: 2, sharePercent: 20, uploaders: 1, ownMoments: 0, ownSessionsWithCorrections: 0, ownSessions: 0 },
			{ label: 'shared-repo', moments: 4, userCorrections: 2, sessions: 9, sessionsWithCorrections: 3, sharePercent: 3 / 9 * 100, uploaders: 1, ownMoments: 4, ownSessionsWithCorrections: 3, ownSessions: 9 },
			{ label: 'Unnamed workspaces', moments: 1, userCorrections: 0, sessions: 4, sessionsWithCorrections: 1, sharePercent: 25, uploaders: 1, ownMoments: 0, ownSessionsWithCorrections: 0, ownSessions: 0 },
		]);
		assert.ok(!JSON.stringify(result).includes(SENTINEL));
	});

	test('skills aggregate with uploader counts and dedup sibling rows; MCP adoption uses all rows additively', () => {
		const viewer = user();
		const peer = user();
		upload(viewer.id, { practice: practice({ skillsByName: { pdf: 2, review: 1 } }), activity: { mcpByServer: { github: 3 }, mcpCalls: 3 } });
		upload(viewer.id, { model: 'other-model', practice: practice({ skillsByName: { pdf: 2, review: 1 } }), activity: { mcpByServer: { github: 2 }, mcpCalls: 2 } });
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-2`, practice: practice({ skillsByName: { pdf: 4 } }), activity: { mcpByServer: { github: 1, context7: 5 }, mcpCalls: 6 } });
		const result = getTeamInsights(viewer.id, 7);
		assert.deepEqual(result.practice.skills, [
			{ name: 'pdf', calls: 6, activeUsers: 2, ownCalls: 2 },
			{ name: 'review', calls: 1, activeUsers: 1, ownCalls: 1 },
		]);
		// mcpByServer is additive across an entry's model rows, like the activity breakdowns.
		assert.deepEqual(result.practice.mcpAdoption, [
			{ name: 'github', calls: 6, uploaders: 2, adoptionPercent: 100, ownCalls: 5 },
			{ name: 'context7', calls: 5, uploaders: 1, adoptionPercent: 50, ownCalls: 0 },
		]);
		assert.ok(!JSON.stringify(result).includes(SENTINEL));
	});

	test('rows outside the selected period are excluded from practice insights', () => {
		const viewer = user();
		const peer = user();
		upload(viewer.id, { practice: practice() });
		upload(peer.id, { day: '2026-02-20', workspaceId: `${SENTINEL}-ws-old`, practice: practice({ skillCandidates: [{ id: CANDIDATE_B, sessions: 9 }] }) });
		const result = getTeamInsights(viewer.id, 7);
		assert.deepEqual(result.practice.skillCandidates, [{ id: CANDIDATE_A, sessions: 3, uploaders: 1, ownSessions: 3 }]);
		assert.equal(result.practice.corrections.team.uploaders, 1);
	});

	test('fluency distribution counts active uploaders per stage, overall and per category, with self stage only', () => {
		const viewer = user();
		const peer = user();
		const inactive = user();
		upload(viewer.id, { practice: practice() });
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-2` });
		upsertUserFluencyScore(viewer.id, JSON.stringify({
			overallStage: 3, overallLabel: 'Stage 3',
			categories: [
				{ category: 'Agentic', icon: 'a', stage: 3, tips: [`${SENTINEL}-tip`] },
				{ category: 'Context Engineering', icon: 'c', stage: 4, tips: [] },
			],
		}));
		upsertUserFluencyScore(peer.id, JSON.stringify({
			overallStage: 2, overallLabel: 'Stage 2',
			categories: [{ category: 'Agentic', icon: 'a', stage: 1, tips: [] }],
		}));
		// An inactive user's stored score must not enter the distribution.
		upsertUserFluencyScore(inactive.id, JSON.stringify({ overallStage: 4, categories: [{ category: 'Agentic', stage: 4 }] }));
		// An invalid score is skipped entirely.
		upsertUserFluencyScore(peer.id, JSON.stringify({ overallStage: 9, categories: 'nope' }));
		const result = getTeamInsights(viewer.id, 7);
		const { fluency } = result.practice;
		assert.equal(fluency.scoredMembers, 1, 'the peer score was overwritten with an invalid one');
		assert.deepEqual(fluency.overall, [{ stage: 1, members: 0 }, { stage: 2, members: 0 }, { stage: 3, members: 1 }, { stage: 4, members: 0 }]);
		assert.equal(fluency.selfOverallStage, 3);
		assert.deepEqual(fluency.categories, [
			{ category: 'Agentic', stages: [{ stage: 1, members: 0 }, { stage: 2, members: 0 }, { stage: 3, members: 1 }, { stage: 4, members: 0 }] },
			{ category: 'Context Engineering', stages: [{ stage: 1, members: 0 }, { stage: 2, members: 0 }, { stage: 3, members: 0 }, { stage: 4, members: 1 }] },
		]);
		assert.ok(!JSON.stringify(result).includes(SENTINEL));
	});

	test('fluency distribution includes every active uploader with a valid score, viewer or not', () => {
		const viewer = user();
		const peer = user();
		upload(viewer.id, {});
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-2` });
		upsertUserFluencyScore(viewer.id, JSON.stringify({ overallStage: 1, categories: [] }));
		upsertUserFluencyScore(peer.id, JSON.stringify({ overallStage: 4, categories: [{ category: 'Agentic', stage: 2 }] }));
		const result = getTeamInsights(viewer.id, 7);
		assert.equal(result.practice.fluency.scoredMembers, 2);
		assert.deepEqual(result.practice.fluency.overall, [
			{ stage: 1, members: 1 }, { stage: 2, members: 0 }, { stage: 3, members: 0 }, { stage: 4, members: 1 },
		]);
		assert.equal(result.practice.fluency.selfOverallStage, 1);
		assert.deepEqual(result.practice.fluency.categories, [
			{ category: 'Agentic', stages: [{ stage: 1, members: 0 }, { stage: 2, members: 1 }, { stage: 3, members: 0 }, { stage: 4, members: 0 }] },
		]);
	});
});

describe('practice insights from injected rows (pure form)', () => {
	test('ignores malformed practice/activity JSON and non-positive counts instead of crashing', () => {
		const viewer = user();
		const rows = [
			{ id: 1, user_id: viewer.id, dataset_id: 'default', day: TODAY, workspace_id: 'ws', workspace_name: 'shared-repo', machine_id: 'm', practice_json: 'not json', activity_json: '{broken' },
			{ id: 2, user_id: viewer.id, dataset_id: 'default', day: TODAY, workspace_id: 'ws', workspace_name: 'shared-repo', machine_id: 'm', practice_json: JSON.stringify({ corrections: { moments: -5, sessions: 2 }, skillCandidates: [{ id: 'zz', sessions: 1 }, { id: CANDIDATE_A, sessions: 0 }], skillsByName: { '': 3, pdf: -1 } }), activity_json: JSON.stringify({ mcpByServer: { github: 0 } }) },
		];
		const result = computeTeamPracticeInsightsFromRows(rows, [], viewer.id, [TODAY], [viewer.id]);
		assertPracticeAllowlist(result);
		assert.deepEqual(result.corrections.team, { moments: 0, userCorrections: 0, sessions: 2, sessionsWithCorrections: 0, uploaders: 1 });
		assert.deepEqual(result.skillCandidates, []);
		assert.deepEqual(result.skills, []);
		assert.deepEqual(result.mcpAdoption, []);
	});
});

describe('validatePractice', () => {
	test('accepts a valid practice object and null-ish values', () => {
		assert.equal(validatePractice(practice()), null);
		assert.equal(validatePractice({}), null);
		assert.equal(validateEntry({ day: TODAY, model: 'm', workspaceId: 'w', machineId: 'm', inputTokens: 1, outputTokens: 0, interactions: 0, practice: null }), null);
	});

	test('rejects non-objects, unknown keys and prompt-like free text', () => {
		assert.match(validatePractice([])!, /must be an object/);
		assert.match(validatePractice({ prompts: ['secret prompt text'] })!, /not an accepted field/);
		assert.match(validatePractice({ corrections: { snippet: 'secret' } })!, /not an accepted counter/);
		assert.match(validateEntry({ day: TODAY, model: 'm', workspaceId: 'w', machineId: 'm', inputTokens: 1, outputTokens: 0, interactions: 0, practice: { skillCandidates: [{ id: CANDIDATE_A, sessions: 1, prompt: 'secret' }] } })!, /not an accepted field/);
	});

	test('rejects malformed candidates, counters and name maps', () => {
		assert.match(validatePractice({ skillCandidates: 'x' })!, /array/);
		assert.match(validatePractice({ skillCandidates: Array.from({ length: 11 }, () => ({ id: CANDIDATE_A, sessions: 1 })) })!, /too many candidates/);
		assert.match(validatePractice({ skillCandidates: [{ id: 'not-hex!', sessions: 1 }] })!, /hex/);
		assert.match(validatePractice({ skillCandidates: [{ id: CANDIDATE_A, sessions: -1 }] })!, /sessions/);
		assert.match(validatePractice({ skillCandidates: [{ id: CANDIDATE_A, sessions: 1.5 }] })!, /sessions/);
		assert.match(validatePractice({ corrections: { moments: 10_000_001 } })!, /moments/);
		assert.match(validatePractice({ skillsByName: ['pdf'] })!, /name/);
		assert.match(validatePractice({ skillsByName: { ['x'.repeat(129)]: 1 } })!, /longer than/);
		const tooMany = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`skill-${i}`, 1]));
		assert.match(validatePractice({ skillsByName: tooMany })!, /too many names/);
		// 50 maximally long names: control characters JSON-escape to 6 bytes each, so this
		// valid shape is far over the byte cap and must be rejected for size.
		const huge = { skillsByName: Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['\u0001'.repeat(120) + i, 1])) };
		assert.match(validatePractice(huge)!, /too large/);
	});
});

describe('practice insights over HTTP', () => {
	const app = new Hono().route('/api', api);

	test('GET /api/team-insights is bearer-only, private no-store and carries the practice projection', async () => {
		const viewer = user();
		const peer = user();
		upload(viewer.id, { practice: practice() });
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-2`, workspaceName: 'peer-repo', activity: { mcpByServer: { github: 2 } }, practice: practice({ skillCandidates: [{ id: CANDIDATE_A, sessions: 2 }] }) });
		upsertUserFluencyScore(peer.id, JSON.stringify({ overallStage: 4, categories: [{ category: 'Agentic', stage: 4, tips: [SENTINEL] }] }));

		const unauthenticated = await app.request('/api/team-insights?days=7');
		assert.equal(unauthenticated.status, 401);

		globalThis.fetch = async () => Response.json({
			id: viewer.github_id, login: viewer.github_login,
			name: viewer.github_name, avatar_url: viewer.avatar_url,
		});
		const response = await app.request('/api/team-insights?days=7&userId=' + peer.id, {
			headers: { Authorization: `Bearer gho_fixture00000000000000000000000000000-practice-${viewer.github_id}` },
		});
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
		const result = await response.json() as TeamInsights;
		assert.deepEqual(result, getTeamInsights(viewer.id, 7));
		assertPracticeAllowlist(result.practice);
		assert.deepEqual(result.practice.skillCandidates, [{ id: CANDIDATE_A, sessions: 5, uploaders: 2, ownSessions: 3 }]);
		assert.deepEqual(result.practice.mcpAdoption, [{ name: 'github', calls: 2, uploaders: 1, adoptionPercent: 50, ownCalls: 0 }]);
		assert.equal(result.practice.fluency.scoredMembers, 1);
		assert.ok(!JSON.stringify(result).includes(SENTINEL));
	});

	test('POST /api/upload stores practice, replaces it on re-upload and rejects invalid practice per entry', async () => {
		const owner = user();
		globalThis.fetch = async () => Response.json({
			id: owner.github_id, login: owner.github_login, name: owner.github_name, avatar_url: 'https://example.test/avatar',
		});
		const headers = { Authorization: 'Bearer gho_fixture00000000000000000000000000000-practice-upload', 'Content-Type': 'application/json' };
		const base = { day: TODAY, model: 'model-a', workspaceId: 'ws', machineId: 'm', inputTokens: 5, outputTokens: 1, interactions: 1 };

		const first = await app.request('/api/upload', {
			method: 'POST', headers,
			body: JSON.stringify([
				{ ...base, practice: practice() },
				{ ...base, model: 'model-b', practice: { skillCandidates: [{ id: 'nope', sessions: 1 }] } },
			]),
		});
		assert.equal(first.status, 200);
		const body = await first.json() as { uploaded: number; errors?: string[] };
		assert.equal(body.uploaded, 1);
		assert.equal(body.errors?.length, 1);
		assert.match(body.errors![0], /Entry 1: "practice\.skillCandidates\[0\]\.id"/);

		const stored = getDb().prepare('SELECT practice_json FROM usage_uploads WHERE user_id = ?').get(owner.id) as { practice_json: string };
		assert.deepEqual(JSON.parse(stored.practice_json), practice());

		const second = await app.request('/api/upload', { method: 'POST', headers, body: JSON.stringify([{ ...base }]) });
		assert.equal((await second.json() as { uploaded: number }).uploaded, 1);
		const replaced = getDb().prepare('SELECT practice_json FROM usage_uploads WHERE user_id = ?').get(owner.id) as { practice_json: string | null };
		assert.equal(replaced.practice_json, null);
	});
});

describe('practice insights on the /team page', () => {
	test('renders the sections with team labels and self numbers, never peer identity or prompt text', () => {
		const viewer = user();
		const peer = user();
		upload(viewer.id, {
			practice: practice(),
			activity: { mcpByServer: { github: 2 }, mcpCalls: 2 },
		});
		upload(peer.id, {
			workspaceId: `${SENTINEL}-ws-2`, workspaceName: 'peer-repo',
			practice: practice({ corrections: { moments: 6, userCorrections: 1, sessions: 10, sessionsWithCorrections: 2 }, skillsByName: { 'peer-skill': 4 }, skillCandidates: [{ id: CANDIDATE_A, sessions: 5 }] }),
			activity: { mcpByServer: { github: 1, 'peer-mcp': 3 }, mcpCalls: 4 },
		});
		upsertUserFluencyScore(viewer.id, JSON.stringify({ overallStage: 3, categories: [{ category: 'Agentic', stage: 3, tips: [SENTINEL] }] }));
		const html = renderTeamInsights(getTeamInsights(viewer.id, 7), 'nonce');
		// Sections exist with their tables.
		for (const id of ['team-practice-candidates', 'team-practice-corrections', 'team-practice-skills', 'team-practice-mcp', 'team-practice-fluency']) {
			assert.ok(html.includes(`id="${id}"`), `missing section ${id}`);
		}
		// Trend line chart with mode buttons and the two adoption bar charts.
		assert.ok(html.includes('id="team-practice-trends-chart"'));
		for (const mode of ['corrections', 'skillCalls', 'mcpCalls']) {
			assert.ok(html.includes(`data-practice-trend="${mode}"`), `missing trend mode ${mode}`);
		}
		assert.ok(html.includes('id="team-practice-mcp-chart"'));
		assert.ok(html.includes('id="team-practice-skills-chart"'));
		// Chart payload carries only numeric series keyed by server-generated dates.
		assert.ok(html.includes('&quot;trends&quot;') || html.includes('"trends"'));
		assert.ok(html.includes(`<code>${CANDIDATE_A}</code>`));
		assert.ok(html.includes('<th scope="row">shared-repo</th>'));
		assert.ok(html.includes('<th scope="row">peer-repo</th>'));
		assert.ok(html.includes('<th scope="row">pdf</th>'));
		assert.ok(html.includes('<th scope="row">peer-skill</th>'));
		assert.ok(html.includes('<th scope="row">github</th>'));
		assert.ok(html.includes('<th scope="row">peer-mcp</th>'));
		assert.ok(html.includes('Stage 3'));
		// Candidate sessions and uploader counts are team aggregates next to own numbers.
		assert.ok(html.includes('<td>8</td><td>2</td><td>3</td>'));
		// No peer identity, fluency tips or grouping ids anywhere in the page.
		assert.ok(!html.includes(SENTINEL));
		assert.ok(!/user_?[iI]d/.test(html));
		// The member table and daily numbers carry no practice labels.
		const memberTable = html.split('id="team-member-table"')[1]?.split('</table>')[0] ?? '';
		for (const label of ['peer-repo', 'peer-skill', 'peer-mcp', CANDIDATE_A]) {
			assert.ok(!memberTable.includes(label), `member table carries ${label}`);
		}
	});

	test('renders the empty-state card when no practice data was uploaded', () => {
		const viewer = user();
		upload(viewer.id, {});
		const html = renderTeamInsights(getTeamInsights(viewer.id, 30), 'nonce');
		assert.ok(html.includes('id="team-practice"'));
		assert.ok(html.includes('No practice insights were uploaded in this period yet.'));
	});
});

describe('practice trends', () => {
	test('per-day team and own series for corrections, skill calls and MCP calls, zero-filled over the period', () => {
		const viewer = user();
		const peer = user();
		upload(viewer.id, {
			practice: practice({ corrections: { moments: 2, userCorrections: 1, sessions: 4, sessionsWithCorrections: 1 }, skillsByName: { pdf: 2 } }),
			activity: { mcpByServer: { github: 3 } },
		});
		upload(viewer.id, {
			day: '2026-02-28',
			practice: practice({ corrections: { moments: 1, userCorrections: 0, sessions: 2, sessionsWithCorrections: 1 }, skillsByName: { pdf: 1 } }),
			activity: { mcpByServer: { github: 1 } },
		});
		upload(peer.id, {
			day: '2026-02-28', workspaceId: `${SENTINEL}-ws-2`,
			practice: practice({ corrections: { moments: 5, userCorrections: 2, sessions: 6, sessionsWithCorrections: 4 }, skillsByName: { review: 4 } }),
			activity: { mcpByServer: { context7: 2 } },
		});
		const result = getTeamInsights(viewer.id, 7);
		assertPracticeAllowlist(result.practice);
		const trends = result.practice.trends;
		for (const series of [trends.corrections, trends.skillCalls, trends.mcpCalls]) {
			assert.equal(series.length, 7);
			assert.deepEqual(series.map(p => p.day), ['2026-02-23', '2026-02-24', '2026-02-25', '2026-02-26', '2026-02-27', '2026-02-28', '2026-03-01']);
		}
		const byDay = (series: typeof trends.corrections) => Object.fromEntries(series.map(p => [p.day, p]));
		assert.deepEqual(byDay(trends.corrections)['2026-03-01'], { day: '2026-03-01', team: 2, own: 2 });
		assert.deepEqual(byDay(trends.corrections)['2026-02-28'], { day: '2026-02-28', team: 6, own: 1 });
		assert.deepEqual(byDay(trends.corrections)['2026-02-27'], { day: '2026-02-27', team: 0, own: 0 });
		assert.deepEqual(byDay(trends.skillCalls)['2026-03-01'], { day: '2026-03-01', team: 2, own: 2 });
		assert.deepEqual(byDay(trends.skillCalls)['2026-02-28'], { day: '2026-02-28', team: 5, own: 1 });
		assert.deepEqual(byDay(trends.mcpCalls)['2026-03-01'], { day: '2026-03-01', team: 3, own: 3 });
		assert.deepEqual(byDay(trends.mcpCalls)['2026-02-28'], { day: '2026-02-28', team: 3, own: 1 });
		assert.ok(!JSON.stringify(result).includes(SENTINEL));
	});

	test('rows outside the period do not enter the trends', () => {
		const viewer = user();
		upload(viewer.id, { practice: practice() });
		upload(viewer.id, { day: '2026-02-20', practice: practice({ corrections: { moments: 99, userCorrections: 0, sessions: 99, sessionsWithCorrections: 99 } }) });
		const result = getTeamInsights(viewer.id, 7);
		assert.ok(result.practice.trends.corrections.every(p => p.team <= 4));
	});
});

describe('per-repository correction trends (issue #3047)', () => {
	const WEEK = ['2026-02-23', '2026-02-24', '2026-02-25', '2026-02-26', '2026-02-27', '2026-02-28', '2026-03-01'];
	const corrections = (moments: number) => practice({ corrections: { moments, userCorrections: 0, sessions: moments, sessionsWithCorrections: moments } });

	test('each listed repository gets a zero-filled daily team series plus only the viewer\'s own', () => {
		const viewer = user();
		const peer = user();
		const otherPeer = user();
		upload(viewer.id, { practice: corrections(2) });
		upload(viewer.id, { model: 'other-model', practice: corrections(2) });
		upload(peer.id, { day: '2026-02-28', workspaceId: `${SENTINEL}-ws-2`, practice: corrections(5) });
		upload(otherPeer.id, { day: '2026-02-26', workspaceId: `${SENTINEL}-ws-3`, workspaceName: 'peer-only-repo', practice: corrections(7) });
		const result = getTeamInsights(viewer.id, 7);
		assertPracticeAllowlist(result.practice);
		const trends = Object.fromEntries(result.practice.corrections.trendsByRepository.map(t => [t.label, t.points]));
		for (const points of Object.values(trends)) assert.deepEqual(points.map(p => p.day), WEEK);
		const byDay = (points: Array<{ day: string; team: number; own: number }>) => Object.fromEntries(points.map(p => [p.day, { team: p.team, own: p.own }]));
		// Sibling model rows of one (day, workspace) are deduplicated, as in the totals.
		assert.deepEqual(byDay(trends['shared-repo'])['2026-03-01'], { team: 2, own: 2 });
		assert.deepEqual(byDay(trends['shared-repo'])['2026-02-28'], { team: 5, own: 0 });
		assert.deepEqual(byDay(trends['shared-repo'])['2026-02-27'], { team: 0, own: 0 });
		// A repository only a peer works in carries the team aggregate and a zero own series.
		assert.deepEqual(byDay(trends['peer-only-repo'])['2026-02-26'], { team: 7, own: 0 });
		assert.ok(trends['peer-only-repo'].every(p => p.own === 0));
		// Series sum to the period totals in the table.
		for (const repo of result.practice.corrections.byRepository) {
			assert.equal(trends[repo.label].reduce((sum, p) => sum + p.team, 0), repo.moments);
			assert.equal(trends[repo.label].reduce((sum, p) => sum + p.own, 0), repo.ownMoments);
		}
		assert.ok(!JSON.stringify(result).includes(SENTINEL));
	});

	test('the drill-down is bounded by the repository table cap', () => {
		const rows = Array.from({ length: 25 }, (_, i) => ({
			id: i + 1, user_id: 2, dataset_id: 'default', day: TODAY, workspace_id: `ws${i}`, workspace_name: `repo-${String(i).padStart(2, '0')}`,
			practice_json: JSON.stringify(corrections(i + 1)), activity_json: null,
		}));
		const result = computeTeamPracticeInsightsFromRows(rows as never[], [], 1, WEEK, [2]);
		assert.equal(result.corrections.byRepository.length, 20);
		assert.equal(result.corrections.trendsByRepository.length, 20);
		assert.deepEqual(result.corrections.trendsByRepository.map(t => t.label), result.corrections.byRepository.map(r => r.label));
		assert.equal(result.corrections.trendsByRepository[0].label, 'repo-24');
	});

	test('/team renders the drill-down select with aggregate labels and a numbers-only chart payload', () => {
		const viewer = user();
		const peer = user();
		upload(viewer.id, { practice: corrections(2) });
		upload(peer.id, { workspaceId: `${SENTINEL}-ws-2`, workspaceName: 'peer-repo', practice: corrections(6) });
		const html = renderTeamInsights(getTeamInsights(viewer.id, 7), 'nonce');
		const drill = html.split('id="team-practice-repo-trend"')[1]?.split('</canvas>')[0] ?? '';
		assert.ok(html.includes('<div id="team-practice-repo-trend" hidden>'), 'hidden until the chart script runs');
		assert.ok(drill.includes('<option value="0">peer-repo</option>'));
		assert.ok(drill.includes('<option value="1">shared-repo</option>'));
		assert.ok(drill.includes('id="team-practice-repo-chart"'));
		// The chart payload carries numeric arrays only: no labels, days or ids per repository.
		const chartData = /var data = (\{"trends":.*?\});\n/.exec(html)?.[1];
		assert.ok(chartData, 'practice chart payload present');
		const parsed = (JSON.parse(chartData) as { repositoryTrends: Array<Record<string, unknown>> }).repositoryTrends;
		const payload = JSON.stringify(parsed);
		assert.equal(parsed.length, 2);
		for (const series of parsed) {
			keys(series, ['team', 'own']);
			for (const values of [series.team, series.own] as unknown[][]) {
				assert.equal(values.length, 7);
				assert.ok(values.every(v => typeof v === 'number'));
			}
		}
		assert.deepEqual((parsed[0].own as number[]).every(v => v === 0), true, 'peer-only repository has no own values');
		assert.ok(!payload.includes('peer-repo') && !payload.includes('shared-repo'));
		// Repository labels never reach the member table or the daily numbers.
		for (const id of ['team-member-table', 'team-daily-numbers']) {
			const section = html.split(`id="${id}"`)[1]?.split('</table>')[0] ?? '';
			assert.ok(!section.includes('peer-repo'), `${id} carries a repository label`);
		}
		assert.ok(!html.includes(SENTINEL));
	});

	test('no drill-down when no repository has corrections', () => {
		const viewer = user();
		upload(viewer.id, { practice: practice({ corrections: undefined }) });
		const result = getTeamInsights(viewer.id, 7);
		assert.deepEqual(result.practice.corrections.trendsByRepository, []);
		assert.ok(!renderTeamInsights(result, 'nonce').includes('id="team-practice-repo-trend"'));
	});
});

describe('admin named practice view', () => {
	test('computeAdminPracticeInsights rolls practice rows up per login with sibling-row dedup', () => {
		const rows = [
			{ id: 1, user_id: 1, dataset_id: 'default', day: TODAY, workspace_id: 'ws1', workspace_name: 'repo-a', machine_id: 'm', practice_json: JSON.stringify(practice()), github_login: 'alice' },
			// A second model row of the same (user, dataset, day, workspace): deduplicated, not summed.
			{ id: 2, user_id: 1, dataset_id: 'default', day: TODAY, workspace_id: 'ws1', workspace_name: 'repo-a', machine_id: 'm', practice_json: JSON.stringify(practice()), github_login: 'alice' },
			{ id: 3, user_id: 2, dataset_id: 'default', day: TODAY, workspace_id: 'ws2', workspace_name: 'repo-b', machine_id: 'm', practice_json: JSON.stringify(practice({ skillCandidates: [{ id: CANDIDATE_B, sessions: 4 }], corrections: { moments: 7, userCorrections: 3, sessions: 8, sessionsWithCorrections: 5 }, skillsByName: { review: 9, pdf: 1 } })), github_login: 'bob' },
		];
		const users = computeAdminPracticeInsights(rows as never[]);
		assert.equal(users.length, 2);
		const alice = users.find(u => u.login === 'alice')!;
		assert.equal(alice.skillCandidateSessions, 3);
		assert.equal(alice.skillCandidates, 1);
		assert.deepEqual(alice.corrections, { moments: 4, userCorrections: 2, sessions: 9, sessionsWithCorrections: 3 });
		assert.deepEqual(alice.topSkills, [{ name: 'pdf', calls: 2 }]);
		const bob = users.find(u => u.login === 'bob')!;
		assert.equal(bob.skillCandidateSessions, 4);
		assert.equal(bob.skillCandidates, 1);
		assert.deepEqual(bob.corrections, { moments: 7, userCorrections: 3, sessions: 8, sessionsWithCorrections: 5 });
		assert.deepEqual(bob.topSkills, [{ name: 'review', calls: 9 }, { name: 'pdf', calls: 1 }]);
	});

	test('computeAdminPracticeInsights counts a day\'s skill candidates once, however many repositories it spans', () => {
		// Clients attach the same day-level candidate list to every workspace of the day.
		const row = (id: number, workspaceId: string, machineId = 'm', day = TODAY) => ({
			id, user_id: 1, dataset_id: 'default', day, workspace_id: workspaceId, workspace_name: workspaceId,
			machine_id: machineId, practice_json: JSON.stringify(practice()), github_login: 'alice',
		});
		const [oneDay] = computeAdminPracticeInsights([row(1, 'ws1'), row(2, 'ws2')]);
		assert.equal(oneDay.skillCandidateSessions, 3);
		assert.equal(oneDay.corrections.moments, 8, 'corrections are per repository and still add up');
		const [more] = computeAdminPracticeInsights([row(1, 'ws1'), row(2, 'ws2'), row(3, 'ws1', 'other-machine'), row(4, 'ws1', 'm', '2026-02-28')]);
		assert.equal(more.skillCandidateSessions, 9, 'another machine and another day each count');
	});

	test('renderAdminBreakdown renders the named practice table; empty state without rows', () => {
		const rows = [
			{ id: 1, user_id: 1, dataset_id: 'default', day: TODAY, workspace_id: 'ws1', workspace_name: 'repo-a', machine_id: 'm', practice_json: JSON.stringify(practice()), github_login: `${SENTINEL}-alice` },
		];
		const withRows = renderAdminBreakdown([], 30, [TODAY], 'nonce', rows as never[]);
		assert.ok(withRows.html.includes('id="admin-practice-table"'));
		assert.ok(withRows.html.includes(`${SENTINEL}-alice</a>`));
		assert.ok(withRows.html.includes('Practice insights — named'));
		const empty = renderAdminBreakdown([], 30, [TODAY], 'nonce', []);
		assert.ok(empty.html.includes('No practice insights uploaded yet'));
		assert.ok(!empty.html.includes('id="admin-practice-table"'));
	});
});
