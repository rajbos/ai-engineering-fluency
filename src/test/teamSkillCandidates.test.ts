import test from 'node:test';
import * as assert from 'node:assert/strict';
import { buildSkillCandidateAggregates, type PracticeInsightSessionSource } from '../teamInsights';
import {
	matchTeamSkillCandidates,
	MIN_TEAMMATES_FOR_SKILL_PROMPT,
	parseTeamSkillCandidates,
	pickTeamSkillCandidateToPrompt,
	type TeamSkillCandidate,
} from '../teamSkillCandidates';

const TASK_A = 'run the full test suite and fix all failures in the auth module';
const TASK_A_VARIANT = 'please run the test suite and fix the failures in auth module';
const TASK_B = 'write a migration script that renames the user table columns';
const TASK_B_VARIANT = 'write a migration script to rename the user table columns';

function session(file: string, day: string, prompt: string): PracticeInsightSessionSource {
	return { file, day, lastInteraction: `${day}T10:00:00.000Z`, firstUserPrompt: prompt };
}

/** The id the upload would send for a day of these prompts. */
function uploadedId(...prompts: string[]): string {
	const [candidate] = buildSkillCandidateAggregates(prompts.map((p, i) => session(`/x/${i}.jsonl`, '2026-03-01', p)));
	return candidate.id;
}

function team(id: string, uploaders: number, ownSessions = 2, sessions = 12): TeamSkillCandidate {
	return { id, sessions, uploaders, ownSessions };
}

const LOCAL = [
	session('/s/1.jsonl', '2026-03-01', TASK_A),
	session('/s/2.jsonl', '2026-03-01', TASK_A_VARIANT),
	session('/s/3.jsonl', '2026-03-02', TASK_A),
	session('/s/4.jsonl', '2026-03-02', TASK_A_VARIANT),
	session('/s/5.jsonl', '2026-03-02', TASK_B),
	session('/s/6.jsonl', '2026-03-02', TASK_B_VARIANT),
];

test('matchTeamSkillCandidates: matches local repeated tasks by the id the upload sends, merged across days', () => {
	const idA = uploadedId(TASK_A, TASK_A_VARIANT);
	const matches = matchTeamSkillCandidates(LOCAL, [team(idA, 4)]);
	assert.equal(matches.length, 1);
	assert.equal(matches[0].id, idA);
	assert.equal(matches[0].teammates, 3, 'the viewer is not counted as a teammate');
	assert.equal(matches[0].teamSessions, 12);
	assert.equal(matches[0].cluster.sessionCount, 4, 'both days of the task are merged');
	assert.equal(matches[0].cluster.sessions.length, 4);
	assert.ok([TASK_A, TASK_A_VARIANT].includes(matches[0].cluster.representativePrompt));
	assert.ok((matches[0].cluster.examplePrompts ?? []).every(p => p !== matches[0].cluster.representativePrompt));
});

test('matchTeamSkillCandidates: skips candidates too few teammates hit, and unknown ids', () => {
	const idA = uploadedId(TASK_A, TASK_A_VARIANT);
	assert.equal(MIN_TEAMMATES_FOR_SKILL_PROMPT, 2);
	assert.deepEqual(matchTeamSkillCandidates(LOCAL, [team(idA, 2)]), [], 'viewer plus one teammate is not several');
	assert.equal(matchTeamSkillCandidates(LOCAL, [team(idA, 2, 0)]).length, 1, 'two uploaders who are both not the viewer');
	assert.deepEqual(matchTeamSkillCandidates(LOCAL, [team('0123456789abcdef', 9)]), []);
	assert.deepEqual(matchTeamSkillCandidates([], [team(idA, 9)]), []);
	assert.deepEqual(matchTeamSkillCandidates(LOCAL, []), []);
});

test('matchTeamSkillCandidates: orders by teammates, then local sessions', () => {
	const idA = uploadedId(TASK_A, TASK_A_VARIANT);
	const idB = uploadedId(TASK_B, TASK_B_VARIANT);
	assert.deepEqual(matchTeamSkillCandidates(LOCAL, [team(idA, 3), team(idB, 5)]).map(m => m.id), [idB, idA]);
	assert.deepEqual(matchTeamSkillCandidates(LOCAL, [team(idA, 4), team(idB, 4)]).map(m => m.id), [idA, idB]);
});

test('parseTeamSkillCandidates: reads practice.skillCandidates and drops malformed rows', () => {
	const good = { id: '0123456789abcdef', sessions: 5, uploaders: 3, ownSessions: 1 };
	assert.deepEqual(parseTeamSkillCandidates({ practice: { skillCandidates: [
		good,
		{ ...good, id: 'NOT-HEX-0123456' },
		{ ...good, id: '0123' },
		{ ...good, sessions: -1 },
		{ ...good, uploaders: 1.5 },
		{ id: 'fedcba9876543210', sessions: 2, uploaders: 2 },
		null,
	] } }), [good, { id: 'fedcba9876543210', sessions: 2, uploaders: 2, ownSessions: 0 }]);
	for (const body of [null, 'x', {}, { practice: null }, { practice: {} }, { practice: { skillCandidates: 'x' } }]) {
		assert.deepEqual(parseTeamSkillCandidates(body), []);
	}
});

test('pickTeamSkillCandidateToPrompt: the best match the user has not dismissed', () => {
	const idA = uploadedId(TASK_A, TASK_A_VARIANT);
	const idB = uploadedId(TASK_B, TASK_B_VARIANT);
	const matches = matchTeamSkillCandidates(LOCAL, [team(idA, 3), team(idB, 5)]);
	assert.equal(pickTeamSkillCandidateToPrompt(matches, [])?.id, idB);
	assert.equal(pickTeamSkillCandidateToPrompt(matches, [idB])?.id, idA);
	assert.equal(pickTeamSkillCandidateToPrompt(matches, new Set([idA, idB])), undefined);
});
