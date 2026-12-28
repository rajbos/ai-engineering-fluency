/**
 * The `sync` command: settings, credential lookup, throttling and upload, then the built CLI end
 * to end. The end-to-end runs replace `fetch` inside the child process with a fake GitHub
 * (a preload script), because the GitHub host is deliberately not configurable.
 */
import test, { after, before } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
	detectSyncEnvironment,
	ensureInstallationId,
	isSyncThrottled,
	readSyncState,
	resolveSyncToken,
	SYNC_INTERVAL_MS,
	syncRepositoryFromEnv,
	syncTitlesEnabled,
	uploadUsage,
	writeSyncState,
	type SyncState,
} from '../usageSyncRun';
import type { SessionData } from '../analysis';
import { collectUsageRows, sessionUsageRows } from '../commands/sync';
import { loadSyncedUsage } from '../commands/syncReport';
import { parseUsageSyncFile, serializeUsageSyncFile, syncSessionId, type UsageSyncRow } from '../../../src/usageSync';

const CLI_ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(CLI_ROOT, 'dist', 'cli.js');
const TOKEN = ['sync', 'SENTINEL', 'cli'.repeat(8)].join('_');
const REMOTE_PASSWORD = ['remote', 'SENTINEL', 'pw'.repeat(8)].join('_');
const SESSION = '0b9e7a52-1c7d-4f4e-9a51-2f1d3c4b5a69';
const PROMPT = 'PROMPT-SENTINEL please fix the login page';

// Not under os.tmpdir(): the shared safe file reader refuses it.
const root = fs.mkdtempSync(path.join(CLI_ROOT, 'out', 'sync-test-'));
// Retries: the detached run may still be exiting, and Windows keeps its working folder locked until then.
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

test('the repository comes from the environment and must be owner/name', () => {
	assert.equal(syncRepositoryFromEnv({}), undefined);
	assert.equal(syncRepositoryFromEnv({ AI_ENGINEERING_FLUENCY_SYNC_REPO: 'o/r' }), 'o/r');
	assert.throws(() => syncRepositoryFromEnv({ AI_ENGINEERING_FLUENCY_SYNC_REPO: 'https://evil.example/o/r' }), /<owner>\/<repository>/);
});

test('the kind of environment and its name are detected, and a chosen name wins', () => {
	const none = (): boolean => false;
	const cases: Array<[NodeJS.ProcessEnv, (file: string) => boolean, string, string]> = [
		[{}, none, 'local', 'host1'],
		[{ CODESPACES: 'true', CODESPACE_NAME: 'fuzzy-robot' }, none, 'codespace', 'fuzzy-robot'],
		[{ REMOTE_CONTAINERS: 'true' }, () => true, 'devcontainer', 'host1'],
		[{}, file => file === '/.dockerenv', 'container', 'host1'],
		[{ WSL_DISTRO_NAME: 'Ubuntu' }, none, 'wsl', 'host1'],
		[{ GITHUB_ACTIONS: 'true' }, () => true, 'ci', 'host1'],
		[{ AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT: ' Work box ', CODESPACES: 'true', CODESPACE_NAME: 'x' }, none, 'codespace', 'Work box'],
	];
	for (const [env, exists, type, name] of cases) {
		const found = detectSyncEnvironment(env, 'host1', exists, () => 'x');
		assert.deepEqual([found.type, found.name], [type, name]);
	}
});

test('environments with the same hostname stay apart; a chosen or codespace name is the whole identity', () => {
	const id = (env: NodeJS.ProcessEnv, installation: string): string => detectSyncEnvironment(env, 'laptop', () => false, () => installation).id;
	assert.equal(id({}, 'one'), id({}, 'one'));
	assert.notEqual(id({}, 'one'), id({}, 'two'), 'two machines');
	assert.notEqual(id({}, 'one'), id({ WSL_DISTRO_NAME: 'Ubuntu' }, 'one'), 'Windows and its WSL');
	assert.match(id({}, 'one'), /^laptop-[0-9a-f]{8}$/);
	for (const env of [{ AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT: 'work' }, { CODESPACES: 'true', CODESPACE_NAME: 'fuzzy-disco' }]) {
		assert.equal(id(env, 'one'), id(env, 'two'), 'a rebuilt container continues');
	}
});

test('the installation ID is created once, and replaced when it is damaged', () => {
	const file = path.join(root, 'installation', 'usage-sync-id');
	const created = ensureInstallationId(file);
	assert.match(created, /^[0-9a-f]{32}$/);
	assert.equal(ensureInstallationId(file), created);
	assert.notEqual(ensureInstallationId(path.join(root, 'installation', 'other')), created);
	fs.writeFileSync(file, '../x');
	const replaced = ensureInstallationId(file);
	assert.match(replaced, /^[0-9a-f]{32}$/);
	assert.equal(ensureInstallationId(file), replaced);
});

test('the sync token wins, then git is asked without any prompt', () => {
	const never = (): string => { throw new Error('git was called'); };
	assert.equal(resolveSyncToken('o/r', { AI_ENGINEERING_FLUENCY_SYNC_TOKEN: ` ${TOKEN}\n` }, never), TOKEN);
	assert.equal(resolveSyncToken('o/r', { AI_ENGINEERING_FLUENCY_SYNC_TOKEN: 'two words' }, never), undefined, 'a malformed token does not fall back to git');

	let seen: { input: string; env: NodeJS.ProcessEnv } | undefined;
	const token = resolveSyncToken('o/r', { GIT_DIR: '/repo/.git', GIT_ASKPASS: 'ask', GH_TOKEN: 'other', GITHUB_TOKEN: 'other' }, (input, env) => {
		seen = { input, env };
		return `protocol=https\r\nhost=github.com\r\nusername=u\r\npassword=${TOKEN}\r\n`;
	});
	assert.equal(token, TOKEN);
	assert.equal(seen?.input, 'protocol=https\nhost=github.com\npath=o/r.git\n\n');
	assert.deepEqual([seen?.env.GIT_TERMINAL_PROMPT, seen?.env.GCM_INTERACTIVE, seen?.env.GIT_ASKPASS, seen?.env.SSH_ASKPASS, seen?.env.GIT_DIR], ['0', 'never', '', '', undefined]);
});

test('GH_TOKEN and GITHUB_TOKEN are never used, and a failing or odd git answer gives no token', () => {
	const env = { GH_TOKEN: 'other', GITHUB_TOKEN: 'other' };
	assert.equal(resolveSyncToken('o/r', env, () => { throw new Error('no helper'); }), undefined);
	for (const output of ['', 'password=\n', 'password=a b\n', 'username=x\n']) {
		assert.equal(resolveSyncToken('o/r', env, () => output), undefined);
	}
});

test('the real git gives its credential helper\'s answer', () => {
	const config = path.join(root, 'gitconfig');
	fs.writeFileSync(config, `[credential]\n\thelper = "!f() { echo username=u; echo password=${TOKEN}; }; f"\n`);
	const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', AI_ENGINEERING_FLUENCY_SYNC_TOKEN: '' };
	assert.equal(resolveSyncToken('o/r', env), TOKEN);
	fs.writeFileSync(config, '');
	assert.equal(resolveSyncToken('o/r', env), undefined, 'and does not wait for input without a helper');
});

test('state is kept per repository and environment, and throttles for 15 minutes', () => {
	const file = path.join(root, 'state', 'usage-sync.json');
	const now = Date.parse('2026-12-26T12:00:00Z');
	const state: SyncState = { repository: 'o/r', environmentId: 'e', lastRunAt: new Date(now).toISOString(), uploaded: { '2026-12': 'h' }, kept: { '2026-12': ['a'] } };
	assert.equal(isSyncThrottled(readSyncState('o/r', 'e', file), now), false);
	writeSyncState(state, file);
	assert.deepEqual(readSyncState('o/r', 'e', file), state);
	assert.deepEqual(readSyncState('o/other', 'e', file).uploaded, {});
	assert.deepEqual(readSyncState('o/r', 'other', file).uploaded, {});
	assert.equal(isSyncThrottled(state, now + SYNC_INTERVAL_MS - 1), true);
	assert.equal(isSyncThrottled(state, now + SYNC_INTERVAL_MS), false);
	assert.equal(isSyncThrottled(state, now - 1), false, 'a clock that was set back does not block syncing');
	fs.writeFileSync(file, JSON.stringify({ ...state, uploaded: { '2026-12': 'h', '../../../user/repos?x=': 'h', '2026-13': 'h', '2026-11': 1 }, kept: { '2026-12': ['a'], '../x': [], '2026-11': 'a' } }));
	assert.deepEqual(readSyncState('o/r', 'e', file), state, 'only real months can reach a request URL');
	fs.writeFileSync(file, '{');
	assert.deepEqual(readSyncState('o/r', 'e', file).uploaded, {});
});

test('a sub-agent transcript without turns gets no interactions from the day split', () => {
	const data = (interactions: number): SessionData => ({
		file: path.join(home, '.claude', 'projects', 'p', SESSION, 'subagents', 'agent-1.jsonl'),
		tokens: 100, actualTokens: 100, thinkingTokens: 0, interactions, copilotNanoAiu: 0, editorSource: 'Claude Code',
		modelUsage: { m: { inputTokens: 80, outputTokens: 20, sessions: 1 } }, lastModified: new Date(0),
		dailyFractions: { '2026-12-01': 0.5, '2026-12-02': 0.5 },
	});
	const totals = (rows: UsageSyncRow[]): number[] => [rows.length, rows.reduce((sum, row) => sum + row.interactions, 0), rows.reduce((sum, row) => sum + row.tokens, 0)];
	assert.deepEqual(totals(sessionUsageRows(data(0), undefined, home)), [2, 0, 100]);
	assert.deepEqual(totals(sessionUsageRows(data(4), undefined, home)), [2, 4, 100]);
	assert.deepEqual(totals(sessionUsageRows(data(3), undefined, home)), [2, 3, 100], 'rounding adds no turn');
	assert.deepEqual(totals(sessionUsageRows(data(1), undefined, home)), [2, 1, 100]);
});

test('a session gets its title, last activity and parent, and the title can be left out', () => {
	const file = path.join(home, '.claude', 'projects', 'p', SESSION, 'subagents', 'agent-1.jsonl');
	const data: SessionData = {
		file, tokens: 100, actualTokens: 100, thinkingTokens: 0, interactions: 0, copilotNanoAiu: 0, editorSource: 'Claude Code',
		modelUsage: { m: { inputTokens: 80, outputTokens: 20, sessions: 1 } }, lastModified: new Date(0),
		dailyFractions: { '2026-12-01': 0.5, '2026-12-02': 0.5 }, syncDetails: { title: 'Repair\nlogin', lastActivity: '2026-12-02T01:00:00.000Z' },
	};
	const parent = syncSessionId(path.join(home, '.claude', 'projects', 'p', `${SESSION}.jsonl`), home);
	const details = (withTitle: boolean): unknown[] => sessionUsageRows(data, undefined, home, withTitle).map(row => [row.day, row.title, row.lastActivity, row.parent]);
	assert.deepEqual(details(true), [['2026-12-01', undefined, undefined, undefined], ['2026-12-02', 'Repair login', '2026-12-02T01:00:00.000Z', parent]]);
	assert.deepEqual(details(false)[1], ['2026-12-02', undefined, '2026-12-02T01:00:00.000Z', parent]);
	assert.deepEqual(['', '1', ' OFF ', '0', 'false', 'no'].map(value => syncTitlesEnabled({ AI_ENGINEERING_FLUENCY_SYNC_TITLES: value })), [true, true, false, false, false, false]);
});

test('a day with only a billed charge is kept, so the cost adds up to the session total', () => {
	const day = { thinkingTokens: 0, interactions: 0, modelUsage: {} };
	const rows = sessionUsageRows({
		file: path.join(home, 'x', `${SESSION}.jsonl`),
		tokens: 100, actualTokens: 100, thinkingTokens: 0, interactions: 1, copilotNanoAiu: 5e11, editorSource: 'Copilot CLI',
		modelUsage: { m: { inputTokens: 80, outputTokens: 20, sessions: 1 } }, lastModified: new Date(0),
		dailyFractions: { '2026-12-01': 1 },
		dailyRollups: {
			'2026-12-01': { ...day, tokens: 100, actualTokens: 100, interactions: 1, copilotExactCostDollars: 3 },
			'2026-12-02': { ...day, tokens: 0, actualTokens: 0, copilotExactCostDollars: 2 },
			'2026-12-03': { ...day, tokens: 0, actualTokens: 0, copilotExactCostDollars: 0 },
		},
	}, undefined, home);
	assert.deepEqual(rows.map(row => [row.day, row.tokens, row.costUsd]), [['2026-12-01', 100, 3], ['2026-12-02', 0, 2]]);
});

test('a session that was billed without any tokens is collected, an empty one is not', async () => {
	const session = (file: string, copilotNanoAiu: number): SessionData => ({
		file, copilotNanoAiu, tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 0, editorSource: 'Copilot CLI',
		modelUsage: {}, lastModified: new Date(0), dailyFractions: { '2026-12-01': 1 },
	});
	const { rows } = await collectUsageRows([path.join(root, 'billed.jsonl'), path.join(root, 'empty.jsonl')], async file => ({ data: session(file, file.includes('billed') ? 5e11 : 0) }));
	assert.deepEqual(rows.map(row => [row.day, row.tokens, row.interactions, row.costUsd]), [['2026-12-01', 0, 0, 5]]);
});

test('days add up to the tokens and models of the session', () => {
	const third = 1 / 3;
	const totals = (inputTokens: number, outputTokens: number, cachedReadTokens: number, interactions = 3): number[] => {
		const tokens = inputTokens + outputTokens;
		const rows = sessionUsageRows({
			file: path.join(home, 'x.jsonl'), copilotNanoAiu: 0, tokens, actualTokens: tokens, thinkingTokens: 0, interactions, editorSource: 'Copilot CLI',
			modelUsage: { m: { inputTokens, outputTokens, cachedReadTokens, sessions: 1 } }, lastModified: new Date(0),
			dailyFractions: { '2026-12-01': third, '2026-12-02': third, '2026-12-03': third },
		}, undefined, home);
		const sum = (pick: (row: UsageSyncRow) => number): number => rows.reduce((total, row) => total + pick(row), 0);
		return [sum(row => row.tokens), sum(row => row.models.m.inputTokens), sum(row => row.models.m.outputTokens), sum(row => row.models.m.cachedReadTokens ?? 0)];
	};
	assert.deepEqual(totals(80, 20, 50), [100, 80, 20, 50]);
	assert.deepEqual(totals(99, 1, 1), [100, 99, 1, 1], 'a model count that rounds to 0 on every day');
	assert.deepEqual(totals(1, 0, 1), [1, 1, 0, 1], 'a session total that does');
	assert.deepEqual(totals(1, 0, 1, 0), [1, 1, 0, 1], 'also without turns, when days with nothing are left out');
});

test('the estimated cost covers every uploaded token, and an exact charge is kept', () => {
	const third = 1 / 3;
	const cost = (dailyFractions: Record<string, number>, copilotNanoAiu = 0): number => sessionUsageRows({
		file: path.join(home, 'x.jsonl'), copilotNanoAiu, tokens: 100, actualTokens: 100, thinkingTokens: 0, interactions: 3, editorSource: 'Claude Code',
		modelUsage: { 'claude-sonnet-4.5': { inputTokens: 99, outputTokens: 1, sessions: 1 } }, lastModified: new Date(0), dailyFractions,
	}, undefined, home).reduce((sum, row) => sum + row.costUsd, 0);
	const days = { '2026-12-01': third, '2026-12-02': third, '2026-12-03': third };
	const oneDay = cost({ '2026-12-01': 1 });
	assert.ok(oneDay > 0);
	// Each day's cost is rounded to a millionth of a dollar; one output token costs several.
	assert.ok(Math.abs(cost(days) - oneDay) < 2e-6, `${cost(days)} is not ${oneDay}`);
	assert.ok(Math.abs(cost(days, 6e11) - 6) < 2e-6);
});

test('no day gets more cached tokens than input, so splitting a session does not change its cost', () => {
	const split = (dailyFractions: Record<string, number>, usage: { cachedReadTokens?: number; cacheCreationTokens?: number; cacheCreation1hTokens?: number }): UsageSyncRow[] => sessionUsageRows({
		file: path.join(home, 'x.jsonl'), copilotNanoAiu: 0, tokens: 2, actualTokens: 2, thinkingTokens: 0, interactions: 3, editorSource: 'Claude Code',
		modelUsage: { 'claude-sonnet-4.5': { inputTokens: 2, outputTokens: 0, sessions: 1, ...usage } }, lastModified: new Date(0), dailyFractions,
	}, undefined, home);
	const cost = (rows: UsageSyncRow[]): number => rows.reduce((sum, row) => sum + row.costUsd, 0);
	for (const usage of [{ cachedReadTokens: 1 }, { cacheCreationTokens: 1 }, { cacheCreationTokens: 1, cacheCreation1hTokens: 1 }, { cachedReadTokens: 1, cacheCreationTokens: 1 }]) {
		const rows = split({ '2026-12-01': 0.26, '2026-12-02': 0.26, '2026-12-03': 0.48 }, usage);
		const models = rows.map(row => row.models['claude-sonnet-4.5']);
		assert.equal(models.reduce((sum, model) => sum + model.inputTokens, 0), 2);
		assert.ok(models.every(model => (model.cachedReadTokens ?? 0) + (model.cacheCreationTokens ?? 0) <= model.inputTokens), JSON.stringify(models));
		// Every row rounds its cost to a millionth of a dollar.
		assert.ok(Math.abs(cost(rows) - cost(split({ '2026-12-01': 1 }, usage))) <= 2e-6, JSON.stringify(usage));
	}
	// Here the rounded days already add up to the session, but the first has 2 cached tokens and 1 input.
	const days = sessionUsageRows({
		file: path.join(home, 'x.jsonl'), copilotNanoAiu: 0, tokens: 4, actualTokens: 4, thinkingTokens: 0, interactions: 3, editorSource: 'Claude Code',
		modelUsage: { m: { inputTokens: 4, outputTokens: 0, cachedReadTokens: 2, cacheCreationTokens: 2, sessions: 1 } }, lastModified: new Date(0),
		dailyFractions: { '2026-12-01': 0.3, '2026-12-02': 0.3, '2026-12-03': 0.2, '2026-12-04': 0.2 },
	}, undefined, home).map(row => row.models.m);
	assert.ok(days.every(day => (day.cachedReadTokens ?? 0) + (day.cacheCreationTokens ?? 0) <= day.inputTokens), JSON.stringify(days));
	assert.equal(days.reduce((sum, day) => sum + day.inputTokens, 0), 4);

	const inconsistent = split({ '2026-12-01': 1 / 3, '2026-12-02': 1 / 3, '2026-12-03': 1 / 3 }, { cachedReadTokens: 5 });
	assert.deepEqual(inconsistent.map(row => row.models['claude-sonnet-4.5'].inputTokens), [1, 1, 1], 'more cache than input is left alone');
});

test('a day with only a model count is kept, a day with nothing is not', () => {
	const rows = sessionUsageRows({
		file: path.join(home, 'x.jsonl'), copilotNanoAiu: 0, tokens: 2, actualTokens: 2, thinkingTokens: 0, interactions: 0, editorSource: 'Claude Code',
		modelUsage: { 'claude-sonnet-4.5': { inputTokens: 2, outputTokens: 0, cachedReadTokens: 1, sessions: 1 } }, lastModified: new Date(0),
		dailyFractions: { '2026-12-01': 0.26, '2026-12-02': 0.26, '2026-12-03': 0.48, '2026-12-04': 1e-9 },
	}, undefined, home);
	const models = rows.map(row => row.models['claude-sonnet-4.5']);
	assert.equal(models.reduce((sum, model) => sum + model.inputTokens, 0), 2);
	assert.equal(models.reduce((sum, model) => sum + (model.cachedReadTokens ?? 0), 0), 1);
	assert.equal(rows.some(row => row.day === '2026-12-04'), false);
});

test('files that cannot be read are counted; empty and deleted ones are not', async () => {
	const file = (name: string, text: string): string => { const target = path.join(root, name); fs.writeFileSync(target, text); return target; };
	const files = [file('damaged.jsonl', 'x'), file('throws.jsonl', 'x'), file('blank.jsonl', ''), path.join(root, 'deleted.jsonl')];
	assert.deepEqual(await collectUsageRows(files, async name => { if (name.includes('throws')) { throw new Error('unreadable'); } return null; }), { rows: [], unreadable: 2 });
});

/** An in-memory repository that answers like the contents API. */
function fakeGithub(options: { visibility?: string; failPutFor?: string } = {}) {
	const files = new Map<string, { text: string; sha: string }>();
	const log: string[] = [];
	let version = 0;
	const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
	const fetchFn = (async (url: string, init: RequestInit) => {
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

// ── The built CLI, end to end ────────────────────────────────────────────────

const home = path.join(root, 'home');
const remote = path.join(root, 'remote');
const preload = path.join(root, 'fake-github.cjs');

before(() => {
	const project = path.join(home, '.claude', 'projects', '-workspaces-private-client');
	fs.mkdirSync(project, { recursive: true });
	fs.mkdirSync(remote);
	const workspace = path.join(root, 'workspace');
	fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
	fs.writeFileSync(path.join(workspace, '.git', 'config'), `[remote "origin"]\n\turl = https://user:${REMOTE_PASSWORD}@github.com/acme/widget.git\n`);
	const base = { sessionId: SESSION, cwd: workspace, version: '2.0.0', gitBranch: 'main' };
	fs.writeFileSync(path.join(project, `${SESSION}.jsonl`), [
		{ ...base, type: 'user', uuid: 'u1', timestamp: '2026-12-01T12:00:00.000Z', message: { role: 'user', content: PROMPT } },
		{ type: 'ai-title', sessionId: SESSION, aiTitle: 'Login repair' },
		{ ...base, type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-01T12:00:05.000Z', requestId: 'r1', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
	].map(line => JSON.stringify(line)).join('\n') + '\n');
	// Keeps the repository in a folder, so every child process sees the same one.
	fs.writeFileSync(preload, `
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const dir = process.env.FAKE_REMOTE;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = async (url, init) => {
	fs.appendFileSync(path.join(dir, 'log'), init.method + ' ' + url + ' ' + init.headers.Authorization + '\\n');
	if (process.env.FAKE_STATUS) { return new Response(init.headers.Authorization, { status: Number(process.env.FAKE_STATUS) }); }
	const sha = content => crypto.createHash('sha1').update(content).digest('hex');
	const stored = fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => ({ path: name.replace(/_/g, '/'), type: 'blob', content: fs.readFileSync(path.join(dir, name)) }));
	if (url.includes('/git/trees/')) { return json({ truncated: false, tree: stored.map(({ path, type, content }) => ({ path, type, sha: sha(content) })) }); }
	if (url.includes('/git/blobs/')) { return json({ encoding: 'base64', content: stored.find(({ content }) => url.endsWith(sha(content))).content.toString('base64') }); }
	const file = url.split('/contents/')[1];
	if (!file) { return json({ private: true, visibility: 'private' }); }
	const target = path.join(dir, file.replace(/\\//g, '_'));
	if (init.method === 'GET') {
		if (!fs.existsSync(target)) { return json({}, 404); }
		const content = fs.readFileSync(target);
		return json({ type: 'file', sha: crypto.createHash('sha1').update(content).digest('hex'), encoding: 'base64', content: content.toString('base64') });
	}
	fs.writeFileSync(target, Buffer.from(JSON.parse(init.body).content, 'base64'));
	return json({});
};
`);
});

function runCli(args: string[], extra: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; output: string }> {
	const child = spawn(process.execPath, ['--require', preload, CLI_PATH, '--no-wsl', 'sync', ...args], {
		cwd: root,
		env: {
			PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
			HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
			// The detached process needs the fake too.
			NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, NO_COLOR: '1', FAKE_REMOTE: remote,
			AI_ENGINEERING_FLUENCY_SYNC_REPO: 'octo/usage', AI_ENGINEERING_FLUENCY_SYNC_TOKEN: TOKEN, AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT: 'Test box',
			...extra,
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let output = '';
	child.stdout.on('data', chunk => { output += chunk; });
	child.stderr.on('data', chunk => { output += chunk; });
	return new Promise((resolve, reject) => { child.on('error', reject); child.on('close', code => resolve({ code, output })); });
}

function uploadedFiles(): string[] { return fs.readdirSync(remote).filter(name => name.endsWith('.json')); }

function homeFilesWithToken(dir: string = home): string[] {
	return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter(entry => entry.isFile())
		.map(entry => path.join(entry.parentPath, entry.name))
		.filter(file => fs.readFileSync(file, 'utf8').includes(TOKEN));
}

test('sync uploads usage without prompts, paths or credentials, then throttles', async () => {
	const first = await runCli([]);
	assert.equal(first.code, 0, first.output);
	assert.match(first.output, /Synced 2026-12 to octo\/usage as "Test box"/);
	const [name] = uploadedFiles();
	assert.match(name, /^usage_v1_test-box-[0-9a-f]{8}_2026-12\.json$/);
	const text = fs.readFileSync(path.join(remote, name), 'utf8');
	const [row] = parseUsageSyncFile(text).rows;
	assert.deepEqual([row.day, row.editor, row.repository, row.interactions, row.tokens], ['2026-12-01', 'Claude Code', 'github.com/acme/widget', 1, 1200]);
	assert.ok(row.costUsd > 0);
	assert.deepEqual([row.title, row.lastActivity], ['Login repair', '2026-12-01T12:00:05.000Z']);
	assert.deepEqual(row.models, { 'claude-sonnet-4.5': { inputTokens: 1000, outputTokens: 200 } });
	for (const secret of [TOKEN, REMOTE_PASSWORD, 'SENTINEL', 'private-client', 'workspace', SESSION, 'done']) {
		assert.ok(!text.includes(secret), `the upload holds ${secret}`);
	}
	assert.deepEqual(homeFilesWithToken(), []);

	assert.match((await runCli([])).output, /last attempt was less than 15 minutes ago/);
	assert.match((await runCli(['--now'])).output, /Nothing new to sync/);
	assert.deepEqual(await runCli(['--quiet']), { code: 0, output: '' });
});

test('failures are printed with exit code 1, but --quiet stays silent and exits 0; the token never shows', async () => {
	const failing: NodeJS.ProcessEnv = { AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT: 'Failing box', FAKE_STATUS: '401' };
	const cases: Array<[NodeJS.ProcessEnv, RegExp]> = [
		[failing, /did not accept the credential/],
		[{ AI_ENGINEERING_FLUENCY_SYNC_REPO: '' }, /Sync is off/],
		[{ AI_ENGINEERING_FLUENCY_SYNC_REPO: 'nope' }, /<owner>\/<repository>/],
	];
	for (const [env, message] of cases) {
		const loud = await runCli(['--now'], env);
		assert.equal(loud.code, 1);
		assert.match(loud.output, message);
		assert.ok(!loud.output.includes(TOKEN));
		assert.deepEqual(await runCli(['--now', '--quiet'], env), { code: 0, output: '' });
	}
	// The failed runs count as attempts, and must not be reported as a sync.
	const throttled = await runCli([], failing);
	assert.match(throttled.output, /^Skipped: the last attempt/);
	assert.doesNotMatch(throttled.output, /synced/i);
});

test('only the run that holds the lock creates the installation ID, so parallel first runs share one', async () => {
	const unnamed = { AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT: '' };
	const dir = path.join(home, '.ai-engineering-fluency');
	const idFile = path.join(dir, 'usage-sync-id');
	const lock = path.join(dir, 'usage-sync.lock');
	fs.mkdirSync(dir, { recursive: true });
	// Another first run has the lock and is halfway through writing its ID.
	fs.writeFileSync(idFile, '');
	fs.writeFileSync(lock, String(process.pid));
	assert.match((await runCli([], unnamed)).output, /Another sync is running/);
	assert.equal(fs.readFileSync(idFile, 'utf8'), '');
	fs.rmSync(lock);
	fs.rmSync(idFile);

	const known = new Set(uploadedFiles());
	const runs = await Promise.all([1, 2, 3].map(() => runCli(['--now'], unnamed)));
	assert.ok(runs.some(run => run.output.includes('Synced 2026-12')), runs.map(run => run.output).join());
	assert.equal(uploadedFiles().filter(name => !known.has(name)).length, 1, 'one environment');
});

test('--detach returns at once and the upload still happens', async () => {
	const before = uploadedFiles().length;
	assert.deepEqual(await runCli(['--now', '--quiet', '--detach'], { AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT: 'Detached box' }), { code: 0, output: '' });
	const lock = path.join(home, '.ai-engineering-fluency', 'usage-sync.lock');
	const deadline = Date.now() + 30_000;
	while ((uploadedFiles().length === before || fs.existsSync(lock)) && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 100)); }
	assert.equal(uploadedFiles().length, before + 1);
});

test('report shows other environments beside this machine, counts it once, and works offline', async () => {
	const vm = path.join(remote, 'usage_v1_vm-1_2026-12.json');
	const rows = [{ ...usageRow('remote1', '2026-12-02', 5000), title: 'Remote work', repository: 'github.com/acme/widget', lastActivity: '2026-12-02T10:00:00.000Z' }];
	fs.writeFileSync(vm, serializeUsageSyncFile({ version: 1, environment: { id: 'vm-1', name: 'Remote VM', type: 'container' }, month: '2026-12', updatedAt: '2026-12-02T10:00:00.000Z', rows }));
	const days = String(Math.ceil((Date.now() - Date.parse('2026-12-01T00:00:00Z')) / 86_400_000) + 2);
	const before = fs.readFileSync(path.join(remote, 'log'), 'utf8').length;
	try {
		await runCli(['--now']);
		const online = await runCli(['report', '--json', '--days', days]);
		assert.equal(online.code, 0, online.output);
		const report = JSON.parse(online.output);
		// The other tests uploaded this session under other names too; it still counts once.
		assert.deepEqual([report.total.sessions, report.total.tokens], [2, 6200]);
		assert.deepEqual(report.sessions.map((s: { environment: string; title: string; thisMachine: boolean }) => [s.environment, s.title, s.thisMachine]), [['Remote VM', 'Remote work', false], ['Test box', 'Login repair', true]]);
		assert.deepEqual(report.repositories.map((r: { repository: string; sessions: number }) => [r.repository, r.sessions]), [['github.com/acme/widget', 2]]);

		const requests = fs.readFileSync(path.join(remote, 'log'), 'utf8').slice(before);
		assert.equal((requests.match(/\/git\/trees\//g) ?? []).length, 1);
		const offline = await runCli(['report', '--days', days], { FAKE_STATUS: '500' });
		assert.equal(offline.code, 0, offline.output);
		assert.match(offline.output, /Other environments are shown as of .*HTTP 500/);
		assert.match(offline.output, /Remote VM\s+Remote work\s+github\.com\/acme\/widget/);
		assert.match(offline.output, /Test box \(this machine\)/);
		assert.deepEqual(homeFilesWithToken(), []);
	} finally {
		fs.rmSync(vm);
	}
});

test('report needs a repository and valid options, and never writes to the repository', async () => {
	const cases: Array<[string[], NodeJS.ProcessEnv, RegExp]> = [
		[['report'], { AI_ENGINEERING_FLUENCY_SYNC_REPO: '' }, /Sync is off/],
		[['report', '--days', '0'], {}, /Invalid --days/],
		[['report', '--limit', 'x'], {}, /Invalid --limit/],
		// Another repository than the stored copy, so there is nothing to fall back to.
		[['report'], { AI_ENGINEERING_FLUENCY_SYNC_REPO: 'octo/other', FAKE_STATUS: '401' }, /did not accept the credential/],
	];
	const writes = (): number => (fs.readFileSync(path.join(remote, 'log'), 'utf8').match(/^PUT /gm) ?? []).length;
	const before = writes();
	const results = await Promise.all(cases.map(([args, env]) => runCli(args, env)));
	results.forEach(({ code, output }, i) => {
		assert.equal(code, 1);
		assert.match(output, cases[i][2]);
		assert.ok(!output.includes(TOKEN));
	});
	assert.equal(writes(), before);
});

test('without a credential the stored copy is used, and without either it is an error', async () => {
	const copyPath = path.join(root, 'copy', 'usage-sync-remote.json');
	const load = (getToken: () => string | undefined) => loadSyncedUsage({
		repository: 'o/r', copyPath, getToken,
		github: { fetchFn: (async () => new Response(JSON.stringify({ truncated: false, tree: [] }))) as unknown as typeof fetch },
	});
	await assert.rejects(load(() => undefined), /no usable GitHub credential/);
	assert.deepEqual((await load(() => TOKEN)).warnings, []);
	assert.match((await load(() => undefined)).warnings.join(), /shown as of .*no usable GitHub credential/);
	assert.ok(!fs.readFileSync(copyPath, 'utf8').includes(TOKEN));
});
