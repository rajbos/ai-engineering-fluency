import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
	buildOptimizationBacklogPayload,
	collectExtensionBacklog,
	handleBacklogMessage,
	type OptimizationBacklogHostDeps,
} from '../../src/backend/optimizationBacklog';
import type { RepeatedTaskCluster, RepeatedTaskReport, ToolCurationAnalysis, UsageAnalysisStats } from '../../../src/types';

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-host-')); }

const cluster = (): RepeatedTaskCluster => ({
	representativePrompt: 'SECRET prompt text', sharedKeywords: ['release', 'notes'], sessionCount: 3,
	repositories: ['a/b'], sessions: [],
} as unknown as RepeatedTaskCluster);

function statsWithCluster(): UsageAnalysisStats {
	return { repeatedTasks: { minClusterSize: 2, sessionsScanned: 5, clusters: [cluster()] } as RepeatedTaskReport } as unknown as UsageAnalysisStats;
}

function curationWithUnusedMcp(root: string): ToolCurationAnalysis {
	return {
		windowDays: 30,
		underusedMcpServers: [{ server: 'old', availableToolCount: 1, usedToolCount: 0, configFiles: [path.join(root, '.vscode', 'mcp.json')] }],
		unusedTools: [],
	} as unknown as ToolCurationAnalysis;
}

interface Posted { command: string; [key: string]: unknown }

function makeDeps(root: string | undefined, stats: UsageAnalysisStats | null, over: Partial<OptimizationBacklogHostDeps> = {}) {
	const posted: Posted[] = [];
	const logs: string[] = [];
	let refreshes = 0;
	const deps: OptimizationBacklogHostDeps = {
		getWorkspaceRoot: () => root,
		getUsageStats: () => stats,
		getServerMemoriesAnalysis: () => undefined,
		includePromptContent: () => false,
		postMessage: (message) => { posted.push(message as Posted); },
		log: (message) => { logs.push(message); },
		refreshAnalysis: () => { refreshes++; },
		...over,
	};
	return { deps, posted, logs, refreshCount: () => refreshes };
}

test('host: no workspace folder means no payload and not-found replies', async () => {
	const { deps, posted } = makeDeps(undefined, statsWithCluster());
	assert.equal(await buildOptimizationBacklogPayload(deps), null);
	await handleBacklogMessage(deps, { command: 'backlogPreview', id: 'x' });
	assert.equal(posted.length, 1);
	assert.equal(posted[0].command, 'backlogPreviewResult');
	assert.equal(posted[0].ok, false);
	assert.equal(posted[0].error, 'not-found');
});

test('host: payload lists items with redacted skill titles unless prompt content is opted in', async () => {
	const root = tmp();
	try {
		const { deps } = makeDeps(root, statsWithCluster());
		const payload = await buildOptimizationBacklogPayload(deps);
		assert.ok(payload);
		assert.equal(payload.promptsIncluded, false);
		assert.equal(payload.items.length, 1);
		assert.equal(payload.items[0].kind, 'create-skill');
		assert.ok(!payload.items[0].title.includes('release-notes'), 'prompt-derived name withheld');
		const { deps: depsFull } = makeDeps(root, statsWithCluster(), { includePromptContent: () => true });
		const full = await buildOptimizationBacklogPayload(depsFull);
		assert.equal(full?.promptsIncluded, true);
		assert.ok(full?.items[0].title.includes('release-notes'));
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('host: backlogPreview answers with a redacted change set and a passing dry run, writing nothing', async () => {
	const root = tmp();
	try {
		const { deps, posted } = makeDeps(root, statsWithCluster());
		const id = (await collectExtensionBacklog(deps))?.items[0].id;
		assert.ok(id);
		await handleBacklogMessage(deps, { command: 'backlogPreview', id });
		assert.equal(posted.length, 1);
		const msg = posted[0];
		assert.equal(msg.command, 'backlogPreviewResult');
		assert.equal(msg.ok, true);
		assert.equal(msg.promptsIncluded, false);
		const changeSet = msg.changeSet as { changes: Array<{ after?: string }> };
		assert.match(changeSet.changes[0].after ?? '', /^<redacted \d+ chars, sha256:[0-9a-f]{12}>$/, 'file content redacted');
		assert.ok(!String(msg.description).includes('SECRET'));
		assert.deepEqual(msg.dryRun, { applied: 1, skipped: [] });
		assert.ok(!fs.existsSync(path.join(root, '.github', 'skills', 'release-notes', 'SKILL.md')), 'dry run wrote nothing');
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('host: backlogPreview with prompt content opted in sends the real change set', async () => {
	const root = tmp();
	try {
		const { deps, posted } = makeDeps(root, statsWithCluster(), { includePromptContent: () => true });
		const id = (await collectExtensionBacklog(deps))?.items[0].id;
		await handleBacklogMessage(deps, { command: 'backlogPreview', id });
		const msg = posted[0];
		assert.equal(msg.promptsIncluded, true);
		assert.ok(String(msg.description).includes('release-notes'));
		assert.ok(!String(msg.description).includes('SECRET'), 'scaffold never embeds prompt text');
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('host: backlogApply dry-runs first, writes, reports, and refreshes; a second apply is not-found', async () => {
	const root = tmp();
	try {
		const { deps, posted, refreshCount } = makeDeps(root, statsWithCluster());
		const id = (await collectExtensionBacklog(deps))?.items[0].id;
		assert.ok(id);
		await handleBacklogMessage(deps, { command: 'backlogApply', id });
		assert.equal(posted[0].command, 'backlogApplied');
		assert.equal(posted[0].ok, true);
		assert.equal((posted[0].applied as unknown[]).length, 1);
		assert.deepEqual(posted[0].skipped, []);
		assert.ok(fs.existsSync(path.join(root, '.github', 'skills', 'release-notes', 'SKILL.md')), 'change was written');
		assert.equal(refreshCount(), 1, 'analysis refresh requested so the section re-renders');
		// The applied item is gone from a freshly collected backlog.
		await handleBacklogMessage(deps, { command: 'backlogApply', id });
		assert.equal(posted[1].command, 'backlogApplied');
		assert.equal(posted[1].ok, false);
		assert.equal(posted[1].error, 'not-found');
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('host: a file changed between preview and apply is re-planned from the fresh content, never stale-written', async () => {
	const root = tmp();
	try {
		const mcpFile = path.join(root, '.vscode', 'mcp.json');
		fs.mkdirSync(path.dirname(mcpFile));
		fs.writeFileSync(mcpFile, '{"servers":{"old":{},"keep":{}}}');
		const stats = { curationAnalysis: curationWithUnusedMcp(root) } as unknown as UsageAnalysisStats;
		const { deps, posted } = makeDeps(root, stats);
		const id = (await collectExtensionBacklog(deps))?.items[0].id;
		assert.ok(id);
		await handleBacklogMessage(deps, { command: 'backlogPreview', id });
		assert.equal(posted[0].ok, true);
		// Someone edits the config between the preview and the apply: apply() re-reads at
		// click time, so the write is planned against the fresh content, and the .bak holds
		// that fresh original — never a stale snapshot from the preview.
		const touched = '{"servers":{"old":{},"keep":{},"new":{}}}';
		fs.writeFileSync(mcpFile, touched);
		await handleBacklogMessage(deps, { command: 'backlogApply', id });
		assert.equal(posted[1].command, 'backlogApplied');
		assert.equal(posted[1].ok, true, JSON.stringify(posted[1]));
		assert.equal(fs.readFileSync(`${mcpFile}.bak`, 'utf8'), touched, '.bak preserves the content as it was at apply time');
		assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).servers), ['keep', 'new']);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('host: backlogApply writes the .bak preservation for a remove-unused-mcp item', async () => {
	const root = tmp();
	try {
		const mcpFile = path.join(root, '.vscode', 'mcp.json');
		fs.mkdirSync(path.dirname(mcpFile));
		const original = '{\n\t"servers": {\n\t\t"old": {},\n\t\t"keep": {}\n\t}\n}\n';
		fs.writeFileSync(mcpFile, original);
		const stats = { curationAnalysis: curationWithUnusedMcp(root) } as unknown as UsageAnalysisStats;
		const { deps, posted } = makeDeps(root, stats);
		const id = (await collectExtensionBacklog(deps))?.items[0].id;
		assert.equal((await collectExtensionBacklog(deps))?.items[0].kind, 'remove-unused-mcp');
		await handleBacklogMessage(deps, { command: 'backlogApply', id });
		assert.equal(posted[0].ok, true);
		assert.equal(fs.readFileSync(`${mcpFile}.bak`, 'utf8'), original, '.bak keeps the whole original file');
		assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).servers), ['keep']);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('host: unknown commands and missing ids are ignored', async () => {
	const root = tmp();
	try {
		const { deps, posted } = makeDeps(root, statsWithCluster());
		await handleBacklogMessage(deps, { command: 'somethingElse', id: 'x' });
		await handleBacklogMessage(deps, { command: 'backlogApply' });
		await handleBacklogMessage(deps, {});
		assert.equal(posted.length, 0);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});
