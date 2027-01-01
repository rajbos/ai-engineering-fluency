import test from 'node:test';
import * as assert from 'node:assert/strict';

import { serializeUsageSyncFile, sha256Hex, type UsageSyncEnvironment, type UsageSyncRow } from '../usageSync';
import { buildSyncedUsageReport, combineSessions, loadSyncedUsage, parseSyncedUsageCopy, refreshSyncedUsage, usageByEnvironment, type SyncedUsageCopy } from '../usageSyncReport';

const LAPTOP: UsageSyncEnvironment = { id: 'laptop-1', name: 'Laptop', type: 'local' };
const BOX: UsageSyncEnvironment = { id: 'box-1', name: 'Box', type: 'container' };

function row(session: string, day: string, tokens: number, extra: Partial<UsageSyncRow> = {}): UsageSyncRow {
	return { session, day, editor: 'Claude Code', interactions: 1, tokens, costUsd: tokens / 100, models: { m: { inputTokens: tokens, outputTokens: 0 } }, ...extra };
}

function fileText(environment: UsageSyncEnvironment, month: string, rows: UsageSyncRow[], updatedAt = '2026-12-20T00:00:00.000Z'): string {
	return serializeUsageSyncFile({ version: 1, environment, month, updatedAt, rows });
}

/** A repository that answers the tree and blob requests, and counts them. */
function repository(files: Record<string, string>) {
	const calls: string[] = [];
	const shaOf = (path: string): string => sha256Hex(`${path}\n${files[path]}`);
	const fetchFn = (async (url: string) => {
		calls.push(url.replace(/^.*\/git\//, ''));
		if (url.includes('/git/trees/')) {
			return new Response(JSON.stringify({ truncated: false, tree: [{ path: 'usage', type: 'tree', sha: 'a'.repeat(40) }, ...Object.keys(files).map(path => ({ path, type: 'blob', sha: shaOf(path) }))] }));
		}
		const path = Object.keys(files).find(name => url.endsWith(shaOf(name)));
		return path ? new Response(JSON.stringify({ encoding: 'base64', content: Buffer.from(files[path]).toString('base64') })) : new Response('{}', { status: 404 });
	}) as unknown as typeof fetch;
	return { files, calls, deps: { token: 't', fetchFn } };
}

const EMPTY: SyncedUsageCopy = { repository: 'o/r', files: {} };

async function copyOf(files: Record<string, string>): Promise<SyncedUsageCopy> {
	return (await refreshSyncedUsage(repository(files).deps, EMPTY)).copy;
}

test('only files that changed are fetched, and removed ones disappear', async () => {
	const repo = repository({
		'README.md': 'x', 'usage/v1/box-1/notes.json': '{}', 'usage/v1/../x/2026-12.json': '{}',
		'usage/v1/box-1/2026-11.json': fileText(BOX, '2026-11', [row('a', '2026-11-01', 1)]),
		'usage/v1/box-1/2026-12.json': fileText(BOX, '2026-12', [row('a', '2026-12-01', 1)]),
	});
	const first = await refreshSyncedUsage(repo.deps, EMPTY, new Date('2026-12-28T10:00:00Z'));
	assert.deepEqual([first.fetched, repo.calls.length, first.copy.checkedAt], [2, 3, '2026-12-28T10:00:00.000Z']);

	// The copy survives being stored, and an unchanged repository costs one request.
	const stored = parseSyncedUsageCopy(JSON.stringify(first.copy), 'o/r');
	assert.deepEqual(stored, first.copy);
	repo.calls.length = 0;
	assert.deepEqual((await refreshSyncedUsage(repo.deps, stored)).copy.files, first.copy.files);
	assert.equal(repo.calls.length, 1);

	repo.files['usage/v1/box-1/2026-12.json'] = fileText(BOX, '2026-12', [row('a', '2026-12-01', 2)]);
	delete repo.files['usage/v1/box-1/2026-11.json'];
	const next = await refreshSyncedUsage(repo.deps, stored);
	assert.equal(next.fetched, 1);
	assert.deepEqual(Object.values(next.copy.files).flatMap(entry => entry.file.rows.map(r => r.tokens)), [2]);
});

test('a file that cannot be read keeps its last readable content and is reported', async () => {
	const path = 'usage/v1/box-1/2026-12.json';
	const good = await copyOf({ [path]: fileText(BOX, '2026-12', [row('a', '2026-12-01', 7)]) });
	for (const bad of ['{', JSON.stringify({ version: 2, month: '2026-12', rows: [] }), fileText(BOX, '2026-11', [])]) {
		const result = await refreshSyncedUsage(repository({ [path]: bad }).deps, good);
		assert.deepEqual(result.unreadable, [path]);
		assert.equal(result.copy.files[path].file.rows[0].tokens, 7);
	}
});

test('an unreachable GitHub throws, so the caller keeps the copy it has', async () => {
	const down = { token: 't', fetchFn: (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch };
	await assert.rejects(refreshSyncedUsage(down, EMPTY), /could not reach api\.github\.com/);
});

test('a damaged copy, or one of another repository, starts empty; damaged files are fetched again', async () => {
	const copy = await copyOf({ 'usage/v1/box-1/2026-12.json': fileText(BOX, '2026-12', []) });
	for (const json of [undefined, '{', 'null', '[]', JSON.stringify({ ...copy, files: null }), JSON.stringify({ ...copy, repository: 'o/other' })]) {
		assert.deepEqual(parseSyncedUsageCopy(json, 'o/r'), EMPTY);
	}
	const damaged = { ...copy, files: { ...copy.files, 'usage/v1/x-1/2026-12.json': { sha: 'a', file: {} }, 'usage/v1/y-1/2026-12.json': null } };
	assert.deepEqual(Object.keys(parseSyncedUsageCopy(JSON.stringify(damaged), 'o/r').files), ['usage/v1/box-1/2026-12.json']);
});

test('the folder decides which environment a file is, and its name is made safe to show', async () => {
	const claimed = { id: LAPTOP.id, name: 'Box\u001b[31m', type: 'container' };
	const copy = await copyOf({ 'usage/v1/box-1/2026-12.json': fileText(claimed, '2026-12', [row('a', '2026-12-01', 1)]) });
	const [own, other] = usageByEnvironment(copy, LAPTOP, []);
	assert.equal(own.rows.length, 0);
	assert.deepEqual(other.environment, { id: 'box-1', name: 'Box [31m', type: 'container' });
});

test('this machine is its uploaded usage brought up to date, not added to it', async () => {
	const copy = await copyOf({
		'usage/v1/laptop-1/2026-11.json': fileText(LAPTOP, '2026-11', [row('gone', '2026-11-05', 40), row('moved', '2026-11-30', 5)]),
		'usage/v1/laptop-1/2026-12.json': fileText(LAPTOP, '2026-12', [row('here', '2026-12-01', 10)]),
	});
	const [own] = usageByEnvironment(copy, LAPTOP, [row('here', '2026-12-01', 12), row('moved', '2026-12-01', 5)]);
	assert.deepEqual(own.rows.map(r => [r.session, r.tokens]).sort(), [['gone', 40], ['here', 12], ['moved', 5]]);
	assert.equal(buildSyncedUsageReport([own], '2026-01-01').total.tokens, 57);
});

test('a session two environments report counts once: the highest total, with all its days', () => {
	// The same session dated differently, as with a container in UTC that mounts the host's logs.
	const laptop = { environment: LAPTOP, rows: [row('a', '2026-12-01', 60), row('a', '2026-12-02', 40), row('tie', '2026-12-01', 5)] };
	const box = { environment: BOX, rows: [row('a', '2026-12-02', 90), row('tie', '2026-12-02', 5), row('b', '2026-12-02', 1)] };
	const report = buildSyncedUsageReport([laptop, box], '2026-12-01');
	assert.equal(report.total.tokens, 106);
	assert.deepEqual(report.environments.map(e => [e.id, e.thisMachine, e.sessions, e.tokens]), [['laptop-1', true, 2, 105], ['box-1', false, 1, 1]]);
	assert.equal(combineSessions([box, laptop]).get('a')?.environment.id, 'laptop-1', 'whatever the order');
});

test('the period limits the usage, not where a session is counted or its details', () => {
	const rows = [
		row('a', '2026-11-30', 10, { repository: 'github.com/acme/widget' }),
		row('a', '2026-12-01', 5, { title: 'Repair', lastActivity: '2026-12-01T10:00:00.000Z' }),
		row('old', '2026-11-01', 99),
	];
	const report = buildSyncedUsageReport([{ environment: LAPTOP, rows: [] }, { environment: BOX, rows }], '2026-12-01');
	assert.equal(report.total.tokens, 5);
	assert.deepEqual(report.sessions, [{
		environment: 'Box', environmentId: 'box-1', thisMachine: false, session: 'a', title: 'Repair', editor: 'Claude Code', repository: 'github.com/acme/widget',
		models: ['m'], lastActivity: '2026-12-01T10:00:00.000Z', interactions: 1, tokens: 5, costUsd: 0.05, subAgents: 0,
	}]);
	assert.deepEqual(report.repositories, [{ repository: 'github.com/acme/widget', sessions: 1, interactions: 1, tokens: 5, costUsd: 0.05, environments: ['Box'] }]);
});

test('sub-agents are part of their session, also in totals, and are never listed themselves', () => {
	const rows = [
		row('main', '2026-12-01', 10),
		row('sub', '2026-12-01', 30, { interactions: 0, parent: 'main', models: { small: { inputTokens: 30, outputTokens: 0 } } }),
		row('orphan', '2026-12-01', 7, { interactions: 0, parent: 'unknown' }),
		// Uploaded by an older version: no parent, only recognisable by having no turns.
		row('older', '2026-12-01', 3, { interactions: 0 }),
	];
	const report = buildSyncedUsageReport([{ environment: BOX, rows }], '2026-12-01');
	assert.deepEqual([report.total.sessions, report.total.tokens], [1, 50]);
	assert.deepEqual(report.sessions.map(s => [s.session, s.tokens, s.subAgents, s.models]), [['main', 40, 1, ['m', 'small']]]);
	assert.equal(report.sessions[0].lastActivity, '2026-12-01', 'the day when no time was uploaded');
});

test('sessions are listed most recent first and repositories by cost', () => {
	const rows = [
		row('early', '2026-12-01', 1, { lastActivity: '2026-12-01T08:00:00.000Z', repository: 'github.com/acme/a' }),
		row('late', '2026-12-01', 2, { lastActivity: '2026-12-01T09:00:00.000Z' }),
	];
	const report = buildSyncedUsageReport([{ environment: BOX, rows }], '2026-12-01');
	assert.deepEqual(report.sessions.map(s => s.session), ['late', 'early']);
	assert.deepEqual(report.repositories.map(r => r.repository), [undefined, 'github.com/acme/a']);
});

test('loading returns the new copy and saves it, or the stored one with the reason', async () => {
	const path = 'usage/v1/box-1/2026-12.json';
	const { fetchFn } = repository({ [path]: fileText(BOX, '2026-12', [row('a', '2026-12-01', 7)]) }).deps;
	const saved: string[] = [];
	const options = { stored: EMPTY, getToken: async () => 't', github: { fetchFn }, now: new Date('2026-12-28T10:00:00Z') };

	const loaded = await loadSyncedUsage({ ...options, save: json => { saved.push(json); } });
	assert.deepEqual([loaded.problem, loaded.saveFailed, loaded.copy.checkedAt], [undefined, undefined, '2026-12-28T10:00:00.000Z']);
	assert.deepEqual(parseSyncedUsageCopy(saved[0], 'o/r'), loaded.copy);

	const unsaved = await loadSyncedUsage({ ...options, save: async () => { throw new Error('disk full'); } });
	assert.deepEqual([unsaved.saveFailed, unsaved.problem, unsaved.copy], [true, undefined, loaded.copy]);

	const stored = loaded.copy;
	const neverSaved = (): void => { assert.fail('nothing new to save'); };
	assert.deepEqual(await loadSyncedUsage({ ...options, stored, save: neverSaved, getToken: () => undefined }), { copy: stored, unreadable: [], problem: { kind: 'no-credential' } });
	const offline = (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
	const failed = await loadSyncedUsage({ ...options, stored, save: neverSaved, github: { fetchFn: offline } });
	assert.equal(failed.copy, stored);
	assert.ok(failed.problem?.kind === 'failed' && /could not reach/.test(failed.problem.error.message));
});

test('the report says when each environment last uploaded, also when an older month was read last', async () => {
	const copy = await copyOf({
		'usage/v1/box-1/2026-11.json': fileText(BOX, '2026-11', [row('a', '2026-11-30', 1)], '2026-12-21T00:00:00.000Z'),
		'usage/v1/box-1/2026-12.json': fileText({ ...BOX, name: 'Old name' }, '2026-12', [row('a', '2026-12-01', 1)], '2026-12-20T00:00:00.000Z'),
	});
	const { environments } = buildSyncedUsageReport(usageByEnvironment(copy, LAPTOP, [row('b', '2026-12-02', 1)]), '2026-11-01');
	assert.deepEqual(environments.map(({ name, uploadedAt }) => [name, uploadedAt]), [['Laptop', undefined], ['Box', '2026-12-21T00:00:00.000Z']]);
});

test('the report adds up what the sessions did, per environment, kind of task and tool', () => {
	const usage = [
		{ environment: LAPTOP, rows: [row('a', '2026-12-01', 30), row('a', '2026-12-02', 70, { tasks: { Coding: 0.5, Testing: 0.5 }, lines: { added: 5, removed: 1 }, tools: { Bash: 2, Edit: 1 } })] },
		{ environment: BOX, rows: [
			row('b', '2026-12-02', 10, { tasks: { Coding: 0.333, 'Newer kind': 0.667 }, lines: { added: 2, removed: 2 }, tools: { Bash: 4 } }), row('old', '2026-12-02', 20),
			row('gone', '2026-11-01', 9, { tools: { Bash: 100 } }),
		] },
	];
	const report = buildSyncedUsageReport(usage, '2026-12-02');
	assert.deepEqual([report.total.lines, report.total.toolCalls], [{ added: 7, removed: 3 }, 7]);
	assert.deepEqual(report.environments.map(({ lines, toolCalls }) => [lines, toolCalls]), [[{ added: 5, removed: 1 }, 3], [{ added: 2, removed: 2 }, 4]]);
	assert.deepEqual(report.tasks.map(({ task, tokens }) => [task, tokens]), [['Coding', 45], ['Testing', 35], [undefined, 20]]);
	assert.deepEqual(report.tools, [{ tool: 'Bash', calls: 6, environments: ['Box', 'Laptop'] }, { tool: 'Edit', calls: 1, environments: ['Laptop'] }]);
	assert.ok(!('lines' in buildSyncedUsageReport([{ environment: BOX, rows: [row('old', '2026-12-02', 20)] }], '2026-12-01').total), 'not measured is not 0');
});
