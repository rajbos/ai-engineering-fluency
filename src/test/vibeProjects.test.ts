import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MistralVibeDataAccess } from '../mistralvibe';
import { MistralVibeAdapter } from '../adapters/mistralVibeAdapter';
import { latestProjectChild } from '../copilotProjectInsights';
import { sliceSessionToWindow } from '../sessionWindowSlice';
import { toLocalDayKey } from '../utils/dayKeys';
import { buildVibeProjectSources, extractVibeUnifiedSessionId, isVibeProjectSession, projectSessionIdFromFile, UNTITLED_VIBE_PROJECT_NAME, vibeStartLinks } from '../vibeProjects';

// Synthetic ids and titles only: no real Vibe session data.
const COORD = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHILD_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const CHILD_B = 'aaaaaaaa-0000-4000-8000-00000000000b';
const LONE = 'aaaaaaaa-0000-4000-8000-0000000000ff';
const GONE = 'aaaaaaaa-0000-4000-8000-0000000000dd';

const unifiedFile = (root: string, id: string) => path.join(root, '.vibe', 'logs', 'session', 'unified', id, 'meta.json');

test('extractVibeUnifiedSessionId / projectSessionIdFromFile: unified-store meta.json only', () => {
	assert.equal(extractVibeUnifiedSessionId(unifiedFile('/h', COORD)), COORD);
	assert.equal(extractVibeUnifiedSessionId(`C:\\Users\\u\\.vibe\\logs\\session\\unified\\${COORD}\\meta.json`), COORD);
	assert.equal(extractVibeUnifiedSessionId('/h/.vibe/logs/session/session_20260101_120000_aaaaaaaa/meta.json'), null);
	assert.equal(extractVibeUnifiedSessionId('/h/.vibe/logs/session/unified/not-a-uuid/meta.json'), null);
	assert.equal(projectSessionIdFromFile(unifiedFile('/h', COORD)), COORD);
	assert.equal(projectSessionIdFromFile(path.join('/h/.copilot/session-state', COORD, 'events.jsonl')), COORD);
	assert.equal(projectSessionIdFromFile('/h/.claude/projects/p/x.jsonl'), null);
});

test('vibeStartLinks: started_by wins over spawned_by; self links, duplicates and unsafe keys are dropped', () => {
	assert.deepEqual(vibeStartLinks({ session_id: CHILD_A, spawned_by_session_id: COORD }), { sessionId: CHILD_A, startedBy: COORD, started: [] });
	assert.deepEqual(vibeStartLinks({ session_id: CHILD_A, started_by_session_id: COORD, spawned_by_session_id: LONE }), { sessionId: CHILD_A, startedBy: COORD, started: [] });
	assert.deepEqual(vibeStartLinks({ session_id: COORD, started_session_ids: [CHILD_A, CHILD_A, COORD, '__proto__', 7] }), { sessionId: COORD, started: [CHILD_A] });
	assert.deepEqual(vibeStartLinks({}, unifiedFile('/h', LONE)), { sessionId: LONE, started: [] });
	assert.equal(vibeStartLinks({}), null);
	assert.equal(isVibeProjectSession({ session_id: LONE, parent_session_id: COORD }), false, 'a sub-session link is not a project link');
	assert.equal(isVibeProjectSession({ session_id: CHILD_A, started_by_session_id: COORD }), true);
	assert.equal(isVibeProjectSession({ session_id: COORD, started_session_ids: [CHILD_A] }), true);
});

test('buildVibeProjectSources: coordinator, listed and back-linked children newest first; other sessions untouched', () => {
	const metas = [
		{ file: unifiedFile('/h', COORD), meta: { session_id: COORD, title: ' Repo ideas ', start_time: '2026-11-01T10:00:00+00:00', end_time: '2026-11-20T10:00:00+00:00', started_session_ids: [CHILD_A, GONE], context_tokens: 1234 } },
		// Listed by the coordinator.
		{ file: unifiedFile('/h', CHILD_A), meta: { session_id: CHILD_A, title: 'Child A', started_by_session_id: COORD, end_time: '2026-11-05T10:00:00+00:00' } },
		// Not listed, only names its starter.
		{ file: unifiedFile('/h', CHILD_B), meta: { session_id: CHILD_B, title: 'Child B', spawned_by_session_id: COORD, end_time: '2026-11-19T10:00:00+00:00', archived_at: '2026-11-19T11:00:00+00:00' } },
		{ file: unifiedFile('/h', LONE), meta: { session_id: LONE, title: 'Ordinary' } },
	];
	const { memberships, records } = buildVibeProjectSources(metas);
	assert.deepEqual(memberships.get(COORD), { role: 'coordinator', projectSessionId: COORD, projectName: 'Repo ideas', source: 'mistralvibe' });
	assert.deepEqual(memberships.get(CHILD_A), { role: 'child', projectSessionId: COORD, projectName: 'Repo ideas', source: 'mistralvibe' });
	assert.equal(memberships.get(CHILD_B)?.role, 'child');
	assert.equal(memberships.has(LONE), false);
	assert.equal(records.length, 1);
	const [record] = records;
	assert.equal(record.source, 'mistralvibe');
	assert.equal(record.contextCurrentTokens, 1234);
	assert.deepEqual(record.children.map(c => c.sessionId), [CHILD_B, CHILD_A, GONE], 'newest first; a deleted child sorts last');
	assert.equal(record.children[0].archived, true);
	assert.equal(record.children[0].sessionFile, unifiedFile('/h', CHILD_B));
	assert.equal(record.children[2].sessionFile, undefined);
});

test('buildVibeProjectSources: no coordinator meta means no project; untitled coordinators get a fallback name', () => {
	const orphan = buildVibeProjectSources([{ file: unifiedFile('/h', CHILD_A), meta: { session_id: CHILD_A, started_by_session_id: COORD } }]);
	assert.equal(orphan.records.length, 0);
	assert.equal(orphan.memberships.size, 0);
	const untitled = buildVibeProjectSources([{ file: unifiedFile('/h', COORD), meta: { session_id: COORD, started_session_ids: [CHILD_A] } }]);
	assert.equal(untitled.records[0].name, UNTITLED_VIBE_PROJECT_NAME);
});

test('buildVibeProjectSources: a coordinator started by another coordinator stays a coordinator', () => {
	const { memberships, records } = buildVibeProjectSources([
		{ file: unifiedFile('/h', COORD), meta: { session_id: COORD, title: 'Top', started_session_ids: [CHILD_A] } },
		{ file: unifiedFile('/h', CHILD_A), meta: { session_id: CHILD_A, title: 'Middle', started_by_session_id: COORD, started_session_ids: [CHILD_B] } },
		{ file: unifiedFile('/h', CHILD_B), meta: { session_id: CHILD_B, started_by_session_id: CHILD_A } },
	]);
	assert.equal(records.length, 2);
	assert.equal(memberships.get(CHILD_A)?.role, 'coordinator');
	assert.equal(memberships.get(CHILD_B)?.projectSessionId, CHILD_A);
});

test('latestProjectChild: links a Vibe child through the file its record names', () => {
	const { records } = buildVibeProjectSources([
		{ file: unifiedFile('/h', COORD), meta: { session_id: COORD, title: 'P', started_session_ids: [CHILD_A] } },
		{ file: unifiedFile('/h', CHILD_A), meta: { session_id: CHILD_A, title: 'Child A', end_time: '2026-11-05T10:00:00+00:00' } },
	]);
	assert.deepEqual(latestProjectChild(records[0], { sessionsById: new Map() }), {
		uuid: CHILD_A, name: 'Child A', sessionFile: unifiedFile('/h', CHILD_A), lastActivity: '2026-11-05T10:00:00+00:00',
	});
});

// ── On-disk unified store ────────────────────────────────────────────────────

/** Noon UTC on a day, so the local day is the same day in every time zone between UTC-11 and UTC+11. */
const noon = (day: string) => Date.parse(`${day}T12:00:00Z`);

interface FixtureSession { id: string; meta: Record<string, unknown>; entries?: unknown[] }

/** A synthetic Vibe home with unified-store sessions (meta.json, chunks, an empty journal). */
function withVibeHome(sessions: FixtureSession[], run: (home: string) => Promise<void>): Promise<void> {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-projects-'));
	for (const s of sessions) {
		const dir = path.join(home, 'logs', 'session', 'unified', s.id);
		fs.mkdirSync(path.join(dir, 'journal'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'chunks'));
		fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ session_id: s.id, ...s.meta }));
		fs.writeFileSync(path.join(dir, 'journal', '0000000000000001.jsonl'), '');
		fs.writeFileSync(path.join(dir, 'chunks', 'c1.json'), JSON.stringify(s.entries ?? []));
	}
	const previous = process.env.VIBE_HOME;
	process.env.VIBE_HOME = home;
	return run(home).finally(() => {
		if (previous === undefined) { delete process.env.VIBE_HOME; } else { process.env.VIBE_HOME = previous; }
		fs.rmSync(home, { recursive: true, force: true });
	});
}

let seq = 0;
const entry = (type: string, day: string, extra: Record<string, unknown> = {}) => ({ id: `e${++seq}`, type, createdAt: noon(day), ...extra });

const coordinatorEntries = [
	entry('message', '2026-11-01', { role: 'user', source: 'turn_start', content: [{ type: 'text', text: 'plan' }] }),
	entry('reasoning', '2026-11-01'),
	entry('effect', '2026-11-01'),
	entry('message', '2026-11-01', { role: 'assistant', source: 'harness' }),
	// A later day with model work but no user turn (woken by a child's result).
	entry('effect', '2026-11-09'),
	entry('checkpoint', '2026-11-09', { kind: 'compaction', message: 'Context compacted' }),
	entry('checkpoint', '2026-11-09', { kind: 'resumed' }),
];

test('MistralVibeDataAccess: project sources, per-day shares and compactions from a unified store', async () => {
	await withVibeHome([
		{ id: COORD, meta: { title: 'P', started_session_ids: [CHILD_A] }, entries: coordinatorEntries },
		{ id: CHILD_A, meta: { title: 'A', started_by_session_id: COORD }, entries: [entry('message', '2026-11-09', { role: 'user', source: 'turn_start' })] },
		{ id: LONE, meta: { title: 'Ordinary' }, entries: [entry('effect', '2026-11-01'), entry('effect', '2026-11-09')] },
	], async home => {
		const da = new MistralVibeDataAccess();
		const file = (id: string) => path.join(home, 'logs', 'session', 'unified', id, 'meta.json');
		const { memberships, records } = await da.getProjectSources();
		assert.equal(records.length, 1);
		assert.equal(memberships.get(CHILD_A)?.projectSessionId, COORD);

		// Model work: 3 entries on the first day, 1 on the later day.
		assert.deepEqual(await da.getProjectDailyFractions(file(COORD)), {
			[toLocalDayKey(new Date(noon('2026-11-01')))]: 0.75,
			[toLocalDayKey(new Date(noon('2026-11-09')))]: 0.25,
		});
		// A child with only a user turn falls back to user turns.
		assert.deepEqual(await da.getProjectDailyFractions(file(CHILD_A)), { [toLocalDayKey(new Date(noon('2026-11-09')))]: 1 });
		// An ordinary session keeps the host's single-day attribution.
		assert.deepEqual(await da.getProjectDailyFractions(file(LONE)), {});

		assert.equal(await da.countCompactions(file(COORD)), 1);
		assert.equal(await da.countCompactions(file(LONE)), 0);

		const identity = await da.getSessionIdentity(file(CHILD_A));
		assert.equal(identity.startedBySessionId, COORD);
		assert.equal(identity.parentSessionId, undefined, 'the start link is not reported as a sub-session parent');
		assert.deepEqual((await da.getSessionIdentity(file(COORD))).startedSessionIds, [CHILD_A]);

		const adapter = new MistralVibeAdapter(da);
		assert.equal((await adapter.getTokens(file(COORD))).compactionCount, 1);
		assert.equal((await adapter.getTokens(file(LONE))).compactionCount, undefined);
		assert.deepEqual(await adapter.getDailyFractions(file(LONE)), {});
	});
});

test('a sliced Vibe coordinator counts only the days inside a period', async () => {
	await withVibeHome([
		{ id: COORD, meta: { title: 'P', started_session_ids: [CHILD_A] }, entries: coordinatorEntries },
	], async home => {
		const fractions = await new MistralVibeDataAccess().getProjectDailyFractions(path.join(home, 'logs', 'session', 'unified', COORD, 'meta.json'));
		// Rollups as the hosts build them from adapter fractions: 1000 tokens, 4 turns.
		const dailyRollups = Object.fromEntries(Object.entries(fractions).map(([day, f]) => [day, {
			tokens: 1000 * f, actualTokens: 1000 * f, thinkingTokens: 0, cachedReadTokens: 0, interactions: Math.max(1, Math.round(4 * f)), modelUsage: {},
		}]));
		const lateDay = toLocalDayKey(new Date(noon('2026-11-09')));
		const slice = sliceSessionToWindow({ dailyRollups }, { startKey: lateDay, endKey: lateDay });
		assert.ok(slice);
		assert.equal(slice.actualTokens, 250);
		assert.equal(slice.activeDays, 1);
		assert.equal(slice.lifetimeActiveDays, 2);
	});
});
