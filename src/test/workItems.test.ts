import test from 'node:test';
import * as assert from 'node:assert/strict';
import {
	buildWorkItems,
	extractWorkRefsFromText,
	isWorkBranch,
	issueNumberFromBranch,
	mergeWorkRefs,
	scanClaudeCodeWorkSignals,
	type SessionWorkSignals,
} from '../workItems';

const REPO = 'https://github.com/acme/widget.git';
const REPO_ID = 'github.com/acme/widget';
const NOW = new Date('2026-11-29T12:00:00Z');

function session(file: string, extra: Partial<SessionWorkSignals> = {}): SessionWorkSignals {
	return { sessionFile: file, editor: 'Claude Code', repository: REPO, lastInteraction: '2026-11-29T11:00:00Z', ...extra };
}

// ── Extraction ────────────────────────────────────────────────────────────────

test('isWorkBranch: default branches and detached HEAD name no work', () => {
	for (const b of ['main', 'Master', 'HEAD', 'develop', '', '  ', null, undefined]) {
		assert.equal(isWorkBranch(b), false, String(b));
	}
	assert.equal(isWorkBranch('fix/2677-backup'), true);
});

test('issueNumberFromBranch: leading segment number and keyword forms', () => {
	assert.equal(issueNumberFromBranch('fix/2677-backup-eperm'), 2677);
	assert.equal(issueNumberFromBranch('2677-backup-eperm'), 2677);
	assert.equal(issueNumberFromBranch('issue-123'), 123);
	assert.equal(issueNumberFromBranch('rob/gh_42_retry'), 42);
	assert.equal(issueNumberFromBranch('fix-7'), 7);
});

test('issueNumberFromBranch: hashes, versions and plain names are not issues', () => {
	for (const b of ['claude/agent-session-grouping-0419a8', 'session-grouping-041988', 'release/cli-v0.8.1', 'feature/dark-mode', 'fix/0-x']) {
		assert.equal(issueNumberFromBranch(b), undefined, b);
	}
});

test('extractWorkRefsFromText: URLs carry their kind, owner/name#N is unknown', () => {
	const refs = extractWorkRefsFromText('see https://github.com/Acme/Widget/pull/12 and https://github.com/acme/widget/issues/9#issuecomment-55, also other/repo#3');
	assert.deepEqual(refs, [
		{ repositoryId: REPO_ID, number: 9, kind: 'issue', url: 'https://github.com/acme/widget/issues/9' },
		{ repositoryId: REPO_ID, number: 12, kind: 'pull-request', url: 'https://github.com/Acme/Widget/pull/12' },
		{ repositoryId: 'github.com/other/repo', number: 3, kind: 'unknown' },
	]);
});

test('extractWorkRefsFromText: bare #N needs the session repository and skips noise', () => {
	assert.deepEqual(extractWorkRefsFromText('fix #42 please'), []);
	const refs = extractWorkRefsFromText('fix #42, colour #fff000, heading ## 3, entity &#39; and a#5', REPO);
	assert.deepEqual(refs, [{ repositoryId: REPO_ID, number: 42, kind: 'unknown' }]);
});

test('mergeWorkRefs: a known kind replaces unknown and keeps a URL', () => {
	const merged = mergeWorkRefs([
		{ repositoryId: REPO_ID, number: 12, kind: 'unknown' },
		{ repositoryId: REPO_ID, number: 12, kind: 'pull-request', url: 'u' },
		{ repositoryId: REPO_ID, number: 0, kind: 'issue' },
	]);
	assert.deepEqual(merged, [{ repositoryId: REPO_ID, number: 12, kind: 'pull-request', url: 'u' }]);
});

test('scanClaudeCodeWorkSignals: branches, pr-link events and cwd; bad lines ignored', () => {
	const lines = [
		JSON.stringify({ type: 'user', gitBranch: 'main', cwd: '/work/widget' }),
		JSON.stringify({ type: 'assistant', gitBranch: 'fix/9-crash', cwd: '/work/widget' }),
		JSON.stringify({ type: 'assistant', gitBranch: 'fix/9-crash' }),
		JSON.stringify({ type: 'pr-link', prNumber: 12, prUrl: 'https://github.com/acme/widget/pull/12', prRepository: 'acme/widget' }),
		JSON.stringify({ type: 'pr-link', prNumber: 'x', prRepository: 'acme/widget' }),
		'{"gitBranch": broken',
		JSON.stringify({ type: 'user', message: 'no signal here' }),
	];
	assert.deepEqual(scanClaudeCodeWorkSignals(lines), {
		branches: ['fix/9-crash'],
		refs: [{ repositoryId: REPO_ID, number: 12, kind: 'pull-request', url: 'https://github.com/acme/widget/pull/12' }],
		cwd: '/work/widget',
	});
});

// ── Grouping ──────────────────────────────────────────────────────────────────

test('buildWorkItems: sessions from different editors join on a shared pull request', () => {
	const pr = { repositoryId: REPO_ID, number: 12, kind: 'pull-request' as const };
	const report = buildWorkItems([
		session('a', { branches: ['claude/x-1a2b3c'], refs: [pr], title: 'Fix crash', tokens: 100, interactions: 3, firstInteraction: '2026-11-28T09:00:00Z' }),
		session('b', { editor: 'Copilot CLI', branches: ['copilot/y'], refs: [{ ...pr, kind: 'unknown' }], tokens: 50, interactions: 2, lastInteraction: '2026-11-29T11:30:00Z' }),
		session('c', { editor: 'Copilot CLI', branches: ['copilot/other'] }),
	], { now: NOW });

	assert.equal(report.items.length, 2);
	const item = report.items.find(i => i.sessions.length === 2);
	assert.ok(item);
	assert.equal(item.id, `branch:${REPO_ID}|claude/x-1a2b3c@2026-11-28`);
	assert.equal(item.confidence, 'strong');
	assert.equal(item.repositoryId, REPO_ID);
	assert.equal(item.title, 'Fix crash');
	assert.deepEqual(item.evidence, ['pull-request']);
	assert.deepEqual(item.editors, ['Claude Code', 'Copilot CLI']);
	assert.deepEqual(item.branches, ['claude/x-1a2b3c', 'copilot/y']);
	assert.equal(item.tokens, 150);
	assert.equal(item.interactions, 5);
	assert.equal(item.firstInteraction, '2026-11-28T09:00:00Z');
	assert.equal(item.lastInteraction, '2026-11-29T11:30:00Z');
	assert.equal(item.status, 'active');
	assert.deepEqual(item.sessions.map(s => s.sessionFile), ['b', 'a']);
});

test('buildWorkItems: an issue number in a branch links to a session that mentions the issue', () => {
	const report = buildWorkItems([
		session('a', { branches: ['fix/2677-backup'] }),
		session('b', { editor: 'Codex CLI', refs: extractWorkRefsFromText('look at #2677', REPO) }),
	], { now: NOW });
	assert.equal(report.items.length, 1);
	assert.deepEqual(report.items[0].evidence, ['reference']);
	assert.equal(report.items[0].title, '#2677');
});

test('buildWorkItems: links are transitive across branch and reference', () => {
	const report = buildWorkItems([
		session('a', { branches: ['feat/one'] }),
		session('b', { branches: ['feat/one'], refs: [{ repositoryId: REPO_ID, number: 5, kind: 'issue' }] }),
		session('c', { branches: ['feat/two'], refs: [{ repositoryId: REPO_ID, number: 5, kind: 'issue' }] }),
	], { now: NOW });
	assert.equal(report.items.length, 1);
	assert.deepEqual(report.items[0].evidence, ['issue', 'branch']);
});

test('buildWorkItems: the same branch name in two repositories is two items', () => {
	const report = buildWorkItems([
		session('a', { branches: ['fix-tests'] }),
		session('b', { branches: ['fix-tests'], repository: 'acme/other' }),
	], { now: NOW });
	assert.equal(report.items.length, 2);
});

test('buildWorkItems: no repository means a branch is not a key; default branches never are', () => {
	const report = buildWorkItems([
		session('a', { branches: ['fix-tests'], repository: undefined }),
		session('b', { branches: ['main', 'HEAD'] }),
	], { now: NOW });
	assert.equal(report.items.length, 0);
	assert.deepEqual(report.ungrouped.map(s => s.sessionFile), ['a', 'b']);
});

test('buildWorkItems: a hub session stands alone and does not glue items together', () => {
	const report = buildWorkItems([
		session('hub', { branches: ['b1', 'b2', 'b3', 'b4'] }),
		session('one', { branches: ['b1'] }),
		session('two', { branches: ['b2'] }),
	], { now: NOW });
	assert.equal(report.items.length, 3);
	const hub = report.items.find(i => i.multiTopic);
	assert.ok(hub);
	assert.equal(hub.id, 'session:hub');
	assert.deepEqual(hub.evidence, []);
	assert.equal(buildWorkItems([session('hub', { branches: ['b1', 'b2', 'b3', 'b4'] }), session('one', { branches: ['b1'] })], { now: NOW, maxKeysPerSession: 4 }).items.length, 1);
});

test('buildWorkItems: status follows the last activity', () => {
	const at = (last: string | null) => buildWorkItems([session('a', { branches: ['x'], lastInteraction: last })], { now: NOW }).items[0].status;
	assert.equal(at('2026-11-29T10:00:00Z'), 'active');
	assert.equal(at('2026-11-29T09:59:00Z'), 'recent');
	assert.equal(at('2026-11-22T12:00:00Z'), 'recent');
	assert.equal(at('2026-11-22T11:59:00Z'), 'stale');
	assert.equal(at(null), 'stale');
	assert.equal(at('not a date'), 'stale');
});

test('buildWorkItems: result does not depend on input order', () => {
	const input = [
		session('a', { branches: ['feat/one'] }),
		session('b', { branches: ['feat/one'], editor: 'Copilot CLI' }),
		session('c', { branches: ['feat/two'], lastInteraction: '2026-11-20T00:00:00Z' }),
		session('d'),
	];
	assert.deepEqual(buildWorkItems([...input].reverse(), { now: NOW }), buildWorkItems(input, { now: NOW }));
});

test('buildWorkItems: a shared branch links only within the time window, anchored at the run start', () => {
	const on = (file: string, day: string) => session(file, { branches: ['parked'], firstInteraction: `2026-11-${day}T08:00:00Z`, lastInteraction: `2026-11-${day}T09:00:00Z` });
	// Daily-ish use of one branch: 01, 05, 08 are one run (within 7 days of 01); 09 starts the next.
	const report = buildWorkItems([on('a', '01'), on('b', '05'), on('c', '08'), on('d', '09'), on('e', '15')], { now: NOW });
	assert.deepEqual(report.items.map(i => i.sessions.map(s => s.sessionFile).sort()), [['d', 'e'], ['a', 'b', 'c']]);
	assert.deepEqual(report.items.map(i => i.id), [`branch:${REPO_ID}|parked@2026-11-09`, `branch:${REPO_ID}|parked@2026-11-01`]);
	assert.deepEqual(report.items.map(i => i.confidence), ['weak', 'weak']);
	assert.equal(buildWorkItems([on('a', '01'), on('e', '15')], { now: NOW, branchWindowDays: 30 }).items.length, 1);
});

test('buildWorkItems: a pull request links across any gap, and makes the item strong', () => {
	const pr = { repositoryId: REPO_ID, number: 12, kind: 'pull-request' as const };
	const report = buildWorkItems([
		session('a', { branches: ['parked'], refs: [pr], lastInteraction: '2026-06-01T09:00:00Z' }),
		session('b', { branches: ['parked'], refs: [pr], lastInteraction: '2026-11-29T09:00:00Z' }),
	], { now: NOW });
	assert.equal(report.items.length, 1);
	assert.deepEqual(report.items[0].evidence, ['pull-request']);
	assert.equal(report.items[0].confidence, 'strong');
});

test('buildWorkItems: an undated session links to nothing by branch', () => {
	const report = buildWorkItems([
		session('a', { branches: ['x'], lastInteraction: null }),
		session('b', { branches: ['x'], lastInteraction: null }),
		session('c', { branches: ['x'] }),
	], { now: NOW });
	assert.equal(report.items.length, 3);
	assert.ok(report.items.every(i => i.confidence === 'strong'));
});

test('buildWorkItems: per-session cost, credit and correction signals are carried and summed per item', () => {
	const pr = { repositoryId: REPO_ID, number: 12, kind: 'pull-request' as const };
	const report = buildWorkItems([
		session('a', { refs: [pr], tokens: 100, interactions: 2, costUsd: 0.5, copilotCredits: 3, corrections: 1 }),
		session('b', { refs: [pr], tokens: 50, interactions: 1, costUsd: 0.25, corrections: 2 }),
		session('c', { branches: ['other'], tokens: 10 }),
	], { now: NOW });
	const prItem = report.items.find(i => i.refs.some(r => r.number === 12))!;
	assert.equal(prItem.costUsd, 0.75);
	assert.equal(prItem.copilotCredits, 3);
	assert.equal(prItem.corrections, 3);
	assert.deepEqual(prItem.sessions.find(s => s.sessionFile === 'a'), {
		sessionFile: 'a', editor: 'Claude Code', lastInteraction: '2026-11-29T11:00:00Z',
		tokens: 100, costUsd: 0.5, copilotCredits: 3, corrections: 1,
	});
	// An item whose sessions carry no such fields omits them entirely.
	const branchItem = report.items.find(i => i.branches.includes('other'))!;
	assert.equal(branchItem.costUsd, undefined);
	assert.equal(branchItem.copilotCredits, undefined);
	assert.equal(branchItem.corrections, undefined);
	assert.ok(!('costUsd' in branchItem.sessions[0]));
});
