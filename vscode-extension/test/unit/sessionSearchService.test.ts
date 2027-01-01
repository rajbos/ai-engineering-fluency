/**
 * Tests for the extension host's SessionSearchService (issue #2808): lazy index build
 * into globalStorage, incremental re-indexing on changed files, persistence across
 * instances, and graceful handling of unparseable sessions. Synthetic delta-format
 * session files in a temp dir; no adapter owns them, so the generic content path runs.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { SessionSearchService, type SessionSearchServiceDeps } from '../../src/backend/sessionSearchService';
import { getEditorTypeFromPath, noteCopilotRuntimeHost } from '../../../src/workspaceHelpers';
import { CopilotCliAdapter } from '../../../src/adapters/copilotCliAdapter';

/** A minimal VS Code Chat delta-format session whose only request is `prompt`. */
function deltaSession(id: string, prompt: string, answer: string, timestamp: number): string {
	return [
		{ kind: 0, v: { version: 3, sessionId: id, creationDate: timestamp, requests: [] } },
		{ kind: 2, k: ['requests'], v: {
			requestId: `request_${id}`, timestamp, modelId: 'copilot/gpt-4o',
			message: { text: prompt, parts: [{ kind: 'text', text: prompt }] },
			response: [{ kind: 'markdownContent', content: { value: answer } }],
		} },
	].map(line => JSON.stringify(line)).join('\n') + '\n';
}

function makeService(t: test.TestContext, storageDir: string, getFiles: () => string[]): SessionSearchService {
	const deps: SessionSearchServiceDeps = {
		storageDir,
		getSessionFiles: async () => getFiles(),
		ecosystems: () => [],
		statFile: (file) => fs.promises.stat(file),
		getLastActivity: async () => null,
		detectEditor: () => 'VS Code',
	};
	return new SessionSearchService(deps);
}

test('service builds the index lazily, searches it, and persists it for the next instance', async (t) => {
	const root = fs.mkdtempSync(path.join(__dirname, 'search-service-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const sessionsDir = path.join(root, 'sessions');
	const storageDir = path.join(root, 'storage');
	fs.mkdirSync(sessionsDir, { recursive: true });
	const a = path.join(sessionsDir, 'a.jsonl');
	const b = path.join(sessionsDir, 'b.jsonl');
	fs.writeFileSync(a, deltaSession('a', 'how do we run the database migration', 'Run migrate up.', 1760000000000));
	fs.writeFileSync(b, deltaSession('b', 'unrelated lunch question', 'Pizza.', 1760100000000));
	const files = () => [a, b];

	const service = makeService(t, storageDir, files);
	const update = await service.updateIndex();
	assert.equal(update.indexed, 2);
	assert.equal(update.messagesIndexed, 4);
	assert.ok(fs.existsSync(path.join(storageDir, 'search-index.json')), 'index saved to the storage dir');

	const response = await service.search({ text: 'migration' });
	assert.equal(response.sessionsMatched, 1);
	assert.equal(response.hits[0].sessionFile, a);
	assert.ok(response.hits[0].snippet.includes('migration'));
	assert.ok(response.hits.every(h => h.role === 'user' || h.role === 'assistant'));

	const userOnly = await service.search({ text: 'migration', role: 'user' });
	assert.ok(userOnly.hits.every(h => h.role === 'user'));

	// Second update: nothing changed, nothing re-parsed.
	const again = await service.updateIndex();
	assert.equal(again.indexed, 0);
	assert.equal(again.unchanged, 2);

	// A fresh instance loads the persisted index and does not re-index.
	const reloaded = makeService(t, storageDir, files);
	const reloadedUpdate = await reloaded.updateIndex();
	assert.equal(reloadedUpdate.indexed, 0);
	assert.equal((await reloaded.search({ text: 'migration' })).sessionsMatched, 1);
});

test('service re-indexes only the file whose fingerprint changed', async (t) => {
	const root = fs.mkdtempSync(path.join(__dirname, 'search-service-incr-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const sessionsDir = path.join(root, 'sessions');
	const storageDir = path.join(root, 'storage');
	fs.mkdirSync(sessionsDir, { recursive: true });
	const a = path.join(sessionsDir, 'a.jsonl');
	fs.writeFileSync(a, deltaSession('a', 'original zebra prompt', 'answer', 1760000000000));
	const files = () => [a];

	const service = makeService(t, storageDir, files);
	await service.updateIndex();
	assert.equal((await service.search({ text: 'zebra' })).totalMatchingMessages, 1);

	fs.writeFileSync(a, deltaSession('a2', 'updated narwhal prompt', 'answer', 1760000000000));
	fs.utimesSync(a, new Date(), new Date(1760000000000 + 60_000));
	const update = await service.updateIndex();
	assert.equal(update.indexed, 1);

	assert.equal((await service.search({ text: 'zebra' })).totalMatchingMessages, 0, 'stale postings do not match');
	const narwhal = await service.search({ text: 'narwhal' });
	assert.equal(narwhal.totalMatchingMessages, 1);
	assert.equal(narwhal.hits[0].sessionFile, a);
});

test('persisted search labels follow late runtime metadata without event file changes', async t => {
	const root = fs.mkdtempSync(path.join(__dirname, 'search-origin-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const dir = path.join(root, '.copilot', 'session-state', 'synthetic');
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, 'events.jsonl');
	const metadata = path.join(dir, 'workspace.yaml');
	const storageDir = path.join(root, 'storage');
	fs.writeFileSync(file, '{"type":"user.message","data":{"content":"searchable zebra"}}\n');
	const deps: SessionSearchServiceDeps = {
		storageDir, getSessionFiles: async () => [file], ecosystems: () => [],
		statFile: f => fs.promises.stat(f), getLastActivity: async () => null,
		detectEditor: getEditorTypeFromPath,
	};
	const service = new SessionSearchService(deps);
	await service.updateIndex();
	assert.equal((await service.search({ text: 'zebra', editor: 'JetBrains' })).sessionsMatched, 0);
	fs.writeFileSync(metadata, 'client_name: air-plugin:idea\n');
	const reloaded = new SessionSearchService(deps);
	assert.equal((await reloaded.updateIndex()).indexed, 1);
	assert.equal((await reloaded.search({ text: 'zebra', editor: 'JetBrains' })).sessionsMatched, 1);
	fs.rmSync(metadata);
	assert.equal((await reloaded.updateIndex()).indexed, 0);
	fs.writeFileSync(metadata, 'client_name: [broken\n');
	assert.equal((await reloaded.updateIndex()).indexed, 0);
	fs.appendFileSync(file, '\n');
	noteCopilotRuntimeHost(file, undefined);
	const restarted = new SessionSearchService(deps);
	assert.equal((await restarted.updateIndex()).indexed, 1);
	assert.equal((await restarted.search({ text: 'zebra', editor: 'JetBrains' })).sessionsMatched, 1);
	fs.writeFileSync(metadata, 'client_name: github/cli\n');
	assert.equal((await reloaded.updateIndex()).indexed, 1);
	assert.equal((await reloaded.search({ text: 'zebra', editor: 'Copilot CLI' })).sessionsMatched, 1);
});

test('virtual Copilot sessions refresh their persisted editor label when metadata appears', async t => {
	const root = fs.mkdtempSync(path.join(__dirname, 'search-origin-db-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const copilot = path.join(root, '.copilot');
	const metadataDir = path.join(copilot, 'session-state', 'synthetic');
	fs.mkdirSync(metadataDir, { recursive: true });
	const db = path.join(copilot, 'session-store.db');
	fs.writeFileSync(db, '');
	const file = `${db}#synthetic`;
	const metadata = path.join(metadataDir, 'workspace.yaml');
	const storageDir = path.join(root, 'storage');
	const adapter = new CopilotCliAdapter();
	adapter.buildTurns = async () => ({ turns: [] });
	adapter.getMeta = async () => ({ title: undefined, firstInteraction: null, lastInteraction: null });
	const deps: SessionSearchServiceDeps = {
		storageDir, getSessionFiles: async () => [file], ecosystems: () => [adapter],
		statFile: () => fs.promises.stat(db), getLastActivity: async () => null,
		detectEditor: getEditorTypeFromPath,
	};
	const indexedEditor = () => JSON.parse(fs.readFileSync(path.join(storageDir, 'search-index.json'), 'utf8')).sessions[0].editor;
	assert.equal((await new SessionSearchService(deps).updateIndex()).indexed, 1);
	assert.equal(indexedEditor(), 'Copilot CLI');
	fs.writeFileSync(metadata, 'client_name: copilot-intellij\n');
	assert.equal((await new SessionSearchService(deps).updateIndex()).indexed, 1);
	assert.equal(indexedEditor(), 'JetBrains');
	fs.writeFileSync(metadata, 'client_name: vscode-agent-host\n');
	assert.equal((await new SessionSearchService(deps).updateIndex()).indexed, 1);
	assert.equal(indexedEditor(), 'VS Code');
	fs.writeFileSync(metadata, 'client_name: github/cli\n');
	assert.equal((await new SessionSearchService(deps).updateIndex()).indexed, 1);
	assert.equal(indexedEditor(), 'Copilot CLI');
});

test('unparseable sessions are indexed empty and never break search', async (t) => {
	const root = fs.mkdtempSync(path.join(__dirname, 'search-service-garbage-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const sessionsDir = path.join(root, 'sessions');
	fs.mkdirSync(sessionsDir, { recursive: true });
	const good = path.join(sessionsDir, 'good.jsonl');
	const garbage = path.join(sessionsDir, 'garbage.jsonl');
	fs.writeFileSync(good, deltaSession('g', 'searchable walrus prompt', 'answer', 1760000000000));
	fs.writeFileSync(garbage, 'not json\n{"broken":\n');

	const service = makeService(t, path.join(root, 'storage'), () => [good, garbage]);
	const update = await service.updateIndex();
	assert.equal(update.indexed, 2, 'the garbage file is still indexed (with zero messages)');
	const response = await service.search({ text: 'walrus' });
	assert.equal(response.sessionsMatched, 1);
	assert.equal(response.hits[0].sessionFile, good);
	assert.equal(response.indexStats.sessions, 2);
});

test('an empty query short-circuits without building the index', async (t) => {
	const root = fs.mkdtempSync(path.join(__dirname, 'search-service-empty-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const service = makeService(t, path.join(root, 'storage'), () => []);
	const response = await service.search({ text: '   ' });
	assert.equal(response.totalMatchingMessages, 0);
	assert.equal(fs.existsSync(path.join(root, 'storage', 'search-index.json')), false, 'no index file written for an empty query');
});
