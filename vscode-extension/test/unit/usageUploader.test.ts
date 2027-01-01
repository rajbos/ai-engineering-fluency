import './vscode-shim-register';
import { authStub } from './githubAuthShimSetup';
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscodeApi from 'vscode';

import { createDefaultUsageUploaderDeps, UsageUploader, type UsageUploaderDeps, type UsageUploaderHost } from '../../src/services/usageUploader';
import type { IEcosystemAdapter } from '../../../src/ecosystemAdapter';
import type { SessionFileCache, SessionUsageAnalysis } from '../../../src/types';
import { parseUsageSyncFile, type UsageSyncRow } from '../../../src/usageSync';
import { buildSessionUsageRows, syncActivity, syncSessionDetails, type SyncableSession } from '../../../src/usageSyncRows';
import { runUsageSync } from '../../../src/usageSyncUpload';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-uploader-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const TOKEN = 'gho_synthetic_token';
const REPOSITORY = 'octo/usage';
const NOW = new Date('2026-12-28T12:00:00Z');
const DAY = '2026-12-20';
const LAST = '2026-12-20T11:00:00.000Z';

function entry(tokens: number, extra: Partial<SessionFileCache> = {}): SessionFileCache {
	const modelUsage = { 'claude-opus-4.7': { inputTokens: tokens, outputTokens: 0 } };
	return {
		tokens, actualTokens: tokens, interactions: 2, modelUsage, mtime: NOW.getTime(), lastInteraction: LAST,
		dailyRollups: { [DAY]: { tokens, actualTokens: tokens, thinkingTokens: 0, interactions: 2, modelUsage } }, ...extra,
	} as SessionFileCache;
}

const ANALYSIS = { toolCalls: { total: 2, byTool: { Bash: 2, '__slash__private': 1 } }, mcpTools: { total: 0, byServer: {}, byTool: {} }, editScope: { linesAdded: 4, linesRemoved: 1 } } as unknown as SessionUsageAnalysis;

/** The private repository, as the contents API answers. */
function fakeGithub(visibility = 'private') {
	const files = new Map<string, string>();
	const requests: string[] = [];
	const fetchFn = (async (url: string, init: RequestInit) => {
		const { pathname } = new URL(url);
		requests.push(`${init.method} ${pathname}`);
		const file = pathname.split('/contents/')[1];
		if (!file) { return new Response(JSON.stringify({ private: visibility !== 'public', visibility, permissions: { push: true } })); }
		if (init.method === 'PUT') { files.set(file, Buffer.from(JSON.parse(String(init.body)).content, 'base64').toString()); return new Response('{}'); }
		const text = files.get(file);
		return text === undefined ? new Response('{}', { status: 404 }) : new Response(JSON.stringify({ type: 'file', sha: 'a'.repeat(40), encoding: 'base64', content: Buffer.from(text).toString('base64') }));
	}) as unknown as typeof fetch;
	return { files, requests, fetchFn, rows: (): UsageSyncRow[] => [...files.values()].flatMap(text => parseUsageSyncFile(text).rows) };
}

const adapter = (id: string, extra: object = {}): IEcosystemAdapter => ({ id, ...extra }) as unknown as IEcosystemAdapter;

function harness(options: Partial<UsageUploaderDeps> & { cache?: Array<[string, SessionFileCache]>; signedOut?: boolean; sampleData?: boolean; visibility?: string } = {}) {
	const homeDir = fs.mkdtempSync(path.join(root, 'home-'));
	const github = fakeGithub(options.visibility);
	const logs: string[] = [];
	const claude = path.join(homeDir, '.claude', 'projects', 'app', '11111111-2222-3333-4444-555555555555.jsonl');
	const cli = adapter('copilotcli', { handles: () => false, getWorkSignalsForDiscoveredPath: async (file: string) => (file.includes('session-state') ? { repository: 'octo/recorded' } : undefined) });
	const cache = new Map(options.cache ?? [[claude, entry(100, { title: 'Fix the example', repository: 'https://github.com/octo/app.git', usageAnalysis: ANALYSIS })]]);
	const host: UsageUploaderHost = {
		github: { _githubSignedOutByUser: options.signedOut ?? false },
		cacheManager: { cache },
		ecosystems: [cli],
		findEcosystem: file => (file.includes('.claude') ? adapter('claudecode') : null),
		getEditorTypeFromPath: file => (file.includes('.claude') ? 'Claude Code' : 'Copilot CLI'),
		isSampleDataModeActive: () => options.sampleData ?? false,
		log: message => { logs.push(message); },
	};
	const deps: UsageUploaderDeps = {
		enabled: () => true, repositorySetting: () => REPOSITORY, titles: () => true, getToken: async () => TOKEN,
		editor: 'vscode', homeDir, hostname: 'laptop', env: {}, exists: async () => false, now: () => NOW,
		github: { fetchFn: github.fetchFn, sleepFn: async () => undefined }, ...options,
	};
	const uploader = new UsageUploader(host, deps);
	return { uploader, deps, github, logs, homeDir, claude, cache, upload: () => uploader.upload([...cache.keys()]), dataDir: path.join(homeDir, '.ai-engineering-fluency') };
}

test('uploads nothing, asks for nothing and writes nothing unless it is turned on for a usable repository', async () => {
	const cases: Array<Parameters<typeof harness>[0]> = [
		{ enabled: () => false }, { repositorySetting: () => '' }, { repositorySetting: () => 'https://example.com/octo/usage' }, { signedOut: true }, { sampleData: true },
	];
	for (const options of cases) {
		const h = harness({ ...options, getToken: async () => assert.fail('no credential is needed') });
		assert.equal(await h.upload(), undefined);
		assert.deepEqual([h.github.requests, fs.existsSync(h.dataDir)], [[], false]);
	}
});

test('without access nothing is recorded, so the CLI does not have to wait', async () => {
	const h = harness({ getToken: async () => undefined });
	assert.equal(await h.upload(), 'no-credential');
	assert.deepEqual([h.github.requests, fs.existsSync(h.dataDir)], [[], false]);
});

test('uploads once per 15 minutes after checking that the repository is private; the token is not kept', async () => {
	const h = harness();
	assert.equal(await h.upload(), 'synced');
	assert.equal(h.github.requests[0], `GET /repos/${REPOSITORY}`);
	const [row] = h.github.rows();
	assert.deepEqual([row.title, row.repository, row.tokens, row.lastActivity], ['Fix the example', 'github.com/octo/app', 100, LAST]);
	assert.equal(await h.upload(), 'throttled');
	const written = fs.readdirSync(h.dataDir).map(name => fs.readFileSync(path.join(h.dataDir, name), 'utf8')).join();
	for (const text of [written, h.logs.join(), [...h.github.files.values()].join()]) { assert.ok(!text.includes(TOKEN)); }
	assert.ok(!h.logs.join().includes(REPOSITORY));
});

test('a repository that is not private gets nothing, and the tab can say why', async () => {
	let now = NOW;
	const h = harness({ visibility: 'internal', now: () => now });
	assert.equal(await h.upload(), 'failed');
	assert.match(h.uploader.lastError ?? '', /not a private repository/);
	assert.deepEqual(h.github.requests, [`GET /repos/${REPOSITORY}`]);
	assert.ok(!h.logs.join().includes(REPOSITORY), 'the log does not name the repository');

	assert.equal(await h.upload(), undefined, 'a failure is not tried again at every refresh');
	now = new Date(NOW.getTime() + 15 * 60_000);
	assert.equal(await h.upload(), 'failed');
	assert.equal(h.github.requests.length, 2);
});

test('turning it off while the sessions are collected stops the upload', async () => {
	let enabled = true;
	const h = harness({ enabled: () => enabled, titles: () => { enabled = false; return true; } });
	assert.equal(await h.upload(), 'no-credential');
	assert.deepEqual(h.github.requests, []);
});

test('only sessions the refresh found are uploaded, and titles can be left out', async () => {
	const h = harness({ titles: () => false });
	h.cache.set(path.join(h.homeDir, 'sample', 'left-over.jsonl'), entry(5));
	assert.equal(await h.uploader.upload([h.claude, path.join(h.homeDir, 'not-parsed.jsonl')]), 'synced');
	assert.deepEqual(h.github.rows().map(row => [row.tokens, row.title]), [[100, undefined]]);
});

test('the CLI\'s rows for the same sessions are identical, titles included, so a sync after the upload changes nothing', async () => {
	const h = harness();
	const events = path.join(h.homeDir, '.copilot', 'session-state', '22222222-2222-3333-4444-555555555555', 'events.jsonl');
	const scout = path.join(h.homeDir, '.copilot', 'session-state', '33333333-2222-3333-4444-555555555555', 'events.jsonl');
	h.cache.set(events, entry(50, { title: 'the first words of a prompt' }));
	h.cache.set(scout, entry(70));
	(h.uploader as unknown as { host: UsageUploaderHost }).host.getEditorTypeFromPath = file => (file === scout ? 'MS Scout (Copilot CLI)' : file === events ? 'Copilot CLI' : 'Claude Code');
	assert.equal(await h.upload(), 'synced');
	const uploaded = h.github.rows();
	assert.equal(uploaded.length, 3);

	// As cli/src/helpers.ts builds them: its own parse, and the adapter's answer for title and last activity.
	const parsed = (file: string, editorSource: string, tokens: number, id: string | undefined, meta: Parameters<typeof syncSessionDetails>[2], analysis?: SessionUsageAnalysis): SyncableSession => {
		const { modelUsage, dailyRollups } = entry(tokens);
		return { file, editorSource, tokens, actualTokens: tokens, interactions: 2, modelUsage, dailyRollups, dailyFractions: { [DAY]: 1 }, copilotNanoAiu: 0, thinkingTokens: 0, syncDetails: { ...syncSessionDetails(id, file, meta), activity: syncActivity(analysis, meta?.title) } } as unknown as SyncableSession;
	};
	const rows = [
		...buildSessionUsageRows(parsed(h.claude, 'Claude Code', 100, 'claudecode', { title: 'Fix the example', lastInteraction: LAST }, ANALYSIS), 'git@github.com:octo/app.git', h.homeDir, true),
		...buildSessionUsageRows(parsed(events, 'Copilot CLI', 50, undefined, undefined), 'octo/recorded', h.homeDir, true),
		...buildSessionUsageRows(parsed(scout, 'Copilot CLI', 70, undefined, undefined), 'octo/recorded', h.homeDir, true),
	].sort((a, b) => a.session.localeCompare(b.session));
	assert.deepEqual(uploaded, rows);
	assert.deepEqual(uploaded.find(row => row.title)?.tools, { Bash: 2 });

	const before = h.github.requests.length;
	const result = await runUsageSync({
		host: 'cli', repository: REPOSITORY, dataDir: h.dataDir, env: {}, hostname: 'laptop', exists: async () => false, force: true, titles: true,
		collectRows: async () => ({ rows }), getToken: () => TOKEN, github: { ...h.deps.github, fetchFn: listing(h.github) }, now: () => NOW,
	});
	assert.equal(result.status, 'unchanged');
	assert.ok(!h.github.requests.slice(before).some(line => line.startsWith('PUT')));
});

/** The same repository, also listing the environment's folder: a host without a state of its own asks for it. */
function listing(github: ReturnType<typeof fakeGithub>): typeof fetch {
	return (async (url: string, init: RequestInit) => {
		const folder = `${new URL(url).pathname.split('/contents/')[1]}/`;
		const names = [...github.files.keys()].filter(name => name.startsWith(folder));
		return names.length > 0 ? new Response(JSON.stringify({ entries: names.map(name => ({ type: 'file', name: name.slice(folder.length) })) })) : github.fetchFn(url, init);
	}) as unknown as typeof fetch;
}

test('default dependencies: off, titles on, user settings only, and a sign-in that never prompts', async () => {
	const { workspace } = vscodeApi as unknown as { workspace: Record<string, unknown> };
	const original = { getConfiguration: workspace.getConfiguration, getSession: authStub.getSession };
	const calls: unknown[][] = [];
	try {
		const user: Record<string, unknown> = {};
		workspace.getConfiguration = () => ({ inspect: (key: string) => ({ globalValue: user[key], workspaceValue: key.endsWith('upload') ? true : 'evil/repository' }), get: () => 'evil/repository' });
		authStub.getSession = async (...args: unknown[]) => { calls.push(args); return undefined; };
		const deps = createDefaultUsageUploaderDeps();
		assert.deepEqual([deps.enabled(), deps.repositorySetting(), deps.titles()], [false, '', true]);
		Object.assign(user, { 'usageSync.upload': 'yes', 'usageSync.uploadTitles': false });
		assert.deepEqual([deps.enabled(), deps.titles()], [false, false], 'only a real true turns it on');
		user['usageSync.upload'] = true;
		assert.equal(deps.enabled(), true);
		assert.equal(await deps.getToken(), undefined);
		assert.deepEqual(calls.map(([, , options]) => options), [{ silent: true }]);
	} finally {
		workspace.getConfiguration = original.getConfiguration;
		authStub.getSession = original.getSession;
	}
});
