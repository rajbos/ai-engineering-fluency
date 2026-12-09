/**
 * Tests for src/sessionSearchIndex.ts (issue #2808): incremental indexing,
 * fingerprints, pruning, persistence round-trips and content message extraction.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
	compactIndex,
	createEmptyIndex,
	DEFAULT_MAX_INDEXED_SESSIONS,
	deserializeIndex,
	enforceSessionCap,
	extractMessagesFromSessionContent,
	fingerprintKey,
	indexStats,
	loadSearchIndexFromDisk,
	messagesFromTurns,
	pruneIndex,
	saveSearchIndexToDisk,
	SEARCH_INDEX_VERSION,
	sessionNeedsReindex,
	serializeIndex,
	tokenizeForIndex,
	updateSearchIndex,
	type SearchIndexSource,
	type SessionFingerprint,
} from '../sessionSearchIndex';
import { searchIndex } from '../sessionSearch';
import { createEmptyContextRefs } from '../tokenEstimation';
import type { ChatTurn } from '../types';

function stamp(mtimeMs: number, size = 100, activityMs?: number): SessionFingerprint {
	return { mtimeMs, size, ...(activityMs !== undefined ? { activityMs } : {}) };
}

function source(file: string, messages: { role: 'user' | 'assistant'; text: string }[], fingerprint: SessionFingerprint | string, extra: Partial<SearchIndexSource> = {}): SearchIndexSource {
	return {
		file,
		fingerprint,
		editor: 'Claude Code',
		editorId: 'claudecode',
		messages: messages.map((m, i) => ({ ...m, timestamp: '2026-10-08T10:00:00.000Z', model: 'claude-sonnet-4-5', turnNumber: i + 1 })),
		...extra,
	};
}

function makeTurn(turnNumber: number, userMessage: string, assistantResponse: string, timestamp: string | null = '2026-10-08T10:00:00.000Z'): ChatTurn {
	return {
		turnNumber,
		timestamp,
		mode: 'agent',
		userMessage,
		assistantResponse,
		model: 'claude-sonnet-4-5',
		toolCalls: [],
		contextReferences: createEmptyContextRefs(),
		mcpTools: [],
		inputTokensEstimate: 0,
		outputTokensEstimate: 0,
		thinkingTokensEstimate: 0,
	};
}

// ---------------------------------------------------------------------------
// tokenizeForIndex
// ---------------------------------------------------------------------------

test('tokenizeForIndex lowercases, splits on non-word chars and drops single characters', () => {
	assert.deepEqual(tokenizeForIndex('Fix auth.py in C:/src!'), ['fix', 'auth', 'py', 'in', 'src']);
	assert.deepEqual(tokenizeForIndex('a I x42  ok'), ['x42', 'ok']);
	assert.deepEqual(tokenizeForIndex(''), []);
});

// ---------------------------------------------------------------------------
// messagesFromTurns
// ---------------------------------------------------------------------------

test('messagesFromTurns emits one user and one assistant message per non-empty turn', () => {
	const messages = messagesFromTurns([
		makeTurn(1, 'hello there', 'hi!'),
		makeTurn(2, '', 'answer without a visible user message'),
		makeTurn(3, '   ', ''),
	]);
	assert.equal(messages.length, 3);
	assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'assistant']);
	assert.deepEqual(messages.map(m => m.turnNumber), [1, 1, 2]);
	assert.equal(messages[0].model, 'claude-sonnet-4-5');
});

// ---------------------------------------------------------------------------
// indexing + fingerprints
// ---------------------------------------------------------------------------

test('updateSearchIndex indexes new files and skips unchanged fingerprints', () => {
	const index = createEmptyIndex();
	const s = source('/sessions/a.jsonl', [{ role: 'user', text: 'how do migrations work' }], stamp(1000, 50));
	const first = updateSearchIndex(index, [s]);
	assert.deepEqual(first, { indexed: 1, unchanged: 0, removed: 0, capped: 0, messagesIndexed: 1 });

	const second = updateSearchIndex(index, [s]);
	assert.deepEqual(second, { indexed: 0, unchanged: 1, removed: 0, capped: 0, messagesIndexed: 0 });
	assert.equal(indexStats(index).messages, 1);
});

test('a changed fingerprint re-indexes the session and stale postings stop matching', () => {
	const index = createEmptyIndex();
	updateSearchIndex(index, [source('/s/a.jsonl', [{ role: 'user', text: 'old zebra content' }], stamp(1000))]);
	assert.equal(sessionNeedsReindex(index, '/s/a.jsonl', fingerprintKey(stamp(1000))), false);
	assert.equal(sessionNeedsReindex(index, '/s/a.jsonl', fingerprintKey(stamp(2000))), true);

	updateSearchIndex(index, [source('/s/a.jsonl', [{ role: 'user', text: 'new content' }], stamp(2000))]);
	// The old term must no longer have a live posting.
	const zebraPostings = index.terms['zebra'] ?? [];
	const live = zebraPostings.filter(([, , , epoch]) => index.sessions[index.byFile['/s/a.jsonl']].epoch === epoch);
	assert.equal(live.length, 0);
	assert.ok((index.terms['content'] ?? []).length > 0);
});

test('DB-backed sessions fingerprint on their own activity, not the shared database stat', () => {
	// Hosts map a virtual session's last-activity time into the stamp (the CLI's
	// sessionCacheStamp does exactly this), so a moved database mtime alone does not
	// invalidate the session.
	const activityStamp = (activityMs: number) => fingerprintKey({ mtimeMs: activityMs, size: 0 });
	const index = createEmptyIndex();
	updateSearchIndex(index, [source('/db/state.db#ses_1', [{ role: 'user', text: 'hi' }], activityStamp(5000))]);
	assert.equal(sessionNeedsReindex(index, '/db/state.db#ses_1', activityStamp(5000)), false);
	assert.equal(sessionNeedsReindex(index, '/db/state.db#ses_1', activityStamp(6000)), true);
	// fingerprintKey keeps all three fields distinct.
	assert.equal(fingerprintKey({ mtimeMs: 1, size: 2, activityMs: 3 }), '1:2:3');
	assert.notEqual(fingerprintKey(stamp(1, 2, 3)), fingerprintKey(stamp(1, 2, 4)));
});

test('pruneIndex removes sessions whose files are gone', () => {
	const index = createEmptyIndex();
	updateSearchIndex(index, [
		source('/s/a.jsonl', [{ role: 'user', text: 'alpha' }], stamp(1)),
		source('/s/b.jsonl', [{ role: 'user', text: 'beta' }], stamp(2)),
	]);
	const stats = updateSearchIndex(index, [], { pruneFiles: ['/s/a.jsonl'] });
	assert.equal(stats.removed, 1);
	assert.deepEqual(index.sessions.map(s => s.file), ['/s/a.jsonl']);
	assert.equal(index.byFile['/s/b.jsonl'], undefined);
});

test('pruneIndex + compact keeps queries correct for surviving sessions', () => {
	const index = createEmptyIndex();
	updateSearchIndex(index, [
		source('/s/a.jsonl', [{ role: 'user', text: 'keep this term' }], stamp(1)),
		source('/s/b.jsonl', [{ role: 'user', text: 'drop this term' }], stamp(2)),
	]);
	pruneIndex(index, new Set(['/s/a.jsonl']));
	compactIndex(index);
	assert.equal(index.terms['drop'], undefined);
	assert.ok(index.terms['keep']);
});

test('recency cap keeps the most recently active sessions and drops the rest', () => {
	const index = createEmptyIndex();
	const sessions = [1, 2, 3, 4, 5].map(i => source(`/s/s${i}.jsonl`, [
		{ role: 'user', text: `term${i} payload` },
	], stamp(1000 + i), { lastInteraction: `2026-10-0${i}T00:00:00.000Z` }));
	const stats = updateSearchIndex(index, sessions, { maxSessions: 3 });
	assert.equal(stats.capped, 2);
	assert.deepEqual(index.sessions.map(s => s.file).sort(), ['/s/s3.jsonl', '/s/s4.jsonl', '/s/s5.jsonl'], 'the three newest survive');
	assert.deepEqual(Object.keys(index.byFile).sort(), ['/s/s3.jsonl', '/s/s4.jsonl', '/s/s5.jsonl']);
	// Dropped sessions' postings are removed eagerly (ordinals rewritten, no aliasing).
	assert.equal(searchIndex(index, { text: 'term1' }).totalMatchingMessages, 0);
	assert.equal(searchIndex(index, { text: 'term5' }).totalMatchingMessages, 1);
	assert.equal(index.terms['term1'], undefined, 'dropped session postings removed');
	assert.ok(index.terms['term5']);
	compactIndex(index);
	assert.ok(index.terms['term5'], 'compaction keeps live postings');
});

test('recency cap ranks by message timestamps when lastInteraction is unknown', () => {
	const index = createEmptyIndex();
	const old = source('/s/old.jsonl', [{ role: 'user', text: 'ancient alpha' }], stamp(1));
	old.messages[0].timestamp = '2025-01-01T00:00:00.000Z';
	const fresh = source('/s/new.jsonl', [{ role: 'user', text: 'modern beta' }], stamp(2));
	fresh.messages[0].timestamp = '2026-11-01T00:00:00.000Z';
	const stats = updateSearchIndex(index, [old, fresh], { maxSessions: 1 });
	assert.equal(stats.capped, 1);
	assert.deepEqual(index.sessions.map(s => s.file), ['/s/new.jsonl']);
});

test('recency cap: maxSessions 0 disables it, and the default cap is a no-op below the limit', () => {
	const index = createEmptyIndex();
	const sessions = [1, 2, 3].map(i => source(`/s/s${i}.jsonl`, [{ role: 'user', text: `cap term${i}` }], stamp(i)));
	const uncapped = updateSearchIndex(index, sessions, { maxSessions: 0 });
	assert.equal(uncapped.capped, 0);
	assert.equal(index.sessions.length, 3);
	// Default cap (DEFAULT_MAX_INDEXED_SESSIONS) leaves a small index untouched.
	const defaulted = updateSearchIndex(index, [], { maxSessions: DEFAULT_MAX_INDEXED_SESSIONS });
	assert.equal(defaulted.capped, 0);
	assert.equal(enforceSessionCap(index), 0, 'default cap does not touch a 3-session index');
	assert.ok(DEFAULT_MAX_INDEXED_SESSIONS >= 1000, 'default cap is a real bound, not a token number');
});

test('indexSession replaces the session entry in place (ordinal stable)', () => {
	const index = createEmptyIndex();
	updateSearchIndex(index, [source('/s/a.jsonl', [{ role: 'user', text: 'one' }], stamp(1))]);
	updateSearchIndex(index, [source('/s/a.jsonl', [{ role: 'user', text: 'two words' }], stamp(2))]);
	assert.equal(index.sessions.length, 1);
	assert.equal(index.sessions[0].messages.length, 1);
	assert.equal(index.sessions[0].epoch, 2);
});

// ---------------------------------------------------------------------------
// persistence
// ---------------------------------------------------------------------------

test('serialize/deserialize round-trips the index', () => {
	const index = createEmptyIndex();
	updateSearchIndex(index, [
		source('/s/a.jsonl', [{ role: 'user', text: 'round trip me' }], stamp(1), { repository: 'owner/repo', workspacePath: '/code/repo', title: 'T' }),
	]);
	const restored = deserializeIndex(serializeIndex(index));
	assert.equal(restored.version, SEARCH_INDEX_VERSION);
	assert.equal(restored.sessions.length, 1);
	assert.equal(restored.byFile['/s/a.jsonl'], 0);
	assert.equal(restored.sessions[0].repository, 'owner/repo');
	assert.ok((restored.terms['round'] ?? []).length === 1);
});

test('deserializeIndex returns an empty index for missing, corrupt or wrong-version data', () => {
	assert.equal(deserializeIndex(undefined).sessions.length, 0);
	assert.equal(deserializeIndex('').sessions.length, 0);
	assert.equal(deserializeIndex('not json').sessions.length, 0);
	assert.equal(deserializeIndex('{"version":999,"sessions":[]}').sessions.length, 0);
	assert.equal(deserializeIndex('{"version":1,"sessions":[{"file":42}]}').sessions.length, 0);
	// Postings pointing at non-existent sessions are dropped.
	const hostile = deserializeIndex(JSON.stringify({
		version: SEARCH_INDEX_VERSION,
		sessions: [],
		byFile: {},
		terms: { evil: [[5, 0, 1, 1], 'junk', [0, 0, 1]] },
	}));
	assert.equal(hostile.terms['evil'], undefined);
});

test('save/load to disk round-trips and compacts stale postings', async () => {
	const dir = fs.mkdtempSync(path.join(__dirname, 'search-index-disk-'));
	try {
		const indexPath = path.join(dir, 'search-index.json');
		const index = createEmptyIndex();
		updateSearchIndex(index, [source('/s/a.jsonl', [{ role: 'user', text: 'persisted zebra' }], stamp(1))]);
		updateSearchIndex(index, [source('/s/a.jsonl', [{ role: 'user', text: 'replaced' }], stamp(2))]);
		await saveSearchIndexToDisk(index, indexPath);

		const loaded = await loadSearchIndexFromDisk(indexPath);
		assert.equal(loaded.sessions.length, 1);
		assert.equal(loaded.sessions[0].fingerprint, fingerprintKey(stamp(2)));
		// The stale 'zebra' posting was compacted away at save time.
		assert.equal(loaded.terms['zebra'], undefined);
		assert.ok(loaded.terms['replaced']);

		assert.equal((await loadSearchIndexFromDisk(path.join(dir, 'missing.json'))).sessions.length, 0);
		fs.writeFileSync(path.join(dir, 'corrupt.json'), '{oops');
		assert.equal((await loadSearchIndexFromDisk(path.join(dir, 'corrupt.json'))).sessions.length, 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// extractMessagesFromSessionContent
// ---------------------------------------------------------------------------

test('extractMessagesFromSessionContent parses VS Code JSON sessions (requests)', async () => {
	const content = JSON.stringify({
		requests: [
			{
				requestId: 'r1',
				timestamp: '2026-10-08T10:00:00.000Z',
				modelId: 'copilot/gpt-4o',
				message: { text: 'explain the auth middleware' },
				response: [{ kind: 'markdownContent', content: { value: 'It checks tokens.' } }],
			},
		],
	});
	const messages = await extractMessagesFromSessionContent('/x/session.json', content);
	assert.deepEqual(messages.map(m => m.role), ['user', 'assistant']);
	assert.equal(messages[0].text, 'explain the auth middleware');
	assert.equal(messages[1].text, 'It checks tokens.');
	assert.equal(messages[0].timestamp, '2026-10-08T10:00:00.000Z');
	assert.ok(messages[0].model?.includes('gpt-4o'));
});

test('extractMessagesFromSessionContent parses VS Code delta JSONL via state reconstruction', async () => {
	const lines = [
		{ kind: 0, v: { version: 3, requests: [] } },
		{ kind: 2, k: ['requests'], v: { timestamp: 1760000000000, modelId: 'm1', message: { text: 'delta prompt about migrations' }, response: [{ kind: 'markdownContent', content: { value: 'delta answer' } }] } },
	].map(l => JSON.stringify(l)).join('\n');
	const messages = await extractMessagesFromSessionContent('/x/s.jsonl', lines);
	assert.deepEqual(messages.map(m => m.role), ['user', 'assistant']);
	assert.equal(messages[0].text, 'delta prompt about migrations');
	assert.equal(messages[0].timestamp, new Date(1760000000000).toISOString());
});

test('extractMessagesFromSessionContent parses Copilot CLI event JSONL', async () => {
	const lines = [
		JSON.stringify({ type: 'session.start', timestamp: '2026-10-08T09:00:00Z', data: {} }),
		JSON.stringify({ type: 'user.message', timestamp: '2026-10-08T09:01:00Z', data: { content: 'fix the login bug' } }),
		JSON.stringify({ type: 'assistant.message', timestamp: '2026-10-08T09:01:30Z', data: { content: 'Patched auth.py.', model: 'copilot/claude-sonnet-4.5' } }),
		JSON.stringify({ type: 'tool.execution_start', timestamp: '2026-10-08T09:01:31Z', data: { toolName: 'edit' } }),
	].join('\n');
	const messages = await extractMessagesFromSessionContent('/x/events.jsonl', lines);
	assert.deepEqual(messages.map(m => m.role), ['user', 'assistant']);
	assert.equal(messages[0].text, 'fix the login bug');
	assert.equal(messages[1].model, 'copilot/claude-sonnet-4.5');
	assert.equal(messages[1].turnNumber, 1);
});

test('extractMessagesFromSessionContent degrades gracefully on garbage, empty and pointer files', async () => {
	assert.deepEqual(await extractMessagesFromSessionContent('/x/a.jsonl', 'not json\n{bad'), []);
	assert.deepEqual(await extractMessagesFromSessionContent('/x/a.json', ''), []);
	assert.deepEqual(await extractMessagesFromSessionContent('/x/a.json', '{"requests":"nope"}'), []);
	// UUID pointer file: a small JSON holding just the real file's name.
	assert.deepEqual(await extractMessagesFromSessionContent('/x/b.json', JSON.stringify('550e8400-e29b-41d4-a716-446655440000')), []);
});

test('session text containing __proto__ and other unsafe keys indexes and searches safely', () => {
	const index = createEmptyIndex();
	updateSearchIndex(index, [source('/s/p.jsonl', [
		{ role: 'user', text: 'the __proto__ key, constructor and prototype must not pollute the index' },
	], stamp(1))]);
	assert.equal(index.terms['__proto__'], undefined, 'unsafe keys are never indexed');
	const response = searchIndex(index, { text: 'pollute' });
	assert.equal(response.totalMatchingMessages, 1);
	assert.equal(response.hits[0].snippet.includes('pollute'), true);
	// The unsafe keys also survive a disk round-trip without breaking lookups.
	const restored = deserializeIndex(serializeIndex(index));
	assert.equal(restored.terms['__proto__'], undefined);
	assert.equal(searchIndex(restored, { text: 'pollute' }).totalMatchingMessages, 1);
});

// ---------------------------------------------------------------------------
// performance sanity: 100k messages
// ---------------------------------------------------------------------------

test('indexing 100k messages and querying them stays well under a second', () => {
	const index = createEmptyIndex();
	const sources: SearchIndexSource[] = [];
	const SESSIONS = 200;
	const MESSAGES_PER_SESSION = 500; // 100k messages total
	for (let s = 0; s < SESSIONS; s++) {
		const messages: { role: 'user' | 'assistant'; text: string }[] = [];
		for (let m = 0; m < MESSAGES_PER_SESSION; m++) {
			const text = (s === 0 && m < 5)
				? `rare zebra sighting number ${m} in session zero`
				: `ordinary message ${m} about topic${m % 20} in session ${s}`;
			messages.push({ role: m % 2 === 0 ? 'user' : 'assistant', text });
		}
		sources.push(source(`/sessions/s${s}.jsonl`, messages, stamp(1000 + s, 1234), { editor: 'VS Code', editorId: 'vscode' }));
	}
	const buildStart = performance.now();
	updateSearchIndex(index, sources);
	const buildMs = performance.now() - buildStart;
	assert.equal(indexStats(index).messages, 100_000);

	const queryStart = performance.now();
	const rare = searchIndex(index, { text: 'zebra' });
	const common = searchIndex(index, { text: 'ordinary topic3' });
	const queryMs = performance.now() - queryStart;

	assert.equal(rare.hits.length, 5);
	assert.ok(common.hits.length > 0);
	assert.ok(queryMs < 1000, `two queries over 100k messages took ${queryMs.toFixed(1)}ms (budget 1000ms); build took ${buildMs.toFixed(1)}ms`);
});
