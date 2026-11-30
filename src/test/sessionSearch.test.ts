/**
 * Tests for src/sessionSearch.ts (issue #2808): query parsing, ranking
 * (term frequency + recency), filters, snippets and empty-data handling.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import {
	createEmptyIndex,
	updateSearchIndex,
	type SearchIndexSource,
} from '../sessionSearchIndex';
import {
	DEFAULT_SEARCH_LIMIT,
	makeSnippet,
	parseQueryText,
	parseSinceValue,
	searchIndex,
	type SessionSearchQuery,
} from '../sessionSearch';

const NOW = new Date('2026-10-08T12:00:00.000Z');

function daysAgo(days: number): string {
	return new Date(NOW.getTime() - days * 86_400_000).toISOString();
}

interface SessionSpec {
	file: string;
	editor?: string;
	editorId?: string;
	repository?: string;
	workspacePath?: string;
	title?: string;
	lastInteraction?: string | null;
	messages: { role: 'user' | 'assistant'; text: string; timestamp?: string | null; model?: string | null }[];
}

function buildIndex(specs: SessionSpec[]) {
	const index = createEmptyIndex();
	const sources: SearchIndexSource[] = specs.map((spec, i) => ({
		file: spec.file,
		fingerprint: { mtimeMs: 1000 + i, size: 10 },
		editor: spec.editor ?? 'Claude Code',
		editorId: spec.editorId ?? 'claudecode',
		...(spec.repository ? { repository: spec.repository } : {}),
		...(spec.workspacePath ? { workspacePath: spec.workspacePath } : {}),
		...(spec.title ? { title: spec.title } : {}),
		lastInteraction: spec.lastInteraction ?? null,
		messages: spec.messages.map((m, j) => ({
			role: m.role,
			text: m.text,
			timestamp: m.timestamp ?? null,
			model: m.model ?? null,
			turnNumber: j + 1,
		})),
	}));
	updateSearchIndex(index, sources, { now: NOW });
	return index;
}

function query(index: ReturnType<typeof buildIndex>, q: Partial<SessionSearchQuery>): ReturnType<typeof searchIndex> {
	return searchIndex(index, { text: '', ...q, now: NOW });
}

// ---------------------------------------------------------------------------
// parseSinceValue / parseQueryText
// ---------------------------------------------------------------------------

test('parseSinceValue handles relative durations, ISO dates, epochs and rejects garbage', () => {
	assert.equal(parseSinceValue(undefined, NOW), null);
	assert.equal(parseSinceValue('nope', NOW), null);
	assert.equal(parseSinceValue('30d', NOW)!.toISOString(), new Date(NOW.getTime() - 30 * 86_400_000).toISOString());
	assert.equal(parseSinceValue('24h', NOW)!.toISOString(), new Date(NOW.getTime() - 24 * 3_600_000).toISOString());
	assert.equal(parseSinceValue('2w', NOW)!.toISOString(), new Date(NOW.getTime() - 14 * 86_400_000).toISOString());
	assert.equal(parseSinceValue('2026-01-01', NOW)!.toISOString(), '2026-01-01T00:00:00.000Z');
	assert.equal(parseSinceValue(NOW.getTime(), NOW)!.getTime(), NOW.getTime());
	assert.equal(parseSinceValue(NOW, NOW)!.getTime(), NOW.getTime());
});

test('parseQueryText splits bare terms from "quoted phrases"', () => {
	assert.deepEqual(parseQueryText('auth.py "database migration"'), {
		terms: ['auth', 'py'],
		phrases: ['database migration'],
	});
	assert.deepEqual(parseQueryText('  '), { terms: [], phrases: [] });
});

// ---------------------------------------------------------------------------
// basic search + ranking
// ---------------------------------------------------------------------------

test('searchIndex returns matching hits with session metadata and snippets', () => {
	const index = buildIndex([
		{ file: '/s/a.jsonl', repository: 'owner/repo', messages: [
			{ role: 'user', text: 'how do we handle the database migration in auth.py?', timestamp: daysAgo(1) },
			{ role: 'assistant', text: 'The migration moves the auth table first.', timestamp: daysAgo(1) },
		] },
		{ file: '/s/b.jsonl', messages: [{ role: 'user', text: 'unrelated lunch plans', timestamp: daysAgo(2) }] },
	]);
	const response = query(index, { text: 'migration' });
	assert.equal(response.totalMatchingMessages, 2);
	assert.equal(response.sessionsMatched, 1);
	assert.equal(response.hits.length, 2);
	assert.equal(response.hits[0].sessionFile, '/s/a.jsonl');
	assert.equal(response.hits[0].repository, 'owner/repo');
	assert.ok(response.hits[0].snippet.includes('migration'));
	assert.deepEqual(response.hits[0].matchedTerms, ['migration']);
	assert.equal(response.indexStats.sessions, 2);
});

test('ranking prefers higher term frequency over a single mention', () => {
	const index = buildIndex([
		{ file: '/s/once.jsonl', messages: [{ role: 'user', text: 'zebra appears once here', timestamp: daysAgo(1) }] },
		{ file: '/s/many.jsonl', messages: [{ role: 'user', text: 'zebra zebra zebra zebra', timestamp: daysAgo(1) }] },
	]);
	const response = query(index, { text: 'zebra' });
	assert.equal(response.hits[0].sessionFile, '/s/many.jsonl');
});

test('ranking breaks score ties by recency (newest first)', () => {
	const index = buildIndex([
		{ file: '/s/old.jsonl', messages: [{ role: 'user', text: 'same zebra text', timestamp: daysAgo(40) }] },
		{ file: '/s/new.jsonl', messages: [{ role: 'user', text: 'same zebra text', timestamp: daysAgo(1) }] },
	]);
	const response = query(index, { text: 'zebra' });
	// Same tf-idf term score; the recency boost puts the newer message first.
	assert.ok(response.hits[0].score > response.hits[1].score);
	assert.equal(response.hits[0].sessionFile, '/s/new.jsonl');
});

test('multiple terms are OR-matched and matchedTerms lists what hit', () => {
	const index = buildIndex([
		{ file: '/s/a.jsonl', messages: [
			{ role: 'user', text: 'migrations and auth', timestamp: daysAgo(1) },
			{ role: 'user', text: 'only auth here', timestamp: daysAgo(1) },
		] },
	]);
	const response = query(index, { text: 'migrations auth' });
	assert.equal(response.totalMatchingMessages, 2);
	assert.deepEqual(response.hits.find(h => h.messageIndex === 0)!.matchedTerms.sort(), ['auth', 'migrations']);
	assert.deepEqual(response.hits.find(h => h.messageIndex === 1)!.matchedTerms, ['auth']);
});

test('quoted phrases match verbatim and outrank bare terms', () => {
	const index = buildIndex([
		{ file: '/s/a.jsonl', messages: [{ role: 'user', text: 'the database migration broke auth.py', timestamp: daysAgo(1) }] },
		{ file: '/s/b.jsonl', messages: [{ role: 'user', text: 'database migration database migration database migration', timestamp: daysAgo(1) }] },
	]);
	const response = query(index, { text: '"database migration"' });
	assert.equal(response.totalMatchingMessages, 2);
	assert.equal(response.hits[0].sessionFile, '/s/a.jsonl', 'the exact phrase beats triple bare-term tf');
});

test('limit caps the returned hits but counts all matches', () => {
	const index = buildIndex([
		{ file: '/s/a.jsonl', messages: Array.from({ length: 10 }, (_, i) => ({ role: 'user' as const, text: `hit number ${i} zebra`, timestamp: daysAgo(1) })) },
	]);
	const response = query(index, { text: 'zebra', limit: 3 });
	assert.equal(response.hits.length, 3);
	assert.equal(response.totalMatchingMessages, 10);
	assert.equal(response.query.limit, 3);
});

test('default limit is DEFAULT_SEARCH_LIMIT', () => {
	const index = buildIndex([
		{ file: '/s/a.jsonl', messages: Array.from({ length: 80 }, (_, i) => ({ role: 'user' as const, text: `hit ${i} zebra`, timestamp: daysAgo(1) })) },
	]);
	assert.equal(query(index, { text: 'zebra' }).hits.length, DEFAULT_SEARCH_LIMIT);
});

// ---------------------------------------------------------------------------
// filters
// ---------------------------------------------------------------------------

test('--editor filter matches id, display name and substrings, case-insensitively', () => {
	const index = buildIndex([
		{ file: '/s/cc.jsonl', editor: 'Claude Code', editorId: 'claudecode', messages: [{ role: 'user', text: 'zebra', timestamp: daysAgo(1) }] },
		{ file: '/s/vs.jsonl', editor: 'VS Code', editorId: 'vscode', messages: [{ role: 'user', text: 'zebra', timestamp: daysAgo(1) }] },
	]);
	for (const editor of ['claudecode', 'Claude Code', 'claude']) {
		const response = query(index, { text: 'zebra', editor });
		assert.deepEqual(response.hits.map(h => h.sessionFile), ['/s/cc.jsonl'], `editor=${editor}`);
	}
	assert.equal(query(index, { text: 'zebra', editor: 'vscode' }).hits[0].sessionFile, '/s/vs.jsonl');
	assert.equal(query(index, { text: 'zebra', editor: 'gemini' }).totalMatchingMessages, 0);
});

test('--repo filter matches repository or workspace path substring', () => {
	const index = buildIndex([
		{ file: '/s/a.jsonl', repository: 'github.com/rajbos/ai-engineering-fluency', workspacePath: '/code/ai-fluency', messages: [{ role: 'user', text: 'zebra', timestamp: daysAgo(1) }] },
		{ file: '/s/b.jsonl', repository: 'github.com/other/project', messages: [{ role: 'user', text: 'zebra', timestamp: daysAgo(1) }] },
	]);
	assert.equal(query(index, { text: 'zebra', repo: 'rajbos' }).hits[0].sessionFile, '/s/a.jsonl');
	assert.equal(query(index, { text: 'zebra', repo: 'ai-fluency' }).hits[0].sessionFile, '/s/a.jsonl', 'workspace path also matches');
	assert.equal(query(index, { text: 'zebra', repo: 'nonexistent' }).totalMatchingMessages, 0);
});

test('--since filter keeps only recent messages (message time, session fallback)', () => {
	const index = buildIndex([
		{ file: '/s/a.jsonl', lastInteraction: daysAgo(2), messages: [
			{ role: 'user', text: 'old zebra', timestamp: daysAgo(60) },
			{ role: 'user', text: 'new zebra', timestamp: daysAgo(2) },
			{ role: 'user', text: 'undated zebra', timestamp: null },
		] },
	]);
	const response = query(index, { text: 'zebra', since: '30d' });
	// 'undated zebra' falls back to the session lastInteraction (2 days ago) and passes;
	// 'old zebra' (60 days ago) does not.
	assert.deepEqual(response.hits.map(h => h.messageIndex).sort(), [1, 2]);
	assert.equal(response.query.since, new Date(NOW.getTime() - 30 * 86_400_000).toISOString());
});

test('--role filter keeps only the requested role', () => {
	const index = buildIndex([
		{ file: '/s/a.jsonl', messages: [
			{ role: 'user', text: 'zebra question', timestamp: daysAgo(1) },
			{ role: 'assistant', text: 'zebra answer', timestamp: daysAgo(1) },
		] },
	]);
	assert.deepEqual(query(index, { text: 'zebra', role: 'user' }).hits.map(h => h.role), ['user']);
	assert.deepEqual(query(index, { text: 'zebra', role: 'assistant' }).hits.map(h => h.role), ['assistant']);
});

// ---------------------------------------------------------------------------
// snippets
// ---------------------------------------------------------------------------

test('makeSnippet centers on the earliest match and elides long text', () => {
	const text = 'x'.repeat(200) + ' needle ' + 'y'.repeat(200);
	const snippet = makeSnippet(text, ['needle']);
	assert.ok(snippet.includes('needle'));
	assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
	assert.ok(snippet.length <= 170);
});

test('makeSnippet collapses whitespace and prefers phrases', () => {
	const snippet = makeSnippet('line one\nline two\nthe exact phrase is here\nline four', [], ['exact phrase']);
	assert.ok(snippet.includes('the exact phrase is here'));
	assert.ok(!snippet.includes('\n'));
});

test('makeSnippet falls back to the head when nothing matches', () => {
	assert.equal(makeSnippet('short text', ['absent']), 'short text');
});

// ---------------------------------------------------------------------------
// empty data
// ---------------------------------------------------------------------------

test('empty query text and empty index return empty results, not errors', () => {
	const index = buildIndex([{ file: '/s/a.jsonl', messages: [{ role: 'user', text: 'zebra', timestamp: daysAgo(1) }] }]);
	assert.equal(query(index, { text: '   ' }).totalMatchingMessages, 0);
	assert.equal(query(index, { text: '!!!' }).totalMatchingMessages, 0, 'no tokens');

	const empty = createEmptyIndex();
	const response = query(empty, { text: 'zebra' });
	assert.deepEqual(response.hits, []);
	assert.equal(response.totalMatchingMessages, 0);
	assert.equal(response.sessionsMatched, 0);
	assert.deepEqual(response.indexStats, { sessions: 0, messages: 0, terms: 0 });
});

test('sessions indexed with zero messages (adapter without turns) never match but do not break search', () => {
	const index = buildIndex([
		{ file: '/s/empty.jsonl', messages: [] },
		{ file: '/s/full.jsonl', messages: [{ role: 'user', text: 'zebra', timestamp: daysAgo(1) }] },
	]);
	const response = query(index, { text: 'zebra' });
	assert.equal(response.sessionsMatched, 1);
	assert.equal(response.indexStats.sessions, 2, 'the empty session is still counted in the index');
	assert.equal(response.hits[0].sessionFile, '/s/full.jsonl');
});
