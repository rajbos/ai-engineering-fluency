import { afterEach, beforeEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { authStub } from './githubAuthShimSetup';
import * as vscode from 'vscode';
import { ServerMemoriesService, type ServerMemoriesServiceHost } from '../../src/services/serverMemoriesService';

/**
 * Behaviour of the background refresh behind buildServerMemoriesView(), driven through the public
 * entry point with a real (temporary) checkout. `fetch` is replaced, so nothing reaches the network.
 */

type Mock = { reset(): void; setConfig(v: Record<string, unknown>): void; setWorkspaceFolders(f: { fsPath: string }[]): void };
const mock = (vscode as unknown as { __mock: Mock }).__mock;
const ENABLED_SETTING = 'aiEngineeringFluency.serverMemories.enabled';

const realFetch = globalThis.fetch;
const realGetSession = authStub.getSession;
let tempDir: string;

beforeEach(() => {
	mock.reset();
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-memories-'));
	mock.setWorkspaceFolders([{ fsPath: makeCheckout('one') }]);
	authStub.getSession = async () => ({ accessToken: 'tok' });
});

afterEach(() => {
	globalThis.fetch = realFetch;
	authStub.getSession = realGetSession;
	mock.reset();
	fs.rmSync(tempDir, { recursive: true, force: true });
});

function makeCheckout(name: string): string {
	const root = path.join(tempDir, name);
	fs.mkdirSync(path.join(root, '.git'), { recursive: true });
	fs.writeFileSync(path.join(root, '.git', 'config'), `[remote "origin"]\n\turl = https://github.com/octo/${name}.git\n`);
	return root;
}

/** Replaces `fetch` and returns the repository of each memory read. `gate` holds the reads open. */
function stubFetch(gate: Promise<void> = Promise.resolve()): string[] {
	const reads: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes('/enabled')) { return { ok: true, status: 200, json: async () => ({ enabled: true }) } as Response; }
		const repo = /octo\/(\w+)/.exec(url)?.[1] ?? url;
		reads.push(repo);
		await gate;
		const memory = { id: `m-${repo}`, subject: 'testing', fact: `Fact about ${repo}.`, citations: ['src/a.ts:1'] };
		return { ok: true, status: 200, json: async () => [memory] } as Response;
	}) as typeof fetch;
	return reads;
}

function makeService() {
	const calls = { logs: [] as string[], renders: 0 };
	const host = {
		panels: { analysis: {} },
		github: { _githubSignedOutByUser: false },
		log: (message: string) => { calls.logs.push(message); },
		refreshOpenPanelsForSettingChange: () => { calls.renders++; },
	};
	const service = new ServerMemoriesService(host as unknown as ServerMemoriesServiceHost);
	const internals = service as unknown as { _serverMemoriesFetchInFlight: Promise<void> | undefined };
	return {
		service,
		host,
		calls,
		inFlight: () => internals._serverMemoriesFetchInFlight !== undefined,
		/** Waits for the running fetch and any restart it triggers. */
		settle: async () => { while (internals._serverMemoriesFetchInFlight) { await internals._serverMemoriesFetchInFlight; } },
	};
}

/** Lets a started fetch run until it blocks on the gate of {@link stubFetch}. */
async function waitForReads(reads: string[], count: number): Promise<void> {
	for (let i = 0; i < 500 && reads.length < count; i++) { await new Promise(resolve => setImmediate(resolve)); }
	assert.equal(reads.length, count, 'the memory read should have started');
}

test('a successful read is published, re-renders the open panel once and is then served from cache', async () => {
	const reads = stubFetch();
	const { service, calls, settle } = makeService();
	assert.equal(service.buildServerMemoriesView(), null, 'the first render does not wait for the network');
	await settle();
	assert.equal(service._serverMemoriesAnalysis?.repo, 'octo/one');
	assert.equal(service._serverMemoriesAnalysis?.totalMemories, 1);
	assert.equal(calls.renders, 1);

	assert.equal(service.buildServerMemoriesView()?.totalMemories, 1);
	await settle();
	assert.deepEqual(reads, ['one'], 'a fresh cache is not refetched');
});

test('without a GitHub session nothing is fetched, and the next render tries again', async () => {
	const reads = stubFetch();
	authStub.getSession = async () => undefined;
	const { service, calls, settle } = makeService();
	service.buildServerMemoriesView();
	await settle();
	assert.equal(service._serverMemoriesAnalysis, null);
	assert.deepEqual(reads, []);
	assert.equal(calls.renders, 0);

	authStub.getSession = async () => ({ accessToken: 'tok' });
	service.buildServerMemoriesView();
	await settle();
	assert.deepEqual(reads, ['one'], 'a missing session must not count as a fresh read');
	assert.equal(service.buildServerMemoriesView()?.totalMemories, 1);
});

test('an unexpected error is logged, releases the in-flight guard and is not retried within the TTL', async () => {
	const { service, calls, inFlight, settle } = makeService();
	let attempts = 0;
	// fetchRepoMemories() turns request errors into a result, so fail where it looks `fetch` up.
	Object.defineProperty(globalThis, 'fetch', { configurable: true, get() { attempts++; throw new Error('boom'); } });
	try {
		service.buildServerMemoriesView();
		await settle();
		assert.equal(inFlight(), false);
		assert.equal(service._serverMemoriesAnalysis, null);
		assert.equal(calls.logs.filter(line => line.includes('fetch failed') && line.includes('boom')).length, 1);
		assert.equal(calls.renders, 0);

		service.buildServerMemoriesView();
		await settle();
		assert.equal(attempts, 1, 'the failure is stamped as fetched');
	} finally {
		Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: realFetch });
	}
});

test('a read invalidated while it runs is discarded and replaced by a fresh one', async () => {
	let open!: () => void;
	const reads = stubFetch(new Promise<void>(resolve => { open = resolve; }));
	const { service, calls, settle } = makeService();
	service.buildServerMemoriesView();
	await waitForReads(reads, 1);

	mock.setWorkspaceFolders([{ fsPath: makeCheckout('two') }]);
	service.invalidateServerMemoriesCache();
	service.buildServerMemoriesView();
	assert.deepEqual(reads, ['one'], 'no second request while the first is still running');
	const rendersBefore = calls.renders;

	open();
	await settle();
	assert.deepEqual(reads, ['one', 'two']);
	assert.equal(service._serverMemoriesAnalysis?.repo, 'octo/two');
	assert.equal(calls.renders, rendersBefore + 1, 'only the replacement is rendered');
});

test('a read that finishes after the user signs out or disables the feature is not published', async () => {
	for (const turnOff of [
		(host: { github: { _githubSignedOutByUser: boolean } }) => { host.github._githubSignedOutByUser = true; },
		() => mock.setConfig({ [ENABLED_SETTING]: false }),
	]) {
		mock.setConfig({});
		let open!: () => void;
		const reads = stubFetch(new Promise<void>(resolve => { open = resolve; }));
		const { service, host, calls, settle } = makeService();
		service.buildServerMemoriesView();
		await waitForReads(reads, 1);
		turnOff(host);
		open();
		await settle();
		assert.equal(service._serverMemoriesAnalysis ?? null, null);
		assert.equal(calls.renders, 0);
	}
});

test('switching the feature off clears a published read', async () => {
	stubFetch();
	const { service, settle } = makeService();
	service.buildServerMemoriesView();
	await settle();
	assert.equal(service._serverMemoriesAnalysis?.totalMemories, 1);
	mock.setConfig({ [ENABLED_SETTING]: false });
	assert.equal(service.buildServerMemoriesView(), null);
	assert.equal(service._serverMemoriesAnalysis, null);
});
