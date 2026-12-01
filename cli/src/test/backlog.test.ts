/**
 * Tests for the `backlog` CLI command's testable surface: the payload/report
 * builders, apply target resolution, dry-run vs real apply inside a temporary
 * workspace, ChangeSet redaction for --json, workspace-root resolution, and the
 * --pr flow (stubbed git/gh) including its safety rules (never main, never merge).
 */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
	applyBacklogItem,
	createApplyPayload,
	createBacklogPayload,
	formatBacklogReport,
	openBacklogPr,
	parsePrUrl,
	resolveApplyTarget,
	resolveWorkspaceRoot,
	slugifyId,
	type RunCommand,
} from '../commands/backlog';
import { buildOptimizationBacklog, type OptimizationBacklogInput } from '../../../src/optimizationBacklog';
import type { RepeatedTaskReport, ToolCurationAnalysis } from '../../../src/types';

const _tmpDirs: string[] = [];
function mkTmpDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	_tmpDirs.push(dir);
	return dir;
}
after(() => {
	for (const dir of _tmpDirs) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function writeFile(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, 'utf8');
}

function repeatedTasksFixture(): RepeatedTaskReport {
	return {
		minClusterSize: 2,
		sessionsScanned: 4,
		clusters: [{
			representativePrompt: 'run the tests and fix the failures please',
			sessionCount: 4,
			repositories: ['owner/repo'],
			sessions: [{ file: '/s/a.jsonl', lastInteraction: '2026-11-20T10:00:00Z', repository: 'owner/repo' }],
			sharedKeywords: ['tests', 'failures'],
		}],
	};
}

function curationFixture(workspaceRoot: string): ToolCurationAnalysis {
	const mcpJson = path.join(workspaceRoot, '.vscode', 'mcp.json');
	return {
		windowDays: 30,
		availableTools: [{ name: 'mcp__unused-server', description: 'MCP server: unused-server', source: 'mcp', server: 'unused-server', configFiles: [mcpJson] }],
		usedTools: [],
		unusedTools: [{ name: 'mcp__unused-server', description: 'MCP server: unused-server', source: 'mcp', server: 'unused-server', configFiles: [mcpJson] }],
		underusedMcpServers: [{ server: 'unused-server', availableToolCount: 1, usedToolCount: 0, configFiles: [mcpJson] }],
		underusedAgentPlugins: [],
		estimatedPromptBloat: { totalTokens: 10, byServer: { 'unused-server': 10 } },
		recommendations: [{ type: 'disable-mcp-server', target: 'unused-server', reason: 'unused' }],
	};
}

function backlogInput(workspaceRoot: string): OptimizationBacklogInput {
	return { repeatedTasks: repeatedTasksFixture(), curation: curationFixture(workspaceRoot) };
}

// ---------------------------------------------------------------------------
// Payload and report
// ---------------------------------------------------------------------------

test('createBacklogPayload carries the items and the per-kind groups; empty backlog has count 0', () => {
	const root = mkTmpDir('cli-backlog-payload-');
	const items = buildOptimizationBacklog(backlogInput(root), { workspaceRoot: root });
	const payload = createBacklogPayload(root, items);
	assert.equal(payload.workspaceRoot, path.resolve(root));
	assert.equal(payload.count, 2);
	assert.deepEqual(payload.items.map(i => i.id), ['create-skill:tests-failures', 'remove-unused-mcp:unused-server']);
	assert.deepEqual(Object.keys(payload.groups).sort(), ['create-skill', 'promote-memory', 'remove-unused-mcp', 'remove-unused-skill']);
	assert.equal(payload.groups['remove-unused-mcp'].length, 1);
	assert.equal(payload.groups['promote-memory'].length, 0);
	assert.doesNotThrow(() => JSON.parse(JSON.stringify(payload)));

	const empty = createBacklogPayload(root, []);
	assert.equal(empty.count, 0);
	assert.deepEqual(empty.items, []);
});

test('formatBacklogReport renders ids, titles, evidence and a friendly empty state', () => {
	const root = mkTmpDir('cli-backlog-report-');
	const items = buildOptimizationBacklog(backlogInput(root), { workspaceRoot: root });
	const report = formatBacklogReport(root, items);
	assert.match(report, /Optimization backlog — 2 item\(s\)/);
	assert.match(report, /create-skill:tests-failures/);
	assert.match(report, /remove-unused-mcp:unused-server/);
	assert.match(report, /--apply <id> --dry-run/);
	const empty = formatBacklogReport(root, []);
	assert.match(empty, /Nothing actionable right now/);
});

test('resolveApplyTarget finds by id and lists available ids when missing', () => {
	const root = mkTmpDir('cli-backlog-target-');
	const items = buildOptimizationBacklog(backlogInput(root), { workspaceRoot: root });
	const found = resolveApplyTarget(items, 'remove-unused-mcp:unused-server');
	assert.ok('item' in found && found.item.id === 'remove-unused-mcp:unused-server');
	const missing = resolveApplyTarget(items, 'nope');
	assert.ok('error' in missing && /No backlog item with id 'nope'/.test(missing.error));
	assert.match(missing.error, /create-skill:tests-failures/);
});

// ---------------------------------------------------------------------------
// Apply: dry-run vs real, confined to the workspace
// ---------------------------------------------------------------------------

test('applyBacklogItem --dry-run plans and writes nothing; real apply writes inside the workspace only', () => {
	const root = mkTmpDir('cli-backlog-apply-');
	writeFile(path.join(root, '.vscode', 'mcp.json'), JSON.stringify({
		servers: {
			'unused-server': { command: 'node', args: ['u.js'] },
			'used-server': { command: 'node', args: ['s.js'] },
		},
	}, null, 2) + '\n');
	const items = buildOptimizationBacklog(backlogInput(root), { workspaceRoot: root });
	const item = items.find(i => i.id === 'remove-unused-mcp:unused-server')!;

	const dry = applyBacklogItem(root, item, { dryRun: true });
	assert.equal(dry.dryRun, true);
	assert.equal(dry.applied.length, 2, 'strict JSON plans a .bak create plus the edit');
	assert.equal(fs.existsSync(path.join(root, '.vscode', 'mcp.json.bak')), false, 'dry run must not write');
	assert.ok(JSON.parse(fs.readFileSync(path.join(root, '.vscode', 'mcp.json'), 'utf8')).servers['unused-server'], 'dry run must not edit');

	const real = applyBacklogItem(root, item, { dryRun: false });
	assert.equal(real.dryRun, false);
	const edited = JSON.parse(fs.readFileSync(path.join(root, '.vscode', 'mcp.json'), 'utf8'));
	assert.deepEqual(Object.keys(edited.servers), ['used-server']);
	const bak = fs.readFileSync(path.join(root, '.vscode', 'mcp.json.bak'), 'utf8');
	assert.ok(JSON.parse(bak).servers['unused-server'], 'removed entry preserved in the .bak');
});

test('createApplyPayload redacts ChangeSet content unless prompts are included', () => {
	const root = mkTmpDir('cli-backlog-redact-');
	const items = buildOptimizationBacklog(backlogInput(root), { workspaceRoot: root });
	const item = items.find(i => i.kind === 'create-skill')!;
	const result = applyBacklogItem(root, item, { dryRun: true });
	const redacted = createApplyPayload(item, result, false);
	assert.equal(redacted.dryRun, true);
	assert.match(redacted.changeSet.edits[0].after, /^<redacted \d+ chars, fnv1a:/);
	assert.ok(!redacted.changeSet.edits[0].after.includes('run the tests'));
	const full = createApplyPayload(item, result, true);
	assert.match(full.changeSet.edits[0].after, /run the tests and fix the failures/);
});

// ---------------------------------------------------------------------------
// Workspace root and --pr flow (stubbed commands)
// ---------------------------------------------------------------------------

test('resolveWorkspaceRoot uses the git toplevel when inside a repo, else cwd', () => {
	const run: RunCommand = (cmd, args) => cmd === 'git' && args[0] === 'rev-parse' ? '/repo/root' : null;
	assert.equal(resolveWorkspaceRoot('/repo/root/sub', run), '/repo/root');
	const noGit: RunCommand = () => null;
	assert.equal(resolveWorkspaceRoot('/some/cwd', noGit), '/some/cwd');
});

test('slugifyId and parsePrUrl', () => {
	assert.equal(slugifyId('remove-unused-mcp:My Server!'), 'remove-unused-mcp-my-server');
	assert.equal(parsePrUrl('{"url":"https://github.com/o/r/pull/12"}'), 'https://github.com/o/r/pull/12');
	assert.equal(parsePrUrl('https://github.com/o/r/pull/9 opened'), 'https://github.com/o/r/pull/9');
	assert.equal(parsePrUrl(undefined), undefined);
	assert.equal(parsePrUrl('no url here'), undefined);
});

/** A stubbed git/gh that records every call and answers per command; missing answers fail (null). */
function stubRun(answers: Record<string, string>, calls: string[][]): RunCommand {
	return (cmd, args) => {
		calls.push([cmd, ...args]);
		return answers[`${cmd} ${args[0]}`] ?? null;
	};
}

test('openBacklogPr refuses to commit on main and never runs merge', () => {
	const root = mkTmpDir('cli-backlog-pr-main-');
	const calls: string[][] = [];
	const run = stubRun({ 'git rev-parse': 'main' }, calls);
	const items = buildOptimizationBacklog(backlogInput(root), { workspaceRoot: root });
	const item = items[0];
	const changeSet = item.plan();
	const outcome = openBacklogPr(root, item, changeSet, [{ path: 'x', action: 'create', bytes: 1 }], run);
	assert.equal(outcome.ok, false);
	assert.match(outcome.error ?? '', /refusing to commit directly to 'main'/);
	assert.equal(calls.some(c => c.includes('commit')), false);
	assert.equal(calls.some(c => c.includes('merge')), false);
});

test('openBacklogPr happy path: branch, add, commit, push, gh pr create — never merge, never main', () => {
	const root = mkTmpDir('cli-backlog-pr-');
	const calls: string[][] = [];
	const run = stubRun({
		'git rev-parse': 'some-feature',
		'git checkout': 'Switched to a new branch',
		'git add': '',
		'git status': ' M .vscode/mcp.json\n?? .vscode/mcp.json.bak',
		'git commit': '[some-feature abc1234] feat: ...',
		'git push': 'branch set up to track origin',
		'gh pr': '{"url":"https://github.com/o/r/pull/42"}',
	}, calls);
	const items = buildOptimizationBacklog(backlogInput(root), { workspaceRoot: root });
	const item = items.find(i => i.id === 'remove-unused-mcp:unused-server')!;
	const changeSet = item.plan();
	const applied = [{ path: '.vscode/mcp.json', action: 'create' as const, toPath: '.vscode/mcp.json.bak', bytes: 10 }];
	const outcome = openBacklogPr(root, item, changeSet, applied, run);
	assert.equal(outcome.ok, true);
	assert.equal(outcome.url, 'https://github.com/o/r/pull/42');
	const flat = calls.map(c => c.join(' '));
	assert.ok(flat.some(c => c.startsWith('git checkout -b feat/optimization-backlog-remove-unused-mcp-unused-server')));
	assert.ok(flat.some(c => c.startsWith('git add -- .vscode/mcp.json .vscode/mcp.json.bak')));
	assert.ok(flat.some(c => c.startsWith('git commit -m')));
	assert.ok(flat.some(c => c.startsWith('git push -u origin')));
	assert.ok(flat.some(c => c.startsWith('gh pr create')));
	assert.equal(flat.some(c => c.includes('merge')), false, 'never merges');
	assert.equal(flat.some(c => c.includes('origin/main') || c.includes(' main')), false, 'never targets main');
});

test('openBacklogPr reports failure when push or gh is unavailable', () => {
	const root = mkTmpDir('cli-backlog-pr-fail-');
	const calls: string[][] = [];
	const run = stubRun({
		'git rev-parse': 'feature-x',
		'git checkout': 'ok',
		'git add': '',
		'git status': ' M a',
		'git commit': 'ok',
		// no git push answer -> undefined -> failure
	}, calls);
	const items = buildOptimizationBacklog(backlogInput(root), { workspaceRoot: root });
	const outcome = openBacklogPr(root, items[0], items[0].plan(), [{ path: 'a', action: 'create', bytes: 1 }], run);
	assert.equal(outcome.ok, false);
	assert.match(outcome.error ?? '', /git push failed/);
});
