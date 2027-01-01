/**
 * The CLI's `query` command path (issue #2808): option validation, incremental
 * source collection against real session files, and the shared index/query flow.
 * Session files are synthetic delta-format JSONL written to a temp directory;
 * the collector is given the file list directly, so no real history is touched.
 */
import test, { before } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createProgram } from '../program';
import { disableCache } from '../cliCache';
import {
	buildQueryFromOptions,
	collectSearchSources,
	createQueryPayload,
	formatQueryResults,
	getSearchIndexPath,
	type QueryCommandOptions,
} from '../commands/query';
import {
	createEmptyIndex,
	updateSearchIndex,
} from '../../../src/sessionSearchIndex';
import { searchIndex } from '../../../src/sessionSearch';

// node --test runs each test file in its own process, so this only affects this file.
before(() => disableCache());

/** A minimal VS Code Chat delta-format session whose only request is `prompt`. */
function deltaSession(id: string, prompt: string, answer: string, timestamp: number): string {
	return [
		{ kind: 0, v: { version: 3, sessionId: id, creationDate: timestamp, requests: [] } },
		{ kind: 2, k: ['requests'], v: {
			requestId: `request_${id}`, timestamp, modelId: 'copilot/gpt-4o',
			message: { text: prompt, parts: [{ kind: 'text', text: prompt }] },
			response: [{ kind: 'markdownContent', content: { value: answer } }],
			result: { promptTokens: 10, outputTokens: 5, metadata: { modelId: 'copilot/gpt-4o' } },
		} },
	].map(line => JSON.stringify(line)).join('\n') + '\n';
}

function writeSession(t: { after: (fn: () => void) => void }, dir: string, name: string, prompt: string, answer: string, timestamp = 1760000000000): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, deltaSession(name, prompt, answer, timestamp));
	t.after(() => { /* dir removed with the test's temp dir */ });
	return file;
}

function makeDir(t: { after: (fn: () => void) => void }): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-query-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

// ---------------------------------------------------------------------------
// command registration + option validation
// ---------------------------------------------------------------------------

test('program registers the query command with its documented options', () => {
	const cmd = createProgram().commands.find(c => c.name() === 'query');
	assert.ok(cmd, 'query command is registered');
	const flags = cmd!.options.map(o => o.long);
	for (const flag of ['--json', '--editor', '--repo', '--since', '--role', '--limit', '--reindex']) {
		assert.ok(flags.includes(flag), `missing option ${flag}`);
	}
	assert.ok(cmd!.registeredArguments.some(a => a.name() === 'text' && a.required), 'query takes a required <text> argument');
});

test('buildQueryFromOptions maps valid options and rejects invalid ones', () => {
	const q = buildQueryFromOptions('auth migration', {
		editor: 'claudecode', repo: 'rajbos', since: '30d', role: 'User', limit: '10',
	} satisfies QueryCommandOptions);
	assert.equal(q.text, 'auth migration');
	assert.equal(q.editor, 'claudecode');
	assert.equal(q.repo, 'rajbos');
	assert.equal(q.since, '30d');
	assert.equal(q.role, 'user');
	assert.equal(q.limit, 10);

	assert.throws(() => buildQueryFromOptions('x', { role: 'robot' }), /--role/);
	assert.throws(() => buildQueryFromOptions('x', { limit: '0' }), /--limit/);
	assert.throws(() => buildQueryFromOptions('x', { limit: '2.5' }), /--limit/);
	assert.throws(() => buildQueryFromOptions('x', { since: 'whenever' }), /--since/);
	// Absent options stay absent.
	assert.deepEqual(buildQueryFromOptions('x', {}), { text: 'x' });
});

test('getSearchIndexPath points at search-index.json next to cli-cache.json', () => {
	// A temporary home: resolving the path migrates the pre-rename cache folder, which must never
	// touch the real ~/.copilot-token-tracker.
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-query-home-'));
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	try {
		const indexPath = getSearchIndexPath();
		assert.equal(indexPath, path.join(home, '.ai-engineering-fluency', 'search-index.json'));
	} finally {
		process.env.HOME = saved.HOME;
		process.env.USERPROFILE = saved.USERPROFILE;
		fs.rmSync(home, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// collect + index + search over synthetic session files
// ---------------------------------------------------------------------------

test('collectSearchSources extracts messages from generic session files; search finds them', async (t) => {
	const dir = makeDir(t);
	const files = [
		writeSession(t, dir, 'a.jsonl', 'how do we handle the database migration in auth.py', 'Run the migration first.', 1760000000000),
		writeSession(t, dir, 'b.jsonl', 'unrelated question about lunch', 'Pizza.', 1760100000000),
		writeSession(t, dir, 'c.jsonl', 'migration rollback plan for the payments table', 'Roll back with the backup.', 1760200000000),
	];
	const index = createEmptyIndex();
	const collected = await collectSearchSources(files, { index });
	assert.equal(collected.sources.length, 3);
	assert.equal(collected.skippedUnchanged, 0);
	assert.deepEqual(collected.liveFiles, files);
	for (const source of collected.sources) {
		assert.equal(source.messages.length, 2, `${source.file} has a user and an assistant message`);
		assert.deepEqual(source.messages.map(m => m.role), ['user', 'assistant']);
		assert.ok(source.editor.length > 0);
		assert.ok(source.editorId.length > 0);
	}

	const update = updateSearchIndex(index, collected.sources, { pruneFiles: collected.liveFiles });
	assert.equal(update.indexed, 3);
	assert.equal(update.messagesIndexed, 6);

	const response = searchIndex(index, { text: 'migration' });
	assert.equal(response.sessionsMatched, 2);
	assert.equal(response.totalMatchingMessages, 3, 'a-user, a-assistant? no — only messages containing the token');
	assert.ok(response.hits.every(h => h.snippet.toLowerCase().includes('migration')));
	assert.ok(response.hits.some(h => h.sessionFile.endsWith('a.jsonl')));
	assert.ok(response.hits.some(h => h.sessionFile.endsWith('c.jsonl')));
	assert.ok(!response.hits.some(h => h.sessionFile.endsWith('b.jsonl')));

	// role filter: only the user messages mention "migration" as a prompt here.
	const userOnly = searchIndex(index, { text: 'migration', role: 'user' });
	assert.ok(userOnly.hits.every(h => h.role === 'user'));
	assert.ok(userOnly.hits.length >= 2);

	// since filter: only session c is after 2025-10-10.
	const recent = searchIndex(index, { text: 'migration', since: '2025-10-10T00:00:00Z' });
	assert.ok(recent.hits.every(h => h.sessionFile.endsWith('c.jsonl')));

	// editor filter matches whatever label the generic path produced.
	const editor = collected.sources[0].editor;
	const byEditor = searchIndex(index, { text: 'migration', editor });
	assert.equal(byEditor.sessionsMatched, 2);
	const byEditorId = searchIndex(index, { text: 'migration', editor: collected.sources[0].editorId });
	assert.equal(byEditorId.sessionsMatched, 2);
});

test('collection is incremental: unchanged files are not re-extracted, changed files are', async (t) => {
	const dir = makeDir(t);
	const file = writeSession(t, dir, 's.jsonl', 'original zebra prompt', 'original answer', 1760000000000);
	const index = createEmptyIndex();

	const first = await collectSearchSources([file], { index });
	assert.equal(first.sources.length, 1);
	updateSearchIndex(index, first.sources, { pruneFiles: first.liveFiles });

	// Second run, same file: fingerprint matches, nothing to re-extract.
	const second = await collectSearchSources([file], { index });
	assert.equal(second.sources.length, 0);
	assert.equal(second.skippedUnchanged, 1);
	const update2 = updateSearchIndex(index, second.sources, { pruneFiles: second.liveFiles });
	assert.equal(update2.indexed, 0);
	assert.equal(update2.unchanged, 0);

	// Change the file (new content and a bumped mtime): exactly that file is re-extracted.
	fs.writeFileSync(file, deltaSession('s2', 'updated narwhal prompt', 'updated answer', 1760000000000));
	fs.utimesSync(file, new Date(), new Date(1760000000000 + 60_000));
	const third = await collectSearchSources([file], { index });
	assert.equal(third.sources.length, 1);
	assert.equal(third.skippedUnchanged, 0);
	updateSearchIndex(index, third.sources, { pruneFiles: third.liveFiles });

	const zebra = searchIndex(index, { text: 'zebra' });
	assert.equal(zebra.totalMatchingMessages, 0, 'stale postings from the old content no longer match');
	const narwhal = searchIndex(index, { text: 'narwhal' });
	assert.equal(narwhal.totalMatchingMessages, 1);
	assert.equal(narwhal.hits[0].sessionFile, file);

	// --reindex ignores fingerprints.
	const forced = await collectSearchSources([file], { index, force: true });
	assert.equal(forced.sources.length, 1);
});

test('collection refreshes a persisted runtime origin when workspace metadata changes', async t => {
	const root = fs.mkdtempSync(path.join(process.cwd(), 'query-origin-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const dir = path.join(root, '.copilot', 'session-state', 'synthetic');
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, 'events.jsonl');
	const metadata = path.join(dir, 'workspace.yaml');
	fs.writeFileSync(file, '{"type":"user.message","data":{"content":"searchable zebra"}}\n');
	const index = createEmptyIndex();
	const collect = async () => {
		const result = await collectSearchSources([file], { index });
		updateSearchIndex(index, result.sources, { pruneFiles: result.liveFiles });
		return result;
	};
	await collect();
	assert.equal(searchIndex(index, { text: 'zebra', editor: 'JetBrains' }).sessionsMatched, 0);
	fs.writeFileSync(metadata, 'client_name: copilot-intellij\n');
	assert.equal((await collect()).sources.length, 1);
	assert.equal(searchIndex(index, { text: 'zebra', editor: 'JetBrains' }).sessionsMatched, 1);
	fs.rmSync(metadata);
	assert.equal((await collect()).sources.length, 0, 'unavailable metadata keeps the verified label');
	fs.writeFileSync(metadata, 'client_name: [broken\n');
	assert.equal((await collect()).sources.length, 0, 'malformed metadata is not evidence of a changed origin');
	fs.writeFileSync(metadata, 'client_name: vscode-agent-host\n');
	assert.equal((await collect()).sources.length, 1, 'a change from one host to another is reindexed');
	assert.equal(searchIndex(index, { text: 'zebra', editor: 'VS Code' }).sessionsMatched, 1);
	assert.equal((await collect()).sources.length, 0, 'an unchanged host is not');
	fs.writeFileSync(metadata, 'client_name: github/cli\n');
	assert.equal((await collect()).sources.length, 1);
	assert.equal(searchIndex(index, { text: 'zebra', editor: 'Copilot CLI' }).sessionsMatched, 1);
});

test('unparseable files are indexed empty and never break the search', async (t) => {
	const dir = makeDir(t);
	const good = writeSession(t, dir, 'good.jsonl', 'searchable walrus prompt', 'answer', 1760000000000);
	const garbage = path.join(dir, 'garbage.jsonl');
	fs.writeFileSync(garbage, 'this is not json\n{"broken":\n');
	const index = createEmptyIndex();
	const collected = await collectSearchSources([good, garbage], { index });
	assert.equal(collected.sources.length, 2);
	const garbageSource = collected.sources.find(s => s.file === garbage)!;
	assert.equal(garbageSource.messages.length, 0);
	updateSearchIndex(index, collected.sources, { pruneFiles: collected.liveFiles });
	const response = searchIndex(index, { text: 'walrus' });
	assert.equal(response.sessionsMatched, 1);
	assert.equal(response.hits[0].sessionFile, good);
});

test('prune drops sessions whose files disappeared from discovery', async (t) => {
	const dir = makeDir(t);
	const a = writeSession(t, dir, 'a.jsonl', 'alpha walrus', 'a', 1760000000000);
	const b = writeSession(t, dir, 'b.jsonl', 'beta walrus', 'b', 1760000000000);
	const index = createEmptyIndex();
	const first = await collectSearchSources([a, b], { index });
	const update = updateSearchIndex(index, first.sources, { pruneFiles: first.liveFiles });
	assert.equal(update.removed, 0);

	// Next run discovers only a: b is pruned from the index.
	const second = await collectSearchSources([a], { index });
	const update2 = updateSearchIndex(index, second.sources, { pruneFiles: second.liveFiles });
	assert.equal(update2.removed, 1);
	const response = searchIndex(index, { text: 'walrus' });
	assert.ok(response.hits.every(h => h.sessionFile === a));
});

// ---------------------------------------------------------------------------
// output shapes
// ---------------------------------------------------------------------------

test('createQueryPayload is JSON-serializable and keeps the shared response shape', async (t) => {
	const dir = makeDir(t);
	const file = writeSession(t, dir, 's.jsonl', 'payload walrus prompt', 'payload answer', 1760000000000);
	const index = createEmptyIndex();
	const collected = await collectSearchSources([file], { index });
	updateSearchIndex(index, collected.sources, { pruneFiles: collected.liveFiles });
	const response = searchIndex(index, buildQueryFromOptions('walrus', { json: true, limit: '5' }));
	const payload = JSON.parse(JSON.stringify(createQueryPayload(response)));
	assert.equal(payload.query.text, 'walrus');
	assert.equal(payload.query.limit, 5);
	assert.equal(payload.sessionsMatched, 1);
	assert.equal(payload.totalMatchingMessages, 1);
	assert.equal(payload.hits[0].sessionFile, file);
	assert.equal(payload.hits[0].role, 'user');
	assert.ok(payload.hits[0].snippet.includes('walrus'));
	assert.ok(payload.indexStats.messages >= 2);
});

test('formatQueryResults prints a header, session rows and snippets; empty results say so', async (t) => {
	const dir = makeDir(t);
	const file = writeSession(t, dir, 's.jsonl', 'formatted walrus prompt here', 'formatted answer', 1760000000000);
	const index = createEmptyIndex();
	const collected = await collectSearchSources([file], { index });
	const update = updateSearchIndex(index, collected.sources, { pruneFiles: collected.liveFiles });
	const response = searchIndex(index, { text: 'walrus' });
	const text = formatQueryResults(response, { indexed: update.indexed, unchanged: 0, removed: update.removed });
	assert.ok(text.includes('Search'));
	assert.ok(text.includes('1 session(s)'));
	assert.ok(text.includes('walrus'));
	assert.ok(text.includes(file), 'the session file path is printed');
	assert.ok(text.includes('this run: 1 indexed'), 'indexing stats are shown');

	const empty = formatQueryResults(searchIndex(createEmptyIndex(), { text: 'walrus' }));
	assert.ok(empty.includes('No matches'));
	assert.ok(empty.includes('index is empty'));
});
