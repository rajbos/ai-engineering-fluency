import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MistralVibeDataAccess } from '../mistralvibe';
import { MistralVibeAdapter } from '../adapters/mistralVibeAdapter';
import { buildCopilotProjectInsights, latestProjectChild } from '../copilotProjectInsights';
import { sessionDataForSlice, sliceSessionToWindow } from '../sessionWindowSlice';
import type { SessionFileCache } from '../types';
import { toLocalDayKey } from '../utils/dayKeys';
import { buildVibeProjectSources, compareTimestampsNewestFirst, extractVibeUnifiedSessionId, isVibeProjectSession, projectSessionIdFromFile, UNTITLED_VIBE_PROJECT_NAME, vibeStartLinks } from '../vibeProjects';

// Synthetic ids and titles only: no real Vibe session data.
const COORD = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHILD_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const CHILD_B = 'aaaaaaaa-0000-4000-8000-00000000000b';
const LONE = 'aaaaaaaa-0000-4000-8000-0000000000ff';
const GONE = 'aaaaaaaa-0000-4000-8000-0000000000dd';
const ORPHAN = 'aaaaaaaa-0000-4000-8000-0000000000ee';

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

test('compareTimestampsNewestFirst: compares parsed times across UTC offsets; missing or invalid dates last', () => {
	const sorted = ['2026-11-01T01:30:00+02:00', undefined, '2026-11-01T01:15:00+01:00', 'not a date', '2026-10-31T23:00:00Z']
		.sort(compareTimestampsNewestFirst);
	assert.deepEqual(sorted.slice(0, 3), ['2026-11-01T01:15:00+01:00', '2026-11-01T01:30:00+02:00', '2026-10-31T23:00:00Z']);
	assert.deepEqual(new Set(sorted.slice(3)), new Set([undefined, 'not a date']));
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

test('buildVibeProjectSources: a session that is explicitly another session\'s sub-session is not the coordinator\'s child', () => {
	const SUB_PARENT = 'aaaaaaaa-0000-4000-8000-0000000000c0';
	const metas = [
		{ file: unifiedFile('/h', COORD), meta: { session_id: COORD, title: 'Plan', started_session_ids: [CHILD_A, CHILD_B] } },
		{ file: unifiedFile('/h', SUB_PARENT), meta: { session_id: SUB_PARENT, title: 'Sub-session parent' } },
		// Listed by the coordinator, but its own parent_session_id names another session.
		{ file: unifiedFile('/h', CHILD_A), meta: { session_id: CHILD_A, parent_session_id: SUB_PARENT } },
		// A sub-session of the coordinator itself stays its child.
		{ file: unifiedFile('/h', CHILD_B), meta: { session_id: CHILD_B, parent_session_id: COORD } },
		// Back-linked to the coordinator, but explicitly a sub-session of another session.
		{ file: unifiedFile('/h', LONE), meta: { session_id: LONE, started_by_session_id: COORD, parent_session_id: SUB_PARENT } },
	];
	const { memberships, records } = buildVibeProjectSources(metas);
	assert.equal(memberships.has(CHILD_A), false, 'the explicit parent wins over the start list');
	assert.equal(memberships.has(LONE), false, 'and over its own start back-link');
	assert.equal(memberships.get(CHILD_B)?.role, 'child');
	assert.deepEqual(records.map(r => r.children.map(c => c.sessionId)), [[CHILD_B]]);
	assert.equal(isVibeProjectSession({ session_id: LONE, started_by_session_id: COORD, parent_session_id: SUB_PARENT }), false);
	assert.equal(isVibeProjectSession({ session_id: CHILD_B, started_by_session_id: COORD, parent_session_id: COORD }), true);
	// A coordinator whose only listed session belongs to another parent is no project.
	const alone = buildVibeProjectSources([metas[0], metas[1], metas[2]].map(m => m.meta.session_id === COORD ? { ...m, meta: { ...m.meta, started_session_ids: [CHILD_A] } } : m));
	assert.equal(alone.memberships.size, 0);
	assert.deepEqual(alone.records, []);
});

test('getProjectDaySplit: a session that starts its first child after a scan becomes a project within the snapshot\'s lifetime', async () => {
	await withVibeHome([
		{ id: COORD, meta: { title: 'Soon a coordinator' }, entries: [entry('message', '2026-11-01', { role: 'user', source: 'turn_start' })] },
	], async home => {
		const file = (id: string) => path.join(home, 'logs', 'session', 'unified', id, 'meta.json');
		const da = new MistralVibeDataAccess();
		assert.deepEqual((await da.getProjectDaySplit(file(COORD))).fractions, {}, 'an ordinary session at first');
		// The session starts its first child: both metas are written after the snapshot.
		await new Promise(resolve => setTimeout(resolve, 20));
		fs.writeFileSync(file(COORD), JSON.stringify({ session_id: COORD, title: 'Soon a coordinator', started_session_ids: [CHILD_A] }));
		const childDir = path.dirname(file(CHILD_A));
		fs.mkdirSync(path.join(childDir, 'chunks'), { recursive: true });
		fs.writeFileSync(file(CHILD_A), JSON.stringify({ session_id: CHILD_A, started_by_session_id: COORD }));
		fs.writeFileSync(path.join(childDir, 'chunks', 'c1.json'), JSON.stringify([entry('message', '2026-11-02', { role: 'user', source: 'turn_start' })]));
		const day = (d: string) => toLocalDayKey(new Date(noon(d)));
		assert.deepEqual((await da.getProjectDaySplit(file(CHILD_A))).interactions, { [day('2026-11-02')]: 1 }, 'the new child is a member');
		assert.deepEqual((await da.getProjectDaySplit(file(COORD))).interactions, { [day('2026-11-01')]: 1 }, 'and so is the coordinator');
	});
});

test('getProjectDaySplit: a session another sub-session parent owns gets no project split', async () => {
	const SUB_PARENT = 'aaaaaaaa-0000-4000-8000-0000000000c0';
	await withVibeHome([
		{ id: COORD, meta: { title: 'P', started_session_ids: [CHILD_A] }, entries: [entry('message', '2026-11-01', { role: 'user', source: 'turn_start' })] },
		{ id: SUB_PARENT, meta: { title: 'Sub-session parent' } },
		{ id: CHILD_A, meta: { parent_session_id: SUB_PARENT }, entries: [entry('message', '2026-11-01', { role: 'user', source: 'turn_start' })] },
	], async home => {
		const da = new MistralVibeDataAccess();
		const file = (id: string) => path.join(home, 'logs', 'session', 'unified', id, 'meta.json');
		assert.deepEqual((await da.getProjectDaySplit(file(CHILD_A))).fractions, {});
		assert.deepEqual((await da.getProjectDaySplit(file(COORD))).fractions, {}, 'a coordinator with no child of its own is an ordinary session');
	});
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

test('getProjectDaySplit: turns and compactions per day; model work only splits the tokens', async () => {
	await withVibeHome([
		{ id: COORD, meta: { title: 'P', started_session_ids: [CHILD_A] }, entries: [
			// One prompt answered after midnight: one turn, on the day it was asked.
			entry('message', '2026-11-01', { role: 'user', source: 'turn_start' }),
			entry('reasoning', '2026-11-02'),
			entry('message', '2026-11-02', { role: 'assistant' }),
			// A steered input is not a turn.
			entry('message', '2026-11-02', { role: 'user', source: 'steer' }),
			entry('checkpoint', '2026-11-02', { kind: 'compaction' }),
			entry('checkpoint', '2026-11-05', { kind: 'compaction' }),
			entry('checkpoint', '2026-11-05', { kind: 'compaction' }),
		] },
	], async home => {
		const day = (d: string) => toLocalDayKey(new Date(noon(d)));
		const da = new MistralVibeDataAccess();
		const split = await da.getProjectDaySplit(path.join(home, 'logs', 'session', 'unified', COORD, 'meta.json'));
		assert.deepEqual(split.fractions, { [day('2026-11-02')]: 1 });
		assert.deepEqual(split.interactions, { [day('2026-11-01')]: 1 }, 'the prompt day keeps its one turn');
		assert.deepEqual(split.compactions, { [day('2026-11-02')]: 1, [day('2026-11-05')]: 2 });
		const counts = await new MistralVibeAdapter(da).getDailyEventCounts(path.join(home, 'logs', 'session', 'unified', COORD, 'meta.json'));
		assert.deepEqual(counts, { interactions: split.interactions, compactions: split.compactions });
	});
});

test('getProjectDaySplit: undated turns are spread by the day shares, so every turn is on a day', async () => {
	await withVibeHome([
		{ id: COORD, meta: { title: 'P', started_session_ids: [CHILD_A] }, entries: [
			entry('message', '2026-11-01', { role: 'user', source: 'turn_start' }),
			// A second prompt with no timestamp.
			{ id: 'undated-prompt', type: 'message', role: 'user', source: 'turn_start' },
			entry('message', '2026-11-03', { role: 'assistant' }),
		] },
	], async home => {
		const day = (d: string) => toLocalDayKey(new Date(noon(d)));
		const split = await new MistralVibeDataAccess().getProjectDaySplit(path.join(home, 'logs', 'session', 'unified', COORD, 'meta.json'));
		assert.deepEqual(split.interactions, { [day('2026-11-01')]: 1, [day('2026-11-03')]: 1 }, 'the dated turn on its day, the undated one by model work');
	});
});

test('getProjectDaySplit: the split is read once per change of the session files', async () => {
	await withVibeHome([
		{ id: COORD, meta: { title: 'P', started_session_ids: [CHILD_A] }, entries: [entry('message', '2026-11-01', { role: 'user', source: 'turn_start' })] },
	], async home => {
		const day = (d: string) => toLocalDayKey(new Date(noon(d)));
		const meta = path.join(home, 'logs', 'session', 'unified', COORD, 'meta.json');
		const da = new MistralVibeDataAccess();
		let reads = 0;
		const internals = da as unknown as { readUnifiedEntries: (dir: string) => Promise<unknown[]> };
		const read = internals.readUnifiedEntries.bind(da);
		internals.readUnifiedEntries = dir => { reads++; return read(dir); };
		await da.getProjectDailyFractions(meta);
		await new MistralVibeAdapter(da).getDailyEventCounts(meta);
		assert.equal(reads, 1, 'both hooks share one read');
		// A new chunk changes the files, so the next call reads them again.
		fs.writeFileSync(path.join(path.dirname(meta), 'chunks', 'c2.json'), JSON.stringify([entry('message', '2026-11-02', { role: 'user', source: 'turn_start' })]));
		const split = await da.getProjectDaySplit(meta);
		assert.equal(reads, 2);
		assert.deepEqual(split.interactions, { [day('2026-11-01')]: 1, [day('2026-11-02')]: 1 });
	});
});

test('getProjectDaySplit: membership is resolved both ways, not from the session\'s own meta alone', async () => {
	await withVibeHome([
		// Lists CHILD_A only; CHILD_B names it as its starter. CHILD_A does not link back.
		{ id: COORD, meta: { title: 'P', started_session_ids: [CHILD_A] }, entries: [entry('effect', '2026-11-01')] },
		{ id: CHILD_A, meta: { title: 'A' }, entries: [entry('effect', '2026-11-03')] },
		// A coordinator known only from its child's back-link.
		{ id: LONE, meta: { title: 'Known by back-link' }, entries: [entry('effect', '2026-11-04')] },
		{ id: CHILD_B, meta: { title: 'B', started_by_session_id: LONE }, entries: [entry('effect', '2026-11-04')] },
		{ id: GONE, meta: { title: 'Ordinary' }, entries: [entry('effect', '2026-11-04')] },
		// Started by a coordinator whose session is gone: no project, so an ordinary session.
		{ id: ORPHAN, meta: { title: 'Orphan', started_by_session_id: 'aaaaaaaa-0000-4000-8000-0000000000cc' }, entries: [entry('effect', '2026-11-04')] },
	], async home => {
		const file = (id: string) => path.join(home, 'logs', 'session', 'unified', id, 'meta.json');
		const da = new MistralVibeDataAccess();
		assert.deepEqual(await da.getProjectDailyFractions(file(CHILD_A)), { [toLocalDayKey(new Date(noon('2026-11-03')))]: 1 }, 'listed child without a back-link');
		assert.deepEqual(await da.getProjectDailyFractions(file(LONE)), { [toLocalDayKey(new Date(noon('2026-11-04')))]: 1 }, 'coordinator known from a back-link');
		assert.deepEqual(await da.getProjectDailyFractions(file(GONE)), {}, 'an ordinary session is still left alone');
		assert.deepEqual(await da.getProjectDailyFractions(file(ORPHAN)), {}, 'a child of a missing coordinator is not a project member');
	});
});

test('getProjectSources: sessions the host found outside the Vibe home (WSL) are included and remembered', async () => {
	const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-projects-wsl-'));
	try {
		const childDir = path.join(elsewhere, '.vibe', 'logs', 'session', 'unified', CHILD_B);
		fs.mkdirSync(path.join(childDir, 'journal'), { recursive: true });
		fs.mkdirSync(path.join(childDir, 'chunks'));
		fs.writeFileSync(path.join(childDir, 'meta.json'), JSON.stringify({ session_id: CHILD_B, title: 'Remote', started_by_session_id: COORD }));
		fs.writeFileSync(path.join(childDir, 'chunks', 'c1.json'), JSON.stringify([entry('effect', '2026-11-07')]));
		await withVibeHome([{ id: COORD, meta: { title: 'P' }, entries: [entry('effect', '2026-11-01')] }], async () => {
			const da = new MistralVibeDataAccess();
			assert.equal((await da.getProjectSources()).records.length, 0, 'without the host files the back-link is unseen');
			const { memberships, records } = await da.getProjectSources([path.join(childDir, 'meta.json'), '/not/a/vibe/file.jsonl']);
			assert.equal(memberships.get(CHILD_B)?.projectSessionId, COORD);
			assert.deepEqual(records[0].children.map(c => c.sessionId), [CHILD_B]);
			assert.equal((await da.getProjectSources()).records.length, 1, 'remembered for later calls');
			assert.deepEqual(await da.getProjectDailyFractions(path.join(childDir, 'meta.json')), { [toLocalDayKey(new Date(noon('2026-11-07')))]: 1 });
			// A fresh instance (the CLI's adapters, an extension worker) that was never given the
			// host's files still resolves a session in another Vibe home from that home itself.
			const coordDir = path.join(elsewhere, '.vibe', 'logs', 'session', 'unified', LONE);
			fs.mkdirSync(path.join(coordDir, 'chunks'), { recursive: true });
			fs.writeFileSync(path.join(coordDir, 'meta.json'), JSON.stringify({ session_id: LONE, title: 'Remote coordinator' }));
			fs.writeFileSync(path.join(coordDir, 'chunks', 'c1.json'), JSON.stringify([entry('effect', '2026-11-06')]));
			fs.writeFileSync(path.join(childDir, 'meta.json'), JSON.stringify({ session_id: CHILD_B, title: 'Remote', started_by_session_id: LONE }));
			const fresh = new MistralVibeDataAccess();
			assert.deepEqual(await fresh.getProjectDailyFractions(path.join(coordDir, 'meta.json')), { [toLocalDayKey(new Date(noon('2026-11-06')))]: 1 }, 'coordinator known only from a back-link in its own home');
			// Concurrent parses (the CLI's) wait for the same scan of that home instead of
			// resolving membership before it ends.
			const concurrent = new MistralVibeDataAccess();
			const coordMeta = path.join(coordDir, 'meta.json');
			const both = await Promise.all([concurrent.getProjectDailyFractions(coordMeta), concurrent.getProjectDailyFractions(coordMeta)]);
			assert.deepEqual(both[1], both[0], 'the second parse sees the scanned home too');
			assert.deepEqual(both[1], { [toLocalDayKey(new Date(noon('2026-11-06')))]: 1 });
			// A child created in that home after the scan is read again when it is parsed.
			const lateDir = path.join(elsewhere, '.vibe', 'logs', 'session', 'unified', ORPHAN);
			fs.mkdirSync(path.join(lateDir, 'chunks'), { recursive: true });
			fs.writeFileSync(path.join(lateDir, 'meta.json'), JSON.stringify({ session_id: ORPHAN, title: 'Late child', started_by_session_id: LONE }));
			fs.writeFileSync(path.join(lateDir, 'chunks', 'c1.json'), JSON.stringify([entry('effect', '2026-11-08')]));
			assert.deepEqual(await concurrent.getProjectDailyFractions(path.join(lateDir, 'meta.json')), { [toLocalDayKey(new Date(noon('2026-11-08')))]: 1 }, 'a session unseen by the last scan refreshes it');
			// Supplying only a child reads its home, so a coordinator outside the host's window resolves.
			const supplied = new MistralVibeDataAccess();
			const { memberships: suppliedMemberships } = await supplied.getProjectSources([path.join(lateDir, 'meta.json')]);
			assert.equal(suppliedMemberships.get(LONE)?.role, 'coordinator');
			assert.equal(suppliedMemberships.get(ORPHAN)?.projectSessionId, LONE);
		});
	} finally {
		fs.rmSync(elsewhere, { recursive: true, force: true });
	}
});

test('a period slice sums the dated compactions inside it instead of scaling the lifetime count', () => {
	const rollup = (interactions: number, compactions?: number) => ({
		tokens: 100, actualTokens: 100, thinkingTokens: 0, cachedReadTokens: 0, interactions, modelUsage: {}, ...(compactions !== undefined ? { compactions } : {}),
	});
	const session = {
		tokens: 300, interactions: 3, modelUsage: {}, mtime: 0, compactionCount: 3,
		dailyRollups: { '2026-11-01': rollup(1, 3), '2026-11-08': rollup(1), '2026-11-09': rollup(1) },
	} as SessionFileCache;
	const recent = sliceSessionToWindow(session, { startKey: '2026-11-08' })!;
	assert.equal(recent.compactions, 0);
	assert.equal(sessionDataForSlice(session, recent).compactionCount, undefined, 'all compactions were outside the window');
	const all = sliceSessionToWindow(session, { startKey: '2026-11-01' })!;
	assert.equal(sessionDataForSlice(session, all).compactionCount, 3);
	// Rollups without dated compactions keep the scaled lifetime count.
	const undated = { ...session, dailyRollups: { '2026-11-01': rollup(1), '2026-11-09': rollup(1) } } as SessionFileCache;
	assert.equal(sessionDataForSlice(undated, sliceSessionToWindow(undated, { startKey: '2026-11-09' })!).compactionCount, 2);
});

test('nested coordinators: the cost of a child that coordinates its own project is marked, so a subtotal counts it once', () => {
	const { records } = buildVibeProjectSources([
		{ file: unifiedFile('/h', COORD), meta: { session_id: COORD, title: 'Top', started_session_ids: [CHILD_A] } },
		{ file: unifiedFile('/h', CHILD_A), meta: { session_id: CHILD_A, title: 'Middle', started_by_session_id: COORD, started_session_ids: [CHILD_B] } },
		{ file: unifiedFile('/h', CHILD_B), meta: { session_id: CHILD_B, started_by_session_id: CHILD_A } },
	]);
	const cost: Record<string, number> = { [COORD]: 1, [CHILD_A]: 2, [CHILD_B]: 4 };
	const sessionsById = new Map(Object.keys(cost).map(id => [id, { file: unifiedFile('/h', id), sessionData: { tokens: 0, interactions: 1, modelUsage: {}, mtime: 0, title: id } as SessionFileCache }]));
	const insights = buildCopilotProjectInsights(records, {
		sessionsById, sessionCost: data => cost[(data as SessionFileCache & { title: string }).title], compactions: () => 0, now: new Date('2026-11-20T00:00:00Z'),
	});
	const top = insights.find(i => i.name === 'Top')!;
	const middle = insights.find(i => i.name === 'Middle')!;
	assert.equal(top.childCostUsd, 2);
	assert.equal(top.nestedCoordinatorCostUsd, 2, 'Middle is a coordinator of its own');
	assert.equal(middle.costUsd, 2);
	assert.equal(middle.nestedCoordinatorCostUsd, undefined);
	const subtotal = insights.reduce((sum, p) => sum + p.costUsd + p.childCostUsd - (p.nestedCoordinatorCostUsd ?? 0), 0);
	assert.equal(subtotal, 7, 'each of the three sessions once');
});
