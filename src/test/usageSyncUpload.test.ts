import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { parseUsageSyncFile, sha256Hex, type UsageSyncEnvironment, type UsageSyncRow } from '../usageSync';
import { detectSyncEnvironment } from '../usageSyncEnvironment';
import { ensureInstallationId, isSyncThrottled, readSyncState, runUsageSync, storedInstallationId, SYNC_INTERVAL_MS, uploadUsage, writeSyncState, type SyncState, type UsageSyncRun, type UsageSyncRunResult } from '../usageSyncUpload';

const TOKEN = 'synthetic-token';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-sync-upload-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('the kind of environment and its name are detected, and a chosen name wins', async () => {
	const none = async (): Promise<boolean> => false;
	const cases: Array<[NodeJS.ProcessEnv, (file: string) => Promise<boolean>, string, string]> = [
		[{}, none, 'local', 'host1'],
		[{ CODESPACES: 'true', CODESPACE_NAME: 'fuzzy-robot' }, none, 'codespace', 'fuzzy-robot'],
		[{ REMOTE_CONTAINERS: 'true' }, async () => true, 'devcontainer', 'host1'],
		[{}, async file => file === '/.dockerenv', 'container', 'host1'],
		[{ WSL_DISTRO_NAME: 'Ubuntu' }, none, 'wsl', 'host1'],
		[{ GITHUB_ACTIONS: 'true' }, async () => true, 'ci', 'host1'],
		[{ AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT: ' Work box ', CODESPACES: 'true', CODESPACE_NAME: 'x' }, none, 'codespace', 'Work box'],
	];
	for (const [env, exists, type, name] of cases) {
		const found = await detectSyncEnvironment({ env, hostname: 'host1', exists, installationId: async () => 'x' });
		assert.deepEqual([found.type, found.name], [type, name]);
	}
});

test('environments with the same hostname stay apart; a chosen or codespace name is the whole identity', async () => {
	const id = async (env: NodeJS.ProcessEnv, installation: string): Promise<string> => (await detectSyncEnvironment({ env, hostname: 'laptop', exists: async () => false, installationId: async () => installation })).id;
	assert.equal(await id({}, 'one'), await id({}, 'one'));
	assert.notEqual(await id({}, 'one'), await id({}, 'two'), 'two machines');
	assert.notEqual(await id({}, 'one'), await id({ WSL_DISTRO_NAME: 'Ubuntu' }, 'one'), 'Windows and its WSL');
	assert.match(await id({}, 'one'), /^laptop-[0-9a-f]{8}$/);
	for (const env of [{ AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT: 'work' }, { CODESPACES: 'true', CODESPACE_NAME: 'fuzzy-disco' }]) {
		assert.equal(await id(env, 'one'), await id(env, 'two'), 'a rebuilt container continues');
	}
});

test('the installation ID is created once, and replaced when it is damaged', async () => {
	const file = path.join(root, 'installation', 'usage-sync-id');
	const dir = path.dirname(file);
	const created = await ensureInstallationId(dir);
	assert.match(created, /^[0-9a-f]{32}$/);
	assert.equal(await ensureInstallationId(dir), created);
	assert.notEqual(await ensureInstallationId(path.join(root, 'other')), created);
	fs.writeFileSync(file, '../x');
	const replaced = await ensureInstallationId(dir);
	assert.match(replaced, /^[0-9a-f]{32}$/);
	assert.equal(await ensureInstallationId(dir), replaced);
});

test('state is kept per repository and environment, and throttles for 15 minutes', async () => {
	const dir = path.join(root, 'state');
	const file = path.join(dir, 'usage-sync.json');
	const now = Date.parse('2026-12-26T12:00:00Z');
	const state: SyncState = { repository: 'o/r', environmentId: 'e', lastRunAt: new Date(now).toISOString(), uploaded: { '2026-12': 'h' }, kept: { '2026-12': ['a'] } };
	assert.equal(isSyncThrottled(await readSyncState(dir, 'o/r', 'e'), now), false);
	await writeSyncState(dir, state);
	assert.deepEqual(await readSyncState(dir, 'o/r', 'e'), state);
	assert.deepEqual((await readSyncState(dir, 'o/other', 'e')).uploaded, {});
	assert.deepEqual((await readSyncState(dir, 'o/r', 'other')).uploaded, {});
	assert.equal(isSyncThrottled(state, now + SYNC_INTERVAL_MS - 1), true);
	assert.equal(isSyncThrottled(state, now + SYNC_INTERVAL_MS), false);
	assert.equal(isSyncThrottled(state, now - 1), false, 'a clock that was set back does not block syncing');
	fs.writeFileSync(file, JSON.stringify({ ...state, uploaded: { '2026-12': 'h', '../../../user/repos?x=': 'h', '2026-13': 'h', '2026-11': 1 }, kept: { '2026-12': ['a'], '../x': [], '2026-11': 'a' } }));
	assert.deepEqual(await readSyncState(dir, 'o/r', 'e'), state, 'only real months can reach a request URL');
	fs.writeFileSync(file, '{');
	assert.deepEqual((await readSyncState(dir, 'o/r', 'e')).uploaded, {});
});

/** An in-memory repository that answers like the contents API. */
function fakeGithub(options: { visibility?: string; failPutFor?: string } = {}) {
	const files = new Map<string, { text: string; sha: string }>();
	const log: string[] = [];
	let version = 0;
	const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
	const fetchFn = (async (url: string, init: RequestInit) => {
		if (url.includes('/git/trees/')) { return json({ truncated: false, tree: [...files].map(([name, { text }]) => ({ path: name, type: 'blob', sha: sha256Hex(text) })) }); }
		if (url.includes('/git/blobs/')) { return json({ encoding: 'base64', content: Buffer.from([...files.values()].find(({ text }) => url.endsWith(sha256Hex(text)))?.text ?? '').toString('base64') }); }
		const file = url.split('/contents/')[1];
		log.push(`${init.method} ${file ?? 'repo'}`);
		if (file === undefined) {
			const visibility = options.visibility ?? 'private';
			return json({ private: visibility !== 'public', visibility, permissions: { push: true } });
		}
		const current = files.get(file);
		if (init.method === 'GET') {
			const folder = [...files.keys()].filter(name => name.startsWith(`${file}/`));
			if (folder.length > 0) { return json({ type: 'dir', entries: [...folder.map(name => ({ type: 'file', name: name.slice(file.length + 1) })), { type: 'file', name: 'notes.md' }] }); }
			return current ? json({ type: 'file', sha: current.sha, encoding: 'base64', content: Buffer.from(current.text).toString('base64') }) : json({}, 404);
		}
		if (options.failPutFor && file.includes(options.failPutFor)) { return json({}, 500); }
		const body = JSON.parse(String(init.body)) as { sha?: string; content: string };
		if (body.sha !== current?.sha) { return json({}, 409); }
		files.set(file, { text: Buffer.from(body.content, 'base64').toString(), sha: String(++version).padStart(40, '0') });
		return json({});
	}) as unknown as typeof fetch;
	return { files, log, fetchFn };
}

function usageRow(session: string, day: string, tokens: number): UsageSyncRow {
	return { session, day, editor: 'Claude Code', interactions: 1, tokens, costUsd: 0, models: {} };
}

function uploader(github: ReturnType<typeof fakeGithub>) {
	let state: SyncState = { repository: 'o/r', environmentId: 'e', uploaded: {} };
	return {
		get state() { return state; },
		reset() { state = { ...state, uploaded: {} }; },
		run: (rows: UsageSyncRow[], getToken: () => string | undefined = () => TOKEN) => uploadUsage({
			repository: 'o/r', environment: { id: 'e', name: 'E', type: 'local' }, rows, state, getToken,
			saveState: next => { state = next; }, github: { fetchFn: github.fetchFn, sleepFn: async () => undefined },
		}),
	};
}

test('months are uploaded newest first, then only when they change', async () => {
	const github = fakeGithub();
	const sync = uploader(github);
	const rows = [usageRow('a', '2026-11-30', 1), usageRow('a', '2026-12-01', 2)];
	assert.deepEqual(await sync.run(rows), { status: 'synced', months: ['2026-12', '2026-11'] });
	assert.equal(github.log[0], 'GET repo', 'the repository is checked first');

	github.log.length = 0;
	assert.deepEqual(await sync.run(rows, () => assert.fail('no credential is needed')), { status: 'unchanged' });
	assert.deepEqual(github.log, []);

	assert.deepEqual(await sync.run([rows[0], usageRow('a', '2026-12-01', 3)]), { status: 'synced', months: ['2026-12'] });
	assert.equal(github.log[0], 'GET repo', 'and checked again on the next run');
});

test('a sync fills in details that were missing, and keeps the sessions of others in the same environment', async () => {
	const github = fakeGithub();
	const older = usageRow('a', '2026-12-01', 1);
	const own = uploader(github);
	await own.run([older]);
	// Another sandbox with a state folder of its own writes to the same environment.
	const other = { ...usageRow('b', '2026-12-01', 2), title: 'Other' };
	await uploader(github).run([other]);

	const detailed = { ...older, title: 'Repair', lastActivity: '2026-12-01T10:00:00.000Z' };
	assert.deepEqual(await own.run([detailed]), { status: 'synced', months: ['2026-12'] });
	const file = [...github.files.values()][0];
	assert.deepEqual(parseUsageSyncFile(file.text).rows, [detailed, other]);
	assert.deepEqual(await own.run([detailed]), { status: 'unchanged' });
});

test('losing the local state adds no commit when the repository is up to date', async () => {
	const github = fakeGithub();
	const sync = uploader(github);
	const rows = [usageRow('a', '2026-12-01', 2)];
	await sync.run(rows);
	sync.reset();
	github.log.length = 0;
	assert.deepEqual(await sync.run(rows), { status: 'unchanged' });
	assert.equal(github.log.some(line => line.startsWith('PUT')), false);
});

test('losing the local state still removes a session from the month it was moved out of', async () => {
	const github = fakeGithub();
	const sync = uploader(github);
	const text = (month: string): string => github.files.get(`usage/v1/e/${month}.json`)?.text ?? '';
	await sync.run([usageRow('a', '2026-11-30', 5), usageRow('gone', '2026-11-02', 1)]);
	sync.reset();
	await sync.run([usageRow('a', '2026-12-01', 5)]);
	assert.deepEqual(parseUsageSyncFile(text('2026-11')).rows.map(row => row.session), ['gone']);
	assert.deepEqual(parseUsageSyncFile(text('2026-12')).rows.map(row => row.session), ['a']);
	github.log.length = 0;
	assert.deepEqual(await sync.run([usageRow('a', '2026-12-01', 5)]), { status: 'unchanged' });
	assert.deepEqual(github.log, [], 'the folder is only listed without state');
});

test('sessions that are gone locally stay in the repository', async () => {
	const github = fakeGithub();
	const sync = uploader(github);
	await sync.run([usageRow('a', '2026-12-01', 2)]);
	await sync.run([usageRow('b', '2026-12-02', 3)]);
	const file = parseUsageSyncFile(github.files.get('usage/v1/e/2026-12.json')?.text ?? '');
	assert.deepEqual(file.rows.map(row => row.session), ['a', 'b']);
	await sync.run([]);
	assert.equal(parseUsageSyncFile(github.files.get('usage/v1/e/2026-12.json')?.text ?? '').rows.length, 2);
});

test('a session that disappears and comes back in another month leaves its old month', async () => {
	const github = fakeGithub();
	const sync = uploader(github);
	const other = usageRow('b', '2026-11-05', 1);
	const sessions = (month: string): string[] => parseUsageSyncFile(github.files.get(`usage/v1/e/${month}.json`)?.text ?? '').rows.map(row => row.session);
	await sync.run([other, usageRow('a', '2026-11-30', 5)]);
	await sync.run([other]);
	assert.deepEqual(sessions('2026-11'), ['b', 'a'], 'kept while it is gone');
	const returned = [other, usageRow('a', '2026-12-01', 5)];
	await sync.run(returned);
	assert.deepEqual([sessions('2026-11'), sessions('2026-12')], [['b'], ['a']]);

	github.log.length = 0;
	assert.deepEqual(await sync.run(returned), { status: 'unchanged' });
	await sync.run([...returned, usageRow('c', '2026-12-02', 1)]);
	assert.equal(github.log.some(line => line.includes('2026-11')), false, 'a new session does not re-read other months');
});

test('nothing is written to a repository that is not private, or without a credential', async () => {
	for (const visibility of ['public', 'internal']) {
		const github = fakeGithub({ visibility });
		await assert.rejects(uploader(github).run([usageRow('a', '2026-12-01', 2)]), /not a private repository/);
		assert.deepEqual(github.log, ['GET repo']);
	}
	const github = fakeGithub();
	assert.deepEqual(await uploader(github).run([usageRow('a', '2026-12-01', 2)], () => undefined), { status: 'no-credential' });
	assert.deepEqual(github.log, []);
});

test('a run that fails halfway keeps the months it finished', async () => {
	const github = fakeGithub({ failPutFor: '2026-11' });
	const sync = uploader(github);
	await assert.rejects(sync.run([usageRow('a', '2026-11-30', 1), usageRow('a', '2026-12-01', 2)]), /HTTP 500/);
	assert.deepEqual(Object.keys(sync.state.uploaded), ['2026-12']);
});

test('a stored file from a newer version is left alone', async () => {
	const github = fakeGithub();
	const newer = JSON.stringify({ version: 2, month: '2026-12', rows: [] });
	github.files.set('usage/v1/e/2026-12.json', { text: newer, sha: 'f'.repeat(40) });
	await assert.rejects(uploader(github).run([usageRow('a', '2026-12-01', 2)]), /newer version/);
	assert.equal(github.files.get('usage/v1/e/2026-12.json')?.text, newer);

	const misplaced = JSON.stringify({ version: 1, month: '2026-11', rows: [] });
	github.files.set('usage/v1/e/2026-12.json', { text: misplaced, sha: 'f'.repeat(40) });
	await assert.rejects(uploader(github).run([usageRow('a', '2026-12-01', 2)]), /holds another month/);
	assert.equal(github.files.get('usage/v1/e/2026-12.json')?.text, misplaced);
});

// ── Two hosts on one machine ─────────────────────────────────────────────────

/** One machine with a clock of its own: each run is 20 minutes after the last. */
function machine(github = fakeGithub()) {
	const dataDir = fs.mkdtempSync(path.join(root, 'machine-'));
	let time = Date.parse('2026-12-20T10:00:00Z');
	const titlesAsked: boolean[] = [];
	const sync = (host: UsageSyncRun['host'], rows: UsageSyncRow[], extra: Partial<UsageSyncRun> = {}, minutes = 20): Promise<UsageSyncRunResult> => {
		time += minutes * 60_000;
		return runUsageSync({
			host, repository: 'o/r', dataDir, env: {}, hostname: 'laptop', exists: async () => false, titles: true,
			collectRows: async withTitles => { titlesAsked.push(withTitles); return { rows }; },
			getToken: () => TOKEN, github: { fetchFn: github.fetchFn, sleepFn: async () => undefined }, now: () => new Date(time), ...extra,
		});
	};
	return {
		github, sync, titlesAsked, dataDir,
		state: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'usage-sync.json'), 'utf8')) as SyncState,
		setState: (state: object) => fs.writeFileSync(path.join(dataDir, 'usage-sync.json'), JSON.stringify(state)),
		folders: () => [...new Set([...github.files.keys()].map(name => name.split('/')[2]))],
		commits: () => github.log.filter(line => line.startsWith('PUT')).length,
	};
}

test('the CLI and VS Code are one environment and share the 15 minutes', async () => {
	const m = machine();
	const rows = [usageRow('a', '2026-12-01', 1)];
	assert.equal((await m.sync('cli', rows)).status, 'synced');
	assert.equal((await m.sync('vscode', rows, {}, 14)).status, 'throttled');
	assert.equal((await m.sync('vscode', rows)).status, 'unchanged');
	assert.equal((await m.sync('cli', rows, {}, 14)).status, 'throttled');
	assert.deepEqual([m.folders().length, m.commits()], [1, 1]);
	assert.ok(!JSON.stringify(m.state()).includes(TOKEN));
	assert.deepEqual(fs.readdirSync(m.dataDir).sort(), ['usage-sync-id', 'usage-sync.json'], 'the lock is gone');
});

test('hosts that read a session differently do not keep rewriting each other', async () => {
	const m = machine();
	const cli = [usageRow('a', '2026-11-03', 100)];
	const vscode = [{ ...usageRow('a', '2026-11-03', 101), title: 'Example' }];
	for (let i = 0; i < 4; i++) { await m.sync('cli', cli); await m.sync('vscode', vscode); }
	assert.equal(m.commits(), 2, 'each uploads its own reading once');
	assert.equal((await m.sync('cli', [...cli, usageRow('b', '2026-12-01', 1)])).status, 'synced');
	assert.equal(m.commits(), 3, 'a new session leaves the other month alone');
});

test('an older CLI that drops the VS Code part of the state causes no endless rewriting either', async () => {
	const m = machine();
	const cli = [usageRow('a', '2026-11-03', 100)];
	const vscode = [{ ...usageRow('a', '2026-11-03', 100), title: 'Example' }];
	await m.sync('cli', cli);
	for (let i = 0; i < 3; i++) {
		const { repository, environmentId, uploaded, kept } = m.state();
		m.setState({ repository, environmentId, uploaded, kept });
		await m.sync('vscode', vscode);
		await m.sync('cli', cli);
	}
	assert.equal(m.commits(), 2);
	assert.equal(m.folders().length, 1);
});

test('VS Code continues under a name only the terminal knows, also when an older CLI stored just its ID', async () => {
	const m = machine();
	const rows = [usageRow('a', '2026-12-01', 1)];
	await m.sync('cli', rows, { env: { AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT: 'Desk' } });
	const [folder] = m.folders();
	const more = [...rows, usageRow('b', '2026-12-02', 1)];
	const result = await m.sync('vscode', more);
	assert.deepEqual([result.status, result.environment?.name], ['synced', 'Desk']);

	const { environment: _environment, ...older } = m.state();
	m.setState(older);
	const next = await m.sync('vscode', [...more, usageRow('c', '2026-12-03', 1)]);
	assert.deepEqual([next.status, next.environment?.name], ['synced', 'Desk']);
	assert.deepEqual(m.folders(), [folder]);
	const [file] = [...m.github.files.values()];
	assert.equal(parseUsageSyncFile(file.text).environment.name, 'Desk');
});

test('a container that shares the data folder of its host stays an environment of its own', async () => {
	const m = machine();
	await m.sync('cli', [usageRow('a', '2026-12-01', 1)]);
	const result = await m.sync('vscode', [usageRow('b', '2026-12-01', 1)], { env: { REMOTE_CONTAINERS: 'true' } });
	assert.equal(result.environment?.type, 'devcontainer');
	assert.equal(m.folders().length, 2);
});

test('titles turned off in one host are off in the other, until that host allows them again', async () => {
	const m = machine();
	const run = (host: UsageSyncRun['host'], titles: boolean): Promise<UsageSyncRunResult> => m.sync(host, [], { titles });
	await run('cli', false);
	await run('vscode', true);
	await run('cli', true);
	await run('vscode', true);
	await run('vscode', false);
	await run('cli', true);
	await run('vscode', true);
	await run('cli', true);
	assert.deepEqual(m.titlesAsked, [false, false, true, true, false, false, true, true]);
});

test('a failed upload from VS Code does not make the CLI wait, one from the CLI does', async () => {
	const rows = [usageRow('a', '2026-12-01', 1)];
	const offline = { github: { fetchFn: (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch, sleepFn: async () => undefined } };
	const m = machine();
	await assert.rejects(m.sync('vscode', rows, offline));
	assert.equal((await m.sync('cli', rows, {}, 1)).status, 'synced');
	const other = machine();
	await assert.rejects(other.sync('cli', rows, offline));
	assert.equal((await other.sync('vscode', rows, {}, 1)).status, 'throttled');
});

test('two windows at once upload once, and a repository that became public gets nothing', async () => {
	const m = machine();
	const rows = [usageRow('a', '2026-12-01', 1)];
	const results = await Promise.all([m.sync('vscode', rows, {}, 0), m.sync('vscode', rows, {}, 0)]);
	assert.equal(results.filter(result => result.status === 'synced').length, 1);
	assert.equal(m.commits(), 1);
	assert.match(await storedInstallationId(m.dataDir) ?? '', /^[0-9a-f]{32}$/);

	const open = machine(fakeGithub({ visibility: 'public' }));
	await assert.rejects(open.sync('vscode', rows), /not a private repository/);
	assert.equal(open.commits(), 0);
});
