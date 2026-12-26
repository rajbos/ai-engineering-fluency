/**
 * End to end, without fs mocks: a session that references files in a repository must land in
 * the Chart payload's "By Repository" data, as it does in the extension. The CLI used to record
 * every day as "Unknown", leaving that view empty in the CLI and the desktop app (#2316).
 *
 * The fixture lives under the build output (cli/out, git-ignored) rather than the OS temp dir,
 * and is removed afterwards. The on-disk CLI cache is never loaded or saved here.
 */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';

import { calculateDailyStats, calculateViewStats, getSessionRepositoryForRollups } from '../helpers';
import { createSessionAttributesCache } from '../../../src/sessionRepository';
import { getCached } from '../cliCache';
import { buildChartPayload } from '../analysis';

const REMOTE = 'https://github.com/octo/widgets.git';
const fixtureRoot = fs.mkdtempSync(path.join(__dirname, 'view-repo-'));
after(() => { fs.rmSync(fixtureRoot, { recursive: true, force: true }); });

test('a session referencing a repository fills the CLI chart payload\'s By Repository data', async () => {
	const repo = path.join(fixtureRoot, 'widgets');
	fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
	fs.writeFileSync(path.join(repo, '.git', 'config'), `[remote "origin"]\n\turl = ${REMOTE}\n`);
	fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
	const source = path.join(repo, 'src', 'index.ts');
	fs.writeFileSync(source, 'export {};\n');

	const sessionDir = path.join(fixtureRoot, 'workspaceStorage', 'abc', 'chatSessions');
	fs.mkdirSync(sessionDir, { recursive: true });
	const sessionFile = path.join(sessionDir, '77777777-7777-4777-8777-777777777777.json');
	fs.writeFileSync(sessionFile, JSON.stringify({ requests: [{
		requestId: 'r1', timestamp: Date.now(), modelId: 'copilot/gpt-4o',
		message: { text: 'Fix the widget', parts: [{ text: 'Fix the widget' }] },
		response: [], result: { promptTokens: 400, outputTokens: 80 },
		contentReferences: [{ kind: 'reference', reference: { fsPath: source } }],
	}] }));

	const dailyStats = await calculateDailyStats([sessionFile]);
	assert.ok(dailyStats.some(d => d.repositoryUsage[REMOTE]?.tokens > 0), 'the session\'s tokens must be attributed to its repository');
	assert.ok(dailyStats.every(d => !d.repositoryUsage.Unknown), 'a resolved repository must not also be counted as Unknown');

	const payload = buildChartPayload(dailyStats);
	const datasets = payload.repositoryDatasets as Array<{ fullRepo: string; data: number[] }>;
	assert.deepEqual(datasets.map(d => d.fullRepo), [REMOTE]);
	assert.ok(datasets[0].data.some(v => v > 0));
});

/** A one-turn JetBrains Copilot partition (`~/.copilot/jb/<id>/partition-1.jsonl`) with one tool call. */
function jetBrainsPartition(toolArguments: Record<string, unknown> | undefined): string {
	const ts = new Date().toISOString();
	const events: unknown[] = [
		{ type: 'partition.created', data: { conversationId: 'c1', partitionId: 1, source: 'panel' }, id: 'e1', timestamp: ts, parentId: null },
		{ type: 'user.message', data: { content: 'Fix the widget', turnId: 't1' }, id: 'e2', timestamp: ts, parentId: null },
		{ type: 'assistant.turn_start', data: { turnId: 't1' }, id: 'e3', timestamp: ts, parentId: null },
		...(toolArguments ? [{ type: 'tool.execution_start', data: { toolCallId: 'toolu_1', toolName: 'read_file', arguments: toolArguments }, id: 'e4', timestamp: ts, parentId: null }] : []),
		{ type: 'assistant.message', data: { content: 'Done.', messageId: 't1', iterationNumber: 1 }, id: 'e5', timestamp: ts, parentId: null },
		{ type: 'assistant.turn_end', data: { turnId: 't1', status: 'success', turnStatus: 'success' }, id: 'e6', timestamp: ts, parentId: null },
	];
	return events.map(e => JSON.stringify(e)).join('\n') + '\n';
}

test('a JetBrains session whose tool calls touched a repository fills By Repository; one without file references stays Unknown', async () => {
	const repo = path.join(fixtureRoot, 'jb-widgets');
	fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
	fs.writeFileSync(path.join(repo, '.git', 'config'), `[remote "origin"]\n\turl = ${REMOTE}\n`);
	fs.writeFileSync(path.join(repo, 'README.md'), '# widgets\n');

	const jbDir = path.join(fixtureRoot, '.copilot', 'jb');
	const withRefs = path.join(jbDir, '11111111-1111-4111-8111-111111111111', 'partition-1.jsonl');
	const askOnly = path.join(jbDir, '22222222-2222-4222-8222-222222222222', 'partition-1.jsonl');
	for (const f of [withRefs, askOnly]) { fs.mkdirSync(path.dirname(f), { recursive: true }); }
	fs.writeFileSync(withRefs, jetBrainsPartition({ filePath: path.join(repo, 'README.md'), limit: 80 }));
	fs.writeFileSync(askOnly, jetBrainsPartition(undefined));

	const dailyStats = await calculateDailyStats([withRefs, askOnly]);
	const repoTokens = dailyStats.reduce((sum, d) => sum + (d.repositoryUsage[REMOTE]?.tokens ?? 0), 0);
	const unknownTokens = dailyStats.reduce((sum, d) => sum + (d.repositoryUsage.Unknown?.tokens ?? 0), 0);
	assert.ok(repoTokens > 0, 'the agent-mode session\'s tokens are attributed to the repository its tool calls touched');
	assert.ok(unknownTokens > 0, 'an ask-mode session records no file paths, so it has no repository to attribute');

	const datasets = buildChartPayload(dailyStats).repositoryDatasets as Array<{ fullRepo: string }>;
	assert.ok(datasets.some(d => d.fullRepo === REMOTE), 'the chart payload carries the repository dataset the By Repository split draws');
});

/** A git repository with the test remote, plus one file in it. */
function fixtureRepo(name: string): { repo: string; source: string } {
	const repo = path.join(fixtureRoot, name);
	fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
	fs.writeFileSync(path.join(repo, '.git', 'config'), `[remote "origin"]\n\turl = ${REMOTE}\n`);
	const source = path.join(repo, 'index.ts');
	fs.writeFileSync(source, 'export {};\n');
	return { repo, source };
}

/** A one-request VS Code chat session in its own workspaceStorage folder. */
function chatSession(storageId: string, id: string, contentReferences: unknown[], workspaceFolder?: string): string {
	const storage = path.join(fixtureRoot, 'workspaceStorage', storageId);
	const sessionFile = path.join(storage, 'chatSessions', `${id}.json`);
	fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
	if (workspaceFolder) { fs.writeFileSync(path.join(storage, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(workspaceFolder).href })); }
	fs.writeFileSync(sessionFile, JSON.stringify({ requests: [{
		requestId: 'r1', timestamp: Date.now(), modelId: 'copilot/gpt-4o',
		message: { text: 'Fix the widget', parts: [{ text: 'Fix the widget' }] },
		response: [], result: { promptTokens: 400, outputTokens: 80 }, contentReferences,
	}] }));
	return sessionFile;
}

test('a session older than the enrichment window still fills By Repository, without the full enrichment (#3166)', async () => {
	const { repo, source } = fixtureRepo('old-widgets');
	const byWorkspace = chatSession('old-ws', '33333333-3333-4333-8333-333333333333', [], repo);
	const byReference = chatSession('old-refs', '44444444-4444-4444-8444-444444444444', [{ kind: 'reference', reference: { fsPath: source } }]);
	const files = [byWorkspace, byReference];
	const outside = { enrichSince: new Date(Date.now() + 86_400_000) };

	for (const dailyStats of [await calculateDailyStats(files, false, outside), (await calculateViewStats(files, false, undefined, outside)).dailyStats]) {
		assert.ok(dailyStats.some(d => d.repositoryUsage[REMOTE]?.sessions === 2), 'both old sessions are attributed to the repository');
		assert.ok(dailyStats.every(d => !d.repositoryUsage.Unknown));
	}
	for (const file of files) {
		const stats = fs.statSync(file);
		const cached = getCached(file, stats.mtimeMs, stats.size);
		assert.equal(cached?.repository, REMOTE);
		assert.equal(cached?.repositoryResolved, true);
		assert.equal(cached?.viewAttributesResolved, undefined, 'no usage-analysis pass for an old session');
	}
});

test('an old session without a workspace or referenced files stays Unknown and is not looked up again', async () => {
	const sessionFile = chatSession('old-none', '55555555-5555-4555-8555-555555555555', []);
	const dailyStats = await calculateDailyStats([sessionFile], false, { enrichSince: new Date(Date.now() + 86_400_000) });
	assert.ok(dailyStats.some(d => d.repositoryUsage.Unknown?.tokens > 0));
	const stats = fs.statSync(sessionFile);
	assert.equal(getCached(sessionFile, stats.mtimeMs, stats.size)?.repositoryResolved, true);
});

test('a Copilot CLI session whose worktree was deleted uploads under the repository it recorded', async () => {
	// Not under a `session-state` folder: that name makes the CLI consult the real session-store.db.
	const sessionDir = path.join(fixtureRoot, 'deleted-worktree-session');
	fs.mkdirSync(sessionDir, { recursive: true });
	const events = path.join(sessionDir, 'events.jsonl');
	const timestamp = new Date().toISOString();
	fs.writeFileSync(events, [
		{ type: 'session.start', data: { sessionId: '99999999-9999-4999-8999-999999999999' }, id: 'e1', timestamp, parentId: null },
		{ type: 'user.message', data: { content: 'Fix the widget' }, id: 'e2', timestamp, parentId: null },
		{ type: 'assistant.message', data: { content: 'Done.', messageId: 'm1' }, id: 'e3', timestamp, parentId: null },
	].map(e => JSON.stringify(e)).join('\n') + '\n');
	fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), 'cwd: /nonexistent-worktree/widgets\nrepository: octo/widgets\n');
	assert.equal(await getSessionRepositoryForRollups(events, createSessionAttributesCache()), 'octo/widgets');
});
