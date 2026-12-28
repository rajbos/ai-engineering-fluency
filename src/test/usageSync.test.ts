import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	apportion,
	dedupeUsageRows,
	mergeUsageRows,
	parseUsageSyncFile,
	serializeUsageSyncFile,
	syncEnvironmentId,
	syncParentSessionId,
	syncSessionId,
	syncTitle,
	usageSyncPath,
	withSessionDetails,
	type UsageSyncFile,
	type UsageSyncRow,
} from '../usageSync';

function row(session: string, day: string, tokens: number, extra: Partial<UsageSyncRow> = {}): UsageSyncRow {
	return { session, day, editor: 'Claude Code', interactions: 1, tokens, costUsd: 0.1, models: { m: { inputTokens: tokens, outputTokens: 0 } }, ...extra };
}

const UUID = '0b9e7a52-1c7d-4f4e-9a51-2f1d3c4b5a69';

test('a session has one ID wherever its log is mounted, and the ID holds no path', () => {
	const host = syncSessionId(`C:\\Users\\alice\\.claude\\projects\\C--code-secret\\${UUID}.jsonl`, 'C:\\Users\\alice');
	const container = syncSessionId(`/home/node/.claude/projects/-workspaces-secret/${UUID}.jsonl`, '/home/node');
	assert.equal(host, container);
	assert.match(host, /^[0-9a-f]{24}$/);
});

test('a log keeps its ID in a folder with a UUID in its name, and when WSL is read from Windows', () => {
	const other = '9c1f3a77-2b5d-4c8e-8f60-6a7b8c9d0e1f';
	assert.equal(syncSessionId(`/home/a/.claude/projects/-tmp-${other}/${UUID}.jsonl`, '/home/a'), syncSessionId(`/home/a/.claude/projects/p/${UUID}.jsonl`, '/home/a'));

	const log = '.vibe/logs/session/session_20261201_100000_0b9e7a52/meta.json';
	const inside = syncSessionId(`/home/a/${log}`, '/home/a');
	for (const distro of ['\\\\wsl$\\Ubuntu\\home\\a\\', '\\\\wsl.localhost\\Debian\\root\\']) {
		assert.equal(syncSessionId(distro + log.replace(/\//g, '\\'), 'C:\\Users\\a'), inside, distro);
	}
});

test('a sub-agent log has another ID than its parent session', () => {
	const base = `/home/a/.claude/projects/p/${UUID}`;
	assert.notEqual(syncSessionId(`${base}.jsonl`, '/home/a'), syncSessionId(`${base}/subagents/agent-1.jsonl`, '/home/a'));
});

test('a sub-agent log names its parent session, however deep it is stored', () => {
	const parent = syncSessionId(`/home/a/.claude/projects/p/${UUID}.jsonl`, '/home/a');
	assert.equal(syncParentSessionId(`/root/.claude/projects/q/${UUID}/subagents/workflows/w1/agent-1.jsonl`, '/root'), parent);
	assert.equal(syncParentSessionId(`C:\\Users\\a\\.claude\\projects\\p\\${UUID}\\subagents\\agent-1.jsonl`, 'C:\\Users\\a'), parent);
	assert.equal(syncParentSessionId(`/home/a/.claude/projects/p/${UUID}.jsonl`, '/home/a'), undefined);
	assert.equal(syncParentSessionId(`/home/subagents/.claude/projects/p/${UUID}.jsonl`, '/home/subagents'), undefined);
});

test('a title is one line of limited length, and an empty one is left out', () => {
	assert.equal(syncTitle(' Repair\n\u001b login '), 'Repair login');
	assert.equal(syncTitle('é'.repeat(120)), 'é'.repeat(120));
	assert.equal(syncTitle('😀'.repeat(121)), `${'😀'.repeat(119)}…`);
	for (const empty of [undefined, '', ' \n']) { assert.equal(syncTitle(empty), undefined); }
});

test('session details are on the last day only, and unknown ones are left out', () => {
	const rows = [row('a', '2026-12-02', 1), row('a', '2026-11-30', 1)];
	assert.deepEqual(withSessionDetails(rows, { title: 'T', lastActivity: undefined }), [{ ...rows[0], title: 'T' }, rows[1]]);
	assert.deepEqual(withSessionDetails([], { title: 'T' }), []);
});

test('a session has one ID in every form its tool stores it in', () => {
	const forms: Record<string, string[]> = {
		copilot: [`.copilot/session-state/${UUID}/events.jsonl`, `.copilot/session-store.db#${UUID}`, `.copilot/session-state/${UUID}.jsonl`, `.copilot/session-state/${UUID.toUpperCase()}.json`],
		codex: [`.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-${UUID}.jsonl`, `.codex/archived_sessions/rollout-2026-12-01T10-00-00-${UUID}.jsonl`, `.codex/state_5.sqlite#${UUID}`],
		vscode: [`.config/Code/User/workspaceStorage/abc/chatSessions/${UUID}.json`, `.config/Code/User/workspaceStorage/abc/chatSessions/${UUID}.jsonl`],
		opencode: ['.local/share/opencode/storage/session/global/ses_4aBc9.json', '.local/share/opencode/opencode.db#ses_4aBc9'],
	};
	const ids = Object.entries(forms).map(([tool, files]) => {
		const found = new Set(files.flatMap(file => [syncSessionId(`/home/a/${file}`, '/home/a'), syncSessionId(`C:\\Users\\b\\${file.replace(/\//g, '\\')}`, 'C:\\Users\\b')]));
		assert.equal(found.size, 1, tool);
		return [...found][0];
	});
	assert.equal(new Set(ids).size, 4, 'and tools never share one');
	assert.notEqual(syncSessionId('/h/opencode/opencode.db#ses_4aBc9', '/h'), syncSessionId('/h/opencode/opencode.db#ses_4aBc8', '/h'));
});

test('a session file without a UUID is identified by its path below the home folder', () => {
	const inHome = syncSessionId('/home/a/.gemini/tmp/x/chats/session-1.json', '/home/a');
	assert.equal(inHome, syncSessionId('/root/.gemini/tmp/x/chats/session-1.json', '/root/'));
	assert.notEqual(inHome, syncSessionId('/home/a/.gemini/tmp/y/chats/session-1.json', '/home/a'));
});

test('environment IDs are safe path segments and stay distinct for look-alike names', () => {
	for (const name of ['My Laptop', '../../etc', 'ünï', '', 'x'.repeat(200)]) {
		assert.match(syncEnvironmentId(name), /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
	}
	assert.notEqual(syncEnvironmentId('my laptop'), syncEnvironmentId('my-laptop'));
	assert.equal(usageSyncPath('box-1', '2026-12'), 'usage/v1/box-1/2026-12.json');
});

test('turns are split over days without adding or losing any', () => {
	assert.deepEqual(apportion(3, [2, 2]), [2, 1]);
	assert.deepEqual(apportion(2, [1, 1, 1, 1]), [1, 1, 0, 0]);
	assert.deepEqual(apportion(7, [3, 0, 4]), [3, 0, 4], 'an exact split is left alone');
	assert.deepEqual(apportion(0, [1, 1]), [0, 0]);
	assert.deepEqual(apportion(1, [0, 0, 0], [0.3, 0.4, 0.3]), [0, 1, 0], 'weights that rounded to 0 lose nothing');
	assert.deepEqual(apportion(5, [0, 0], [0, 0]), [3, 2]);
	assert.deepEqual(apportion(0, [0, 0]), [0, 0]);
	assert.deepEqual(apportion(5, []), []);
});

test('duplicate rows keep the highest count, whatever their order', () => {
	const low = row('a', '2026-12-01', 10);
	const high = row('a', '2026-12-01', 20);
	assert.deepEqual(dedupeUsageRows([low, high]), [high]);
	assert.deepEqual(dedupeUsageRows([high, low]), [high]);
	const billed = row('a', '2026-12-01', 10, { costUsd: 3 });
	assert.deepEqual([dedupeUsageRows([low, billed]), dedupeUsageRows([billed, low])], [[billed], [billed]]);
	assert.equal(dedupeUsageRows([low, row('a', '2026-12-02', 5), row('b', '2026-12-01', 5)]).length, 3);
});

test('merging keeps stored sessions that are gone locally', () => {
	const gone = row('gone', '2026-12-01', 10);
	const fresh = row('new', '2026-12-02', 5);
	assert.deepEqual(mergeUsageRows([gone], [fresh], '2026-12'), [gone, fresh]);
	assert.deepEqual(mergeUsageRows([gone], [], '2026-12'), [gone]);
});

test('merging replaces every stored day of a session that is still here, also when its count went down', () => {
	const stored = [row('a', '2026-12-01', 100), row('a', '2026-12-02', 50)];
	assert.deepEqual(mergeUsageRows(stored, [row('a', '2026-12-01', 80)], '2026-12'), [row('a', '2026-12-01', 80)]);
	// Moved to another month: the old month loses it.
	assert.deepEqual(mergeUsageRows(stored, [row('a', '2026-11-30', 150)], '2026-12'), []);
});

test('merging only takes the rows of its own month', () => {
	assert.deepEqual(mergeUsageRows([], [row('a', '2026-11-30', 1), row('a', '2026-12-01', 2)], '2026-12'), [row('a', '2026-12-01', 2)]);
});

test('merging keeps a known repository once it can no longer be looked up', () => {
	const stored = row('a', '2026-12-01', 1, { repository: 'github.com/o/r' });
	assert.equal(mergeUsageRows([stored], [row('a', '2026-12-01', 2)], '2026-12')[0].repository, 'github.com/o/r');
	assert.equal(mergeUsageRows([stored], [row('a', '2026-12-01', 2, { repository: 'github.com/o/new' })], '2026-12')[0].repository, 'github.com/o/new');
});

test('a file survives a round trip and has one row per line', () => {
	for (const rows of [[], [row('a', '2026-12-01', 1), row('b', '2026-12-01', 2)]]) {
		const file: UsageSyncFile = { version: 1, environment: { id: 'e', name: 'E', type: 'local' }, month: '2026-12', updatedAt: '2026-12-26T00:00:00.000Z', rows };
		const text = serializeUsageSyncFile(file);
		assert.deepEqual(parseUsageSyncFile(text), file);
		assert.equal(text.split('\n').filter(line => line.includes('"session"')).length, rows.length);
	}
});

test('fields of a newer client survive a rewrite by one that does not know them', () => {
	const newer = { ...row('other', '2026-12-01', 1), title: 'T', later: 'kept' };
	const file = { version: 1, environment: { id: 'e', name: 'E', type: 'local' }, month: '2026-12', updatedAt: 'x', rows: [newer] };
	const merged = mergeUsageRows(parseUsageSyncFile(JSON.stringify(file)).rows, [row('mine', '2026-12-02', 2)], '2026-12');
	assert.deepEqual(merged[0], newer);
});

test('a stored file that cannot be understood is refused, so it is not overwritten', () => {
	const head = { version: 1, month: '2026-12' };
	assert.throws(() => parseUsageSyncFile('{'), /not valid JSON/);
	assert.throws(() => parseUsageSyncFile(JSON.stringify({ ...head, version: 2, rows: [] })), /newer version/);
	const good = row('a', '2026-12-01', 1);
	assert.equal(parseUsageSyncFile(JSON.stringify({ ...head, rows: [good] })).rows.length, 1);
	const damaged = [
		{ costUsd: undefined }, { costUsd: null }, { tokens: -1 }, { interactions: '3' }, { editor: undefined }, { repository: 7 }, { title: 7 }, { lastActivity: '' }, { parent: {} }, { day: '2026-11-01' },
		{ models: [] }, { models: { m: null } }, { models: { m: { inputTokens: 1 } } }, { models: { m: { inputTokens: 1, outputTokens: 1, cachedReadTokens: 'x' } } },
	];
	for (const change of damaged) {
		assert.throws(() => parseUsageSyncFile(JSON.stringify({ ...head, rows: [{ ...good, ...change }] })), /unknown format/, JSON.stringify(change));
	}
	for (const bad of ['null', '[]', JSON.stringify(head), JSON.stringify({ ...head, month: '2026-13', rows: [] }), JSON.stringify({ ...head, rows: [null] }), JSON.stringify({ ...head, rows: [{ session: 'a' }] })]) {
		assert.throws(() => parseUsageSyncFile(bad), /unknown format/, bad);
	}
});
