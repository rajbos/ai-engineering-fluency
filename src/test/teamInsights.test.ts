import test from 'node:test';
import * as assert from 'node:assert/strict';
import {
	buildCorrectionsAggregate,
	buildPracticeInsightsLookup,
	buildSkillCandidateAggregates,
	buildSkillsByName,
	buildTeamPracticeInsights,
	hashSkillCandidateId,
	mergeSkillCandidateAggregates,
	PRACTICE_MAX_SKILL_CANDIDATES,
	practiceLookupKey,
	SKILL_CANDIDATE_ID_LENGTH,
	type PracticeInsightSessionSource,
} from '../teamInsights';
import type { CorrectionCounts } from '../types';

function session(overrides: Partial<PracticeInsightSessionSource> & { file: string }): PracticeInsightSessionSource {
	return { lastInteraction: '2026-03-01T10:00:00.000Z', ...overrides };
}

function corrections(partial: Partial<CorrectionCounts>): CorrectionCounts {
	return {
		userCorrections: 0, editRetries: 0, editSelfCorrections: 0,
		toolErrors: 0, toolErrorsRetried: 0, agentSelfCorrections: 0,
		escalatedUserCorrections: 0, ...partial,
	};
}

const TASK_A = 'run the full test suite and fix all failures in the auth module';
const TASK_A_VARIANT = 'please run the test suite and fix the failures in auth module';
const TASK_B = 'write a migration script that renames the user table columns';

// ---------------------------------------------------------------------------
// hashSkillCandidateId
// ---------------------------------------------------------------------------

test('hashSkillCandidateId: deterministic, order-insensitive, 16 lowercase hex chars', () => {
	const a = hashSkillCandidateId(['tests', 'fix', 'run', 'failures']);
	const b = hashSkillCandidateId(['failures', 'run', 'Tests', 'FIX']);
	assert.equal(a, b);
	assert.match(a, new RegExp(`^[0-9a-f]{${SKILL_CANDIDATE_ID_LENGTH}}$`));
	assert.notEqual(a, hashSkillCandidateId(['migration', 'rename']));
	assert.notEqual(a, hashSkillCandidateId([]));
});

// ---------------------------------------------------------------------------
// buildSkillCandidateAggregates
// ---------------------------------------------------------------------------

test('buildSkillCandidateAggregates: clusters similar prompts into one count-only candidate', () => {
	const candidates = buildSkillCandidateAggregates([
		session({ file: '/s/1.jsonl', firstUserPrompt: TASK_A }),
		session({ file: '/s/2.jsonl', firstUserPrompt: TASK_A_VARIANT }),
		session({ file: '/s/3.jsonl', firstUserPrompt: TASK_B }),
	]);
	// TASK_B appears once, below MIN_CLUSTER_SIZE, so only the task-A cluster is reported.
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].sessions, 2);
	assert.match(candidates[0].id, /^[0-9a-f]{16}$/);
});

test('buildSkillCandidateAggregates: the id is stable across input order and across uploaders', () => {
	const first = buildSkillCandidateAggregates([
		session({ file: '/a/1.jsonl', firstUserPrompt: TASK_A }),
		session({ file: '/a/2.jsonl', firstUserPrompt: TASK_A_VARIANT }),
	]);
	const second = buildSkillCandidateAggregates([
		session({ file: '/b/9.jsonl', firstUserPrompt: TASK_A_VARIANT }),
		session({ file: '/b/4.jsonl', firstUserPrompt: TASK_A }),
	]);
	assert.deepEqual(first, second);
});

test('buildSkillCandidateAggregates: never emits prompt text or keywords, only hash + count', () => {
	const candidates = buildSkillCandidateAggregates([
		session({ file: '/s/1.jsonl', firstUserPrompt: TASK_A }),
		session({ file: '/s/2.jsonl', firstUserPrompt: TASK_A_VARIANT }),
	]);
	const serialized = JSON.stringify(candidates);
	assert.ok(!serialized.includes('test'));
	assert.ok(!serialized.includes('auth'));
	assert.ok(!serialized.includes('suite'));
	for (const candidate of candidates) {
		assert.deepEqual(Object.keys(candidate).sort(), ['id', 'sessions']);
	}
});

test('buildSkillCandidateAggregates: skips sessions without a usable prompt and caps at the top N', () => {
	const sources: PracticeInsightSessionSource[] = [
		session({ file: '/s/short.jsonl', firstUserPrompt: 'ok' }),
		session({ file: '/s/slash.jsonl', firstUserPrompt: '/fix the tests please now' }),
		session({ file: '/s/none.jsonl' }),
	];
	for (let i = 0; i < PRACTICE_MAX_SKILL_CANDIDATES + 3; i++) {
		// Tokens unique to this task, so different tasks never reach the similarity threshold.
		const prompt = `zeta${i} omega${i} kappa${i} sigma${i} theta${i}`;
		sources.push(session({ file: `/s/t${i}a.jsonl`, firstUserPrompt: prompt }));
		sources.push(session({ file: `/s/t${i}b.jsonl`, firstUserPrompt: prompt }));
	}
	const candidates = buildSkillCandidateAggregates(sources);
	assert.equal(candidates.length, PRACTICE_MAX_SKILL_CANDIDATES);
	assert.ok(candidates.every(c => c.sessions === 2));
	assert.deepEqual(candidates.map(c => c.sessions), new Array(PRACTICE_MAX_SKILL_CANDIDATES).fill(2));
});

test('mergeSkillCandidateAggregates: sums sessions per id across slices of a day and re-caps', () => {
	const merged = mergeSkillCandidateAggregates([
		[{ id: 'aaaa000000000000', sessions: 2 }, { id: 'bbbb000000000000', sessions: 1 }],
		[{ id: 'aaaa000000000000', sessions: 3 }],
		[],
	]);
	assert.deepEqual(merged, [{ id: 'aaaa000000000000', sessions: 5 }, { id: 'bbbb000000000000', sessions: 1 }]);
});

// ---------------------------------------------------------------------------
// buildCorrectionsAggregate
// ---------------------------------------------------------------------------

test('buildCorrectionsAggregate: sums moments without double counting retried/escalated subsets', () => {
	const aggregate = buildCorrectionsAggregate([
		session({ file: '/s/1.jsonl', correctionCounts: corrections({ userCorrections: 2, escalatedUserCorrections: 1, toolErrors: 1, toolErrorsRetried: 1 }) }),
		session({ file: '/s/2.jsonl', correctionCounts: corrections({ editRetries: 1, editSelfCorrections: 1, agentSelfCorrections: 1 }) }),
		session({ file: '/s/3.jsonl' }),
	]);
	assert.deepEqual(aggregate, { moments: 6, userCorrections: 2, sessions: 3, sessionsWithCorrections: 2 });
});

test('buildCorrectionsAggregate: counts every source as a session and returns undefined when empty', () => {
	assert.equal(buildCorrectionsAggregate([]), undefined);
	assert.deepEqual(buildCorrectionsAggregate([session({ file: '/s/1.jsonl' })]),
		{ moments: 0, userCorrections: 0, sessions: 1, sessionsWithCorrections: 0 });
});

// ---------------------------------------------------------------------------
// buildSkillsByName
// ---------------------------------------------------------------------------

test('buildSkillsByName: merges per-session counts and caps like activity.toolsByName', () => {
	const skills = buildSkillsByName([
		session({ file: '/s/1.jsonl', skillCalls: { total: 3, byName: { pdf: 2, review: 1 } } }),
		session({ file: '/s/2.jsonl', skillCalls: { total: 2, byName: { pdf: 1 } } }),
		session({ file: '/s/3.jsonl', skillCalls: { total: 0, byName: { ghost: 0 } } }),
		session({ file: '/s/4.jsonl' }),
	]);
	assert.deepEqual(skills, { pdf: 3, review: 1 });
});

test('buildSkillsByName: drops empty and over-long names and keeps at most 50 names', () => {
	const byName: Record<string, number> = { '': 5, ['x'.repeat(200)]: 1 };
	for (let i = 0; i < 60; i++) { byName[`skill-${i}`] = i + 1; }
	const skills = buildSkillsByName([session({ file: '/s/1.jsonl', skillCalls: { total: 66, byName } })]);
	assert.ok(skills);
	const keys = Object.keys(skills);
	assert.equal(keys.length, 50);
	assert.ok(!keys.includes(''));
	assert.ok(keys.every(k => k.length <= 128));
	// Highest counts win: skill-59 … skill-10.
	assert.equal(skills['skill-59'], 60);
	assert.equal(skills['skill-10'], 11);
	assert.equal(skills['skill-9'], undefined);
	assert.equal(buildSkillsByName([session({ file: '/s/1.jsonl' })]), undefined);
});

// ---------------------------------------------------------------------------
// buildTeamPracticeInsights
// ---------------------------------------------------------------------------

test('buildTeamPracticeInsights: combines the parts and omits empty ones', () => {
	const dayCandidates = buildSkillCandidateAggregates([
		session({ file: '/s/1.jsonl', firstUserPrompt: TASK_A }),
		session({ file: '/s/2.jsonl', firstUserPrompt: TASK_A_VARIANT }),
	]);
	const payload = buildTeamPracticeInsights(
		[
			session({ file: '/s/1.jsonl', firstUserPrompt: TASK_A, correctionCounts: corrections({ userCorrections: 1 }), skillCalls: { total: 1, byName: { pdf: 1 } } }),
			session({ file: '/s/2.jsonl', firstUserPrompt: TASK_A_VARIANT }),
		],
		{ skillCandidates: dayCandidates },
	);
	assert.ok(payload);
	assert.deepEqual(Object.keys(payload).sort(), ['corrections', 'skillCandidates', 'skillsByName']);
	assert.deepEqual(payload.skillCandidates, dayCandidates);
	assert.deepEqual(payload.corrections, { moments: 1, userCorrections: 1, sessions: 2, sessionsWithCorrections: 1 });
	assert.deepEqual(payload.skillsByName, { pdf: 1 });
});

test('buildTeamPracticeInsights: returns undefined for no sessions and caps passed candidates', () => {
	assert.equal(buildTeamPracticeInsights([]), undefined);
	// One session without any signal still reports the corrections denominator.
	assert.deepEqual(buildTeamPracticeInsights([session({ file: '/s/1.jsonl' })]),
		{ corrections: { moments: 0, userCorrections: 0, sessions: 1, sessionsWithCorrections: 0 } });
	const many = Array.from({ length: 30 }, (_, i) => ({ id: `${i}`.padStart(16, '0'), sessions: 30 - i }));
	const payload = buildTeamPracticeInsights(
		[session({ file: '/s/1.jsonl', correctionCounts: corrections({ toolErrors: 1 }) })],
		{ skillCandidates: many },
	);
	assert.ok(payload);
	assert.equal(payload.skillCandidates!.length, PRACTICE_MAX_SKILL_CANDIDATES);
	assert.equal(payload.skillCandidates![0].sessions, 30);
});

// ---------------------------------------------------------------------------
// buildPracticeInsightsLookup
// ---------------------------------------------------------------------------

test('buildPracticeInsightsLookup: groups sources into per-(day, workspace) payloads with day-level candidates', () => {
	const sources: PracticeInsightSessionSource[] = [
		session({ file: '/s/1.jsonl', day: '2026-03-01', workspaceId: 'ws-a', firstUserPrompt: TASK_A, correctionCounts: corrections({ userCorrections: 1 }), skillCalls: { total: 1, byName: { pdf: 1 } } }),
		session({ file: '/s/2.jsonl', day: '2026-03-01', workspaceId: 'ws-a', firstUserPrompt: TASK_A_VARIANT }),
		session({ file: '/s/3.jsonl', day: '2026-03-01', workspaceId: 'ws-b', firstUserPrompt: TASK_A }),
		session({ file: '/s/4.jsonl', day: '2026-03-02', workspaceId: 'ws-a', firstUserPrompt: TASK_B, correctionCounts: corrections({ toolErrors: 2 }) }),
	];
	const lookup = buildPracticeInsightsLookup(sources);
	assert.deepEqual([...lookup.keys()].sort(), [
		practiceLookupKey('2026-03-01', 'ws-a'),
		practiceLookupKey('2026-03-01', 'ws-b'),
		practiceLookupKey('2026-03-02', 'ws-a'),
	]);
	const dayOne = lookup.get(practiceLookupKey('2026-03-01', 'ws-a'))!;
	// The day-level candidate list clusters across workspaces, so ws-a and ws-b share it.
	assert.equal(dayOne.skillCandidates!.length, 1);
	assert.equal(dayOne.skillCandidates![0].sessions, 3);
	assert.deepEqual(lookup.get(practiceLookupKey('2026-03-01', 'ws-b'))!.skillCandidates, dayOne.skillCandidates);
	assert.deepEqual(dayOne.corrections, { moments: 1, userCorrections: 1, sessions: 2, sessionsWithCorrections: 1 });
	assert.deepEqual(dayOne.skillsByName, { pdf: 1 });
	assert.deepEqual(lookup.get(practiceLookupKey('2026-03-02', 'ws-a'))!.corrections,
		{ moments: 2, userCorrections: 0, sessions: 1, sessionsWithCorrections: 1 });
	// No prompt text or workspace id leaks into any payload.
	const serialized = JSON.stringify([...lookup.values()]);
	assert.ok(!serialized.includes('test') && !serialized.includes('ws-a') && !serialized.includes('auth'));
});

test('practiceLookupKey: stable day+workspace key', () => {
	assert.equal(practiceLookupKey('2026-03-01', 'ws-a'), '2026-03-01\u0000ws-a');
});
