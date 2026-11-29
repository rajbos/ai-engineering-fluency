import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { SessionFileCache } from '../../../src/types';
import { workItemInputs } from '../../src/workItemsPanel';

const NOW = new Date('2026-11-29T12:00:00Z');

function cached(extra: Partial<SessionFileCache>): SessionFileCache {
	return { tokens: 100, interactions: 2, modelUsage: {}, mtime: 0, ...extra };
}

function host(entries: Record<string, SessionFileCache | undefined>) {
	return {
		getCachedSession: (file: string) => entries[file],
		getEditorName: (file: string) => (file.startsWith('cli') ? 'Copilot CLI' : 'Claude Code'),
	};
}

test('workItemInputs: maps a cached session, preferring actual tokens and dropping an empty repository', () => {
	const inputs = workItemInputs(host({
		a: cached({ title: 'Fix crash', repository: 'acme/widget', firstInteraction: '2026-11-28T09:00:00Z', lastInteraction: '2026-11-29T11:00:00Z', actualTokens: 500 }),
		cli: cached({ repository: '', lastInteraction: '2026-11-20T00:00:00Z' }),
	}), ['a', 'cli'], NOW);
	assert.deepEqual(inputs, [
		{ sessionFile: 'a', editor: 'Claude Code', title: 'Fix crash', repository: 'acme/widget', firstInteraction: '2026-11-28T09:00:00Z', lastInteraction: '2026-11-29T11:00:00Z', tokens: 500, interactions: 2 },
		{ sessionFile: 'cli', editor: 'Copilot CLI', title: undefined, repository: undefined, firstInteraction: undefined, lastInteraction: '2026-11-20T00:00:00Z', tokens: 100, interactions: 2 },
	]);
});

test('workItemInputs: leaves out uncached, undated and out-of-window sessions', () => {
	const inputs = workItemInputs(host({
		inside: cached({ lastInteraction: '2026-10-30T12:00:00Z' }),
		outside: cached({ lastInteraction: '2026-10-30T11:59:59Z' }),
		undated: cached({ lastInteraction: null }),
		broken: cached({ lastInteraction: 'not a date' }),
	}), ['inside', 'outside', 'undated', 'broken', 'missing'], NOW);
	assert.deepEqual(inputs.map(i => i.sessionFile), ['inside']);
	assert.deepEqual(workItemInputs(host({ outside: cached({ lastInteraction: '2026-10-30T11:59:59Z' }) }), ['outside'], NOW, 31).map(i => i.sessionFile), ['outside']);
});
