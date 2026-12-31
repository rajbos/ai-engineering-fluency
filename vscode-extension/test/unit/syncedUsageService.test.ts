import './vscode-shim-register';
import { authStub } from './githubAuthShimSetup';
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { localUsageRows } from '../../src/services/localUsageRows';
import { SYNCED_USAGE_SCOPES } from '../../src/services/usageSyncAccess';
import { createDefaultSyncedUsageDeps, SyncedUsageService, type SyncedUsageDeps, type SyncedUsageServiceHost } from '../../src/services/syncedUsageService';
import type { SyncedUsageView } from '../../src/syncedUsageView';
import type { IEcosystemAdapter } from '../../../src/ecosystemAdapter';
import type { SessionFileCache } from '../../../src/types';
import { serializeUsageSyncFile, sha256Hex, syncEnvironmentId, syncSessionId, type UsageSyncEnvironment, type UsageSyncRow } from '../../../src/usageSync';
import * as vscodeApi from 'vscode';
import type * as vscode from 'vscode';
import { createDefaultSyncedUsageSetupDeps } from '../../src/services/syncedUsageSetup';

const HOME = path.join(path.sep, 'home', 'dev');
const DATA_DIR = path.join(HOME, '.ai-engineering-fluency');
const STORAGE = path.join(path.sep, 'storage');
const COPY = path.join(STORAGE, 'usage-sync-remote.json');
const REPOSITORY = 'octo/usage';
const TOKEN = 'gho_synthetic_token';
const NOW = new Date(2026, 11, 28, 12);
const INSTALLATION = 'a1'.repeat(16);
const LAPTOP: UsageSyncEnvironment = { id: syncEnvironmentId('laptop', `local\n${INSTALLATION}`), name: 'laptop', type: 'local' };
const BOX: UsageSyncEnvironment = { id: 'box-1', name: 'Box', type: 'container' };
const LOCAL_FILE = path.join(HOME, '.claude', 'projects', 'app', '11111111-2222-3333-4444-555555555555.jsonl');

function entry(day: string, tokens: number, extra: Partial<SessionFileCache> = {}): SessionFileCache {
	const modelUsage = { 'claude-opus-4.7': { inputTokens: tokens, outputTokens: 0 } };
	return {
		tokens, actualTokens: tokens, interactions: 2, modelUsage, mtime: new Date(`${day}T12:00:00`).getTime(),
		dailyRollups: { [day]: { tokens, actualTokens: tokens, thinkingTokens: 0, interactions: 2, modelUsage } }, ...extra,
	} as SessionFileCache;
}

function row(session: string, day: string, tokens: number, extra: Partial<UsageSyncRow> = {}): UsageSyncRow {
	return { session, day, editor: 'Claude Code', interactions: 1, tokens, costUsd: 0.1, models: { m: { inputTokens: tokens, outputTokens: 0 } }, ...extra };
}

/** The private repository, answering the list and file requests. */
function repositoryFetch(files: Array<[UsageSyncEnvironment, UsageSyncRow[]]>, requests: string[]): typeof fetch {
	const contents = files.map(([environment, rows]) => ({
		path: `usage/v1/${environment.id}/2026-12.json`,
		content: serializeUsageSyncFile({ version: 1, environment, month: '2026-12', updatedAt: '2026-12-27T00:00:00.000Z', rows }),
	}));
	return (async (url: string, init?: RequestInit) => {
		requests.push(new Headers(init?.headers).get('authorization') ?? '');
		if (url.includes('/git/trees/')) {
			return new Response(JSON.stringify({ truncated: false, tree: contents.map(({ path: file, content }) => ({ path: file, type: 'blob', sha: sha256Hex(content) })) }));
		}
		const found = contents.find(({ content }) => url.endsWith(sha256Hex(content)));
		return new Response(JSON.stringify({ encoding: 'base64', content: Buffer.from(found?.content ?? '').toString('base64') }));
	}) as unknown as typeof fetch;
}

interface Options {
	setting?: string;
	sampleData?: boolean;
	signedOut?: boolean;
	upload?: boolean;
	uploadError?: string;
	token?: (prompt: boolean) => Promise<string | undefined>;
	files?: Record<string, string>;
	cache?: Array<[string, SessionFileCache]>;
	remote?: Array<[UsageSyncEnvironment, UsageSyncRow[]]>;
	fetchFn?: typeof fetch;
	env?: NodeJS.ProcessEnv;
	setup?: Partial<SyncedUsageDeps['setup']>;
}

function harness(options: Options = {}) {
	const views: SyncedUsageView[] = [];
	const logs: string[] = [];
	const warnings: string[] = [];
	const requests: string[] = [];
	const upload = { enabled: options.upload ?? false };
	const totals = { included: true };
	const totalsShown: Array<SyncedUsageView['totals']> = [];
	const uploads: Array<SyncedUsageView['upload']> = [];
	const repositories: Array<string | undefined> = [];
	const disk: Record<string, string> = { [path.join(DATA_DIR, 'usage-sync-id')]: INSTALLATION, ...options.files };
	const loading = { active: false, settle: () => { /* replaced by whenSettled */ }, whenSettled: (): Promise<void> => new Promise(resolve => { loading.settle = resolve; }) };
	const host: SyncedUsageServiceHost = {
		panels: {},
		github: { _githubSignedOutByUser: options.signedOut ?? false },
		cacheManager: { cache: new Map(options.cache ?? [[LOCAL_FILE, entry('2026-12-20', 100)]]) },
		context: { globalStorageUri: { fsPath: STORAGE } as vscode.Uri },
		statsLoading: loading,
		getEditorTypeFromPath: () => 'Claude Code',
		ecosystems: [], findEcosystem: () => null,
		usageUploader: { lastError: options.uploadError },
		isSampleDataModeActive: () => options.sampleData ?? false,
		log: message => { logs.push(message); },
	};
	const deps: SyncedUsageDeps = {
		repositorySetting: () => options.setting ?? REPOSITORY,
		uploadSetting: () => ({ enabled: upload.enabled, titles: true }),
		totalsSetting: () => totals.included,
		saveSetting: async (name, enabled) => { if (name === 'upload') { upload.enabled = enabled; } else { totals.included = enabled; } },
		getToken: options.token ?? (async () => TOKEN),
		readText: async file => disk[file],
		writePrivate: async (file, text) => { disk[file] = text; },
		exists: async () => false,
		env: options.env ?? {}, hostname: 'laptop', homeDir: HOME, now: () => NOW,
		github: { fetchFn: options.fetchFn ?? repositoryFetch(options.remote ?? [[BOX, [row('box-session', '2026-12-21', 50, { title: 'Fix the example' })]]], requests) },
		// Without what every view says about the upload, which has a test of its own.
		post: ({ upload: status, totals: counted, repository, ...view }) => { views.push(view); uploads.push(status); totalsShown.push(counted); repositories.push(repository); },
		setup: { pickRepository: async () => assert.fail('no picker is expected'), saveRepository: async () => assert.fail('nothing may be saved'), warn: message => { warnings.push(message); }, ...options.setup },
	};
	return { warnings, uploads, totalsShown, repositories, service: new SyncedUsageService(host, deps), views, logs, requests, disk, loading, deps };
}

const names = (view: SyncedUsageView): string[] => view.report?.environments.map(e => `${e.name}:${e.thisMachine}:${e.tokens}`) ?? [];

test('without the setting the tab offers the setup, with sample data there is no tab; neither asks for anything', async () => {
	for (const [options, tab] of [[{ setting: '  ' }, 'setup'], [{ sampleData: true }, undefined], [{ sampleData: true, setting: '' }, undefined]] as Array<[Options, string | undefined]>) {
		const { service, views, requests } = harness({ ...options, token: async () => assert.fail('no credential is needed') });
		assert.equal(service.tab(), tab);
		await service.load(true);
		assert.deepEqual([views, requests], [[], []]);
	}
});

test('a setting that is not owner/repository is reported and never requested', async () => {
	const { service, views, requests } = harness({ setting: 'https://example.com/octo/usage' });
	assert.equal(service.tab(), 'usage');
	await service.load();
	assert.deepEqual([views, requests], [[{ problem: 'invalid-repository' }], []]);
});

test('shows this machine and the others, lists only sessions that ran elsewhere, and keeps a copy', async () => {
	const h = harness({ remote: [
		// This machine's own upload is older than its current session and must not be added to it.
		[LAPTOP, [row(syncSessionId(LOCAL_FILE, HOME), '2026-12-20', 60)]],
		[BOX, [row('box-session', '2026-12-21', 50, { title: 'Fix the example' })]],
	] });
	await h.service.load();
	assert.deepEqual(h.views[0], { refreshing: true }, 'without a copy there is nothing to show yet');
	assert.equal(h.views.length, 2);
	assert.deepEqual(names(h.views[1]), ['laptop:true:100', 'Box:false:50']);
	assert.deepEqual(h.views[1].report?.sessions.map(s => [s.environment, s.title]), [['Box', 'Fix the example']]);
	assert.equal(h.views[1].checkedAt, NOW.toISOString());
	assert.ok(h.disk[COPY]);
	assert.ok(h.requests.length > 0 && h.requests.every(value => value.includes(TOKEN)));
	assert.ok(![JSON.stringify(h.views), JSON.stringify(h.disk), h.logs.join()].some(text => text.includes(TOKEN)), 'the token is not posted, stored or logged');
});

test('offline, without access or signed out, the last copy stays on screen with the reason', async () => {
	const online = harness();
	await online.service.load();
	const files = { [COPY]: online.disk[COPY] };
	const offline = (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
	for (const [options, problem] of [
		[{ fetchFn: offline }, 'failed'],
		[{ token: async () => undefined }, 'no-access'],
		[{ signedOut: true, token: async () => assert.fail('the user signed out') }, 'signed-out'],
	] as Array<[Options, string]>) {
		const h = harness({ files, ...options });
		await h.service.load();
		assert.equal(h.views[0].refreshing, true);
		const last = h.views[h.views.length - 1];
		assert.deepEqual([last.problem, last.refreshing, last.checkedAt], [problem, undefined, NOW.toISOString()]);
		assert.deepEqual(names(last), ['laptop:true:100', 'Box:false:50']);
	}
});

test('a copy of another repository is not shown', async () => {
	const online = harness();
	await online.service.load();
	const h = harness({ files: { [COPY]: online.disk[COPY] }, setting: 'octo/other', token: async () => undefined });
	await h.service.load();
	assert.deepEqual(h.views, [{ refreshing: true }, { problem: 'no-access' }]);
});

test('a machine that syncs under a name VS Code does not see is not listed twice', async () => {
	const named: UsageSyncEnvironment = { id: syncEnvironmentId('Desk'), name: 'Desk', type: 'local' };
	const h = harness({ remote: [[named, []], [BOX, [row('b', '2026-12-21', 50)]]], files: { [path.join(DATA_DIR, 'usage-sync.json')]: JSON.stringify({ repository: REPOSITORY, environmentId: named.id }) } });
	await h.service.load();
	assert.deepEqual(names(h.views[1]), ['Desk:true:100', 'Box:false:50']);
});

test('the click that allows access wins from a load that is still running', async () => {
	let release: (token: undefined) => void = () => { /* set below */ };
	const prompts: boolean[] = [];
	const h = harness({ token: prompt => { prompts.push(prompt); return prompt ? Promise.resolve(TOKEN) : new Promise(resolve => { release = resolve; }); } });
	const first = h.service.load();
	while (prompts.length === 0) { await new Promise(resolve => setImmediate(resolve)); }
	await h.service.load(true);
	const count = h.views.length;
	release(undefined);
	await first;
	assert.deepEqual(prompts, [false, true]);
	assert.equal(h.views.length, count, 'the older load posts nothing more');
	assert.ok(h.views[count - 1].report && !h.views[count - 1].problem);
});

test('numbers shown during a scan are marked, and shown again when it is done', async () => {
	const h = harness();
	h.loading.active = true;
	await h.service.load();
	assert.equal(h.views[1].scanning, true);
	h.loading.active = false;
	h.loading.settle();
	while (h.views.length < 4) { await new Promise(resolve => setImmediate(resolve)); }
	assert.equal(h.views[3].scanning, undefined);
});

test('every view says whether this machine is uploaded, and a click changes only that setting', async () => {
	const h = harness({ uploadError: 'HTTP 500' });
	await h.service.load();
	assert.deepEqual(h.uploads.at(-1), { enabled: false, titles: true }, 'an old error does not matter when it is off');
	await h.service.setSwitch('upload', true);
	assert.deepEqual(h.uploads.at(-1), { enabled: true, titles: true, error: 'HTTP 500' });
	assert.deepEqual(h.totalsShown.at(-1), { included: true });
	await h.service.setSwitch('upload', false);
	assert.equal(h.uploads.at(-1)?.enabled, false);
	await h.service.setSwitch('includeInTotals', false);
	assert.deepEqual([h.totalsShown.at(-1), h.uploads.at(-1)?.enabled], [{ included: false }, false]);

	const unset = harness({ setting: '' });
	unset.deps.saveSetting = async () => assert.fail('without a repository there is nothing to turn on');
	await unset.service.setSwitch('upload', true);
});

test('a refused upload setting is shown instead of thrown, and the view names the repository', async () => {
	const h = harness();
	h.deps.saveSetting = async () => { throw new Error('Unable to write to User Settings because aiEngineeringFluency.usageSync.upload is not a registered configuration.'); };
	await h.service.setSwitch('upload', true);
	assert.equal(h.repositories.at(-1), REPOSITORY);
	assert.match(h.uploads.at(-1)?.error ?? '', /Reload/);
	assert.ok(h.logs.length === 1 && !h.logs[0].includes('registered'));
	assert.equal(h.totalsShown.at(-1)?.error, undefined, 'the other button did not fail');
	await h.service.setSwitch('includeInTotals', false);
	assert.match(h.totalsShown.at(-1)?.error ?? '', /Reload/);
	assert.equal(h.uploads.at(-1)?.error, undefined);
});

test('an unexpected error is shown, and logged without its message', async () => {
	const h = harness();
	h.deps.readText = async () => { throw new Error(`cannot read ${REPOSITORY}`); };
	await h.service.load();
	assert.deepEqual(h.views, [{ problem: 'failed' }]);
	assert.ok(h.logs.length === 1 && !h.logs[0].includes(REPOSITORY));
});

test('local rows: sessions of the period with real numbers, each once, under the ID the CLI uploads', async () => {
	const adapter = { id: 'claudecode' } as unknown as IEcosystemAdapter;
	const host = { ecosystems: [adapter], findEcosystem: () => adapter, getEditorTypeFromPath: () => 'Claude Code', cacheManager: { cache: new Map([
		[LOCAL_FILE, entry('2026-12-20', 100, { lastInteraction: '2026-12-20T11:00:00.000Z', repository: 'https://github.com/octo/app.git', title: 'Private title' })],
		[path.join(HOME, 'old.jsonl'), entry('2026-01-02', 5)],
		[path.join(HOME, 'placeholder.jsonl'), entry('2026-12-20', 9, { detailsOnly: true })],
		[path.join(HOME, 'empty.jsonl'), entry('2026-12-20', 0, { interactions: 0, dailyRollups: undefined, modelUsage: {} })],
	]) } };
	const rows = await localUsageRows(host, { homeDir: HOME, since: '2026-11-29', titles: false });
	assert.equal(rows.length, 1);
	assert.deepEqual(
		[rows[0].session, rows[0].day, rows[0].tokens, rows[0].interactions, rows[0].repository, rows[0].lastActivity, rows[0].title],
		[syncSessionId(LOCAL_FILE, HOME), '2026-12-20', 100, 2, 'github.com/octo/app', '2026-12-20T11:00:00.000Z', undefined],
	);
});

test('default dependencies: silent sign-in first, a prompt only on request, and a private copy replaced in one step', async () => {
	const calls: unknown[] = [];
	const original = authStub.getSession;
	const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'synced-usage-'));
	try {
		authStub.getSession = async (...args: unknown[]) => {
			calls.push(args);
			if ((args[2] as { silent?: boolean }).silent) { return undefined; }
			throw new Error('declined');
		};
		const deps = createDefaultSyncedUsageDeps({ panels: {} } as unknown as SyncedUsageServiceHost);
		assert.equal(await deps.getToken(false), undefined);
		assert.deepEqual(calls, [['github', SYNCED_USAGE_SCOPES, { silent: true }]]);
		assert.equal(await deps.getToken(true), undefined, 'declining is no access, not an error');
		assert.deepEqual(calls[2], ['github', SYNCED_USAGE_SCOPES, { createIfNone: true }]);

		const file = path.join(folder, 'new', 'copy.json');
		await deps.writePrivate(file, 'one');
		await deps.writePrivate(file, 'two');
		assert.equal(await deps.readText(file), 'two');
		assert.deepEqual(await fs.promises.readdir(path.dirname(file)), ['copy.json']);
		if (process.platform !== 'win32') { assert.equal((await fs.promises.stat(file)).mode & 0o777, 0o600); }
		assert.equal(await deps.readText(path.join(folder, 'missing')), undefined);
		assert.deepEqual([await deps.exists(file), await deps.exists(path.join(folder, 'missing'))], [true, false]);
	} finally {
		authStub.getSession = original;
		await fs.promises.rm(folder, { recursive: true, force: true });
	}
});

/** GitHub during the setup: the user's repositories, and what each one is. */
function setupFetch(repositories: Record<string, object>, requests: string[], listFails = false): typeof fetch {
	return (async (url: string, init?: RequestInit) => {
		const { pathname } = new URL(url);
		requests.push(`${init?.method} ${pathname}`);
		if (pathname === '/user/repos') {
			return listFails ? new Response('', { status: 500 }) : new Response(JSON.stringify(Object.entries(repositories).map(([full_name, info]) => ({ full_name, ...info }))));
		}
		const info = repositories[pathname.replace('/repos/', '')];
		return info ? new Response(JSON.stringify(info)) : new Response('', { status: 404 });
	}) as unknown as typeof fetch;
}

const PRIVATE = { private: true, visibility: 'private', permissions: { push: true } };

test('setup: the click signs in, lists the private repositories, and saves the checked choice', async () => {
	const requests: string[] = [];
	const prompts: boolean[] = [];
	const offered: string[][] = [];
	const saved: string[] = [];
	const h = harness({
		setting: '', fetchFn: setupFetch({ 'octo/usage': PRIVATE, 'octo/site': { private: false, visibility: 'public' } }, requests),
		token: async prompt => { prompts.push(prompt); return TOKEN; },
		setup: { pickRepository: async list => { offered.push(await list); return ' octo/usage '; }, saveRepository: async name => { saved.push(name); } },
	});
	assert.deepEqual([requests, prompts], [[], []], 'nothing happens before the click');
	await h.service.setUp();
	assert.deepEqual([prompts, offered, saved], [[true], [['octo/usage']], ['octo/usage']]);
	assert.deepEqual(requests, ['GET /user/repos', 'GET /repos/octo/usage'], 'the setup only reads');
	assert.deepEqual([h.warnings, h.views, h.logs], [[], [], []], 'the changed setting renders the view, not the setup');
});

test('setup: choosing the repository that is set already loads its usage, as no setting changes', async () => {
	const requests: string[] = [];
	const h = harness({ fetchFn: setupFetch({ [REPOSITORY]: PRIVATE }, requests), setup: { pickRepository: async () => REPOSITORY, saveRepository: async () => undefined } });
	await h.service.setUp();
	assert.equal(h.views[0].refreshing, true);
});

test('setup: a name can be typed when the list cannot be read', async () => {
	const saved: string[] = [];
	const h = harness({ setting: '', fetchFn: setupFetch({ 'octo/usage': PRIVATE }, [], true), setup: { pickRepository: async list => { assert.deepEqual(await list, []); return 'octo/usage'; }, saveRepository: async name => { saved.push(name); } } });
	await h.service.setUp();
	assert.deepEqual([saved, h.warnings], [['octo/usage'], []]);
});

test('setup: saves nothing when it is cancelled, refused or not allowed, and says why', async () => {
	const repositories = { 'octo/site': { private: false, visibility: 'public' }, 'octo/company': { private: true, visibility: 'internal' } };
	const pick = (name: string | undefined): Options['setup'] => ({ pickRepository: async () => name });
	for (const [options, warnings] of [
		[{ setup: pick(undefined) }, []],
		[{ token: async () => undefined }, [/VS Code has no GitHub sign-in/]],
		[{ signedOut: true, token: async () => assert.fail('the user signed out') }, [/You disconnected GitHub/]],
		[{ setup: pick('octo/site') }, [/not set: octo\/site is not a private repository/]],
		[{ setup: pick('octo/company') }, [/not a private repository/]],
		[{ setup: pick('octo/missing') }, [/not found/]],
	] as Array<[Options, RegExp[]]>) {
		const h = harness({ setting: '', fetchFn: setupFetch(repositories, []), ...options });
		await h.service.setUp();
		assert.equal(h.warnings.length, warnings.length, h.warnings.join());
		warnings.forEach((expected, i) => assert.match(h.warnings[i], expected));
		assert.ok(!h.logs.join().includes('octo/'), 'the log does not name the repository');
	}
});

test('setup: a setting that cannot be written is reported, and sample data offers no setup', async () => {
	const h = harness({ setting: '', fetchFn: setupFetch({ 'octo/usage': PRIVATE }, []), setup: { pickRepository: async () => 'octo/usage', saveRepository: async () => { throw new Error('settings.json is not valid'); } } });
	await h.service.setUp();
	assert.match(h.warnings[0], /settings\.json is not valid/);
	await harness({ setting: '', sampleData: true, token: async () => assert.fail('no sign-in with sample data') }).service.setUp();
});

test('setup: VS Code\'s picker offers the list and a typed name, and the setting is written for the user only', async () => {
	const { window, workspace } = vscodeApi as unknown as { window: Record<string, unknown>; workspace: Record<string, unknown> };
	const original = { showQuickPick: window.showQuickPick, showInputBox: window.showInputBox, getConfiguration: workspace.getConfiguration };
	type Item = { label: string };
	let choose: (items: Item[]) => Item | undefined = items => items[0];
	const updates: unknown[][] = [];
	let validate: ((value: string) => string | undefined) | undefined;
	try {
		window.showQuickPick = async (items: Promise<Item[]>) => choose(await items);
		window.showInputBox = async (options: { validateInput: typeof validate }) => { validate = options.validateInput; return 'octo/typed'; };
		workspace.getConfiguration = () => ({ update: async (...args: unknown[]) => { updates.push(args); } });
		const deps = createDefaultSyncedUsageSetupDeps();
		const list = Promise.resolve(['octo/usage']);
		assert.equal(await deps.pickRepository(list), 'octo/usage');
		choose = items => items[items.length - 1];
		assert.equal(await deps.pickRepository(list), 'octo/typed');
		assert.equal(validate?.('octo/typed'), undefined);
		assert.match(validate?.('https://github.com/octo/typed') ?? '', /<owner>\/<repository>/);
		choose = () => undefined;
		assert.equal(await deps.pickRepository(list), undefined);
		await deps.saveRepository('octo/usage');
		assert.deepEqual(updates, [['usageSync.repository', 'octo/usage', vscodeApi.ConfigurationTarget.Global]]);
	} finally {
		Object.assign(window, { showQuickPick: original.showQuickPick, showInputBox: original.showInputBox });
		workspace.getConfiguration = original.getConfiguration;
	}
});
