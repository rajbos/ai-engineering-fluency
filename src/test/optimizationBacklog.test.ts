import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	collectBacklog, writeChangeSet, describeChangeSet, describeFileChange, toBacklogItemViews, backlogItemId, isInsideWorkspace, removeMcpServerFromJson,
} from '../optimizationBacklog';
import type { RepeatedTaskCluster, RepeatedTaskReport, ToolCurationAnalysis, ServerMemoriesAnalysis } from '../types';

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-')); }

const cluster = (over: Partial<RepeatedTaskCluster> = {}): RepeatedTaskCluster => ({
	representativePrompt: 'SECRET prompt text', sharedKeywords: ['release', 'notes'], sessionCount: 3,
	repositories: ['a/b'], sessions: [], ...over,
} as RepeatedTaskCluster);
const report = (...clusters: RepeatedTaskCluster[]): RepeatedTaskReport => ({ minClusterSize: 2, sessionsScanned: 5, clusters } as RepeatedTaskReport);

function curation(root: string, over: Partial<ToolCurationAnalysis> = {}): ToolCurationAnalysis {
	return {
		windowDays: 30, availableTools: [], usedTools: [], estimatedPromptBloat: { totalTokens: 0, byServer: {} }, recommendations: [],
		underusedAgentPlugins: [],
		underusedMcpServers: [{ server: 'old', availableToolCount: 1, usedToolCount: 0, configFiles: [path.join(root, '.vscode', 'mcp.json')] }],
		unusedTools: [],
		...over,
	} as ToolCurationAnalysis;
}

test('create-skill: stable id, scaffold has no prompt text, written only on non-dry-run', () => {
	const root = tmp();
	try {
		const a = collectBacklog({ workspaceRoot: root, repeatedTasks: report(cluster()) });
		const b = collectBacklog({ workspaceRoot: root, repeatedTasks: report(cluster({ sessionCount: 9 })) });
		assert.equal(a.length, 1);
		assert.equal(a[0].id, b[0].id);
		assert.equal(a[0].id, backlogItemId('create-skill', 'release-notes'));
		const plan = a[0].apply();
		assert.equal(plan.changes.length, 1);
		assert.ok(!plan.changes[0].after!.includes('SECRET'));
		assert.match(plan.changes[0].after!, /^---\nname: release-notes\ndescription: /);
		const dry = writeChangeSet(plan, root);
		assert.equal(dry.dryRun, true);
		assert.ok(!fs.existsSync(plan.changes[0].path));
		writeChangeSet(plan, root, { dryRun: false });
		assert.ok(fs.existsSync(path.join(root, '.github', 'skills', 'release-notes', 'SKILL.md')));
		assert.equal(collectBacklog({ workspaceRoot: root, repeatedTasks: report(cluster()) }).length, 0);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('remove-unused-mcp: keeps a .bak, preserves other servers and indentation', () => {
	const root = tmp();
	try {
		const file = path.join(root, '.vscode', 'mcp.json');
		fs.mkdirSync(path.dirname(file));
		const original = '{\n\t"servers": {\n\t\t"old": {"command": "x"},\n\t\t"keep": {"command": "y"}\n\t}\n}\n';
		fs.writeFileSync(file, original);
		const items = collectBacklog({ workspaceRoot: root, curation: curation(root) });
		assert.equal(items.length, 1);
		assert.equal(items[0].kind, 'remove-unused-mcp');
		writeChangeSet(items[0].apply(), root, { dryRun: false });
		assert.equal(fs.readFileSync(file + '.bak', 'utf8'), original);
		const after = JSON.parse(fs.readFileSync(file, 'utf8'));
		assert.deepEqual(Object.keys(after.servers), ['keep']);
		assert.ok(fs.readFileSync(file, 'utf8').includes('\n\t"servers"'));
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('remove-unused-mcp: ignores used servers and configs outside the workspace', () => {
	const root = tmp(); const other = tmp();
	try {
		const used = curation(root, { underusedMcpServers: [{ server: 's', availableToolCount: 2, usedToolCount: 1, configFiles: [path.join(root, 'x.json')] }] });
		assert.equal(collectBacklog({ workspaceRoot: root, curation: used }).length, 0);
		const outside = curation(root, { underusedMcpServers: [{ server: 's', availableToolCount: 1, usedToolCount: 0, configFiles: [path.join(other, 'mcp.json')] }] });
		assert.equal(collectBacklog({ workspaceRoot: root, curation: outside }).length, 0);
	} finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});

test('remove-unused-skill renames SKILL.md instead of deleting it', () => {
	const root = tmp();
	try {
		const skill = path.join(root, '.github', 'skills', 'old', 'SKILL.md');
		fs.mkdirSync(path.dirname(skill), { recursive: true });
		fs.writeFileSync(skill, 'keep me');
		const c = curation(root, { underusedMcpServers: [], unusedTools: [{ name: 'old', description: '', source: 'skill', configFiles: [skill] }] });
		const [item] = collectBacklog({ workspaceRoot: root, curation: c });
		assert.equal(item.kind, 'remove-unused-skill');
		writeChangeSet(item.apply(), root, { dryRun: false });
		assert.ok(!fs.existsSync(skill));
		assert.equal(fs.readFileSync(skill + '.bak', 'utf8'), 'keep me');
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('promote-memory appends to the target, is idempotent, and skips errored analyses', () => {
	const root = tmp();
	try {
		fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n');
		const analysis = {
			repo: 'a/b', totalMemories: 3, truncated: false, promotionCandidateCount: 2, repeatedGroupCount: 1,
			promotionTarget: { path: 'AGENTS.md', exists: true },
			promotionGroups: [{ displaySubject: 'Build', representativeFact: 'run pnpm build', repeatCount: 2, citations: [] }],
		} as unknown as ServerMemoriesAnalysis;
		const [item] = collectBacklog({ workspaceRoot: root, serverMemories: analysis });
		assert.equal(item.kind, 'promote-memory');
		writeChangeSet(item.apply(), root, { dryRun: false });
		const text = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
		assert.ok(text.startsWith('# Agents\n') && text.includes('run pnpm build'));
		assert.equal(item.apply().changes.length, 0);
		assert.equal(collectBacklog({ workspaceRoot: root, serverMemories: { ...analysis, error: 'boom' } }).length, 0);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('writeChangeSet refuses paths outside the workspace and stale modifies', () => {
	const root = tmp(); const other = tmp();
	try {
		const outside = path.join(other, 'x.txt');
		const r = writeChangeSet({ changes: [{ action: 'create', path: outside, after: 'x' }], notes: [] }, root, { dryRun: false });
		assert.equal(r.applied.length, 0);
		assert.ok(!fs.existsSync(outside));
		const f = path.join(root, 'f.txt');
		fs.writeFileSync(f, 'changed');
		const stale = writeChangeSet({ changes: [{ action: 'modify', path: f, before: 'old', after: 'new' }], notes: [] }, root, { dryRun: false });
		assert.equal(stale.skipped.length, 1);
		assert.equal(fs.readFileSync(f, 'utf8'), 'changed');
	} finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});

test('empty input gives an empty backlog; helpers behave', () => {
	assert.deepEqual(collectBacklog({ workspaceRoot: os.tmpdir() }), []);
	assert.equal(isInsideWorkspace('/a/b', '/a/b/c'), true);
	assert.equal(isInsideWorkspace('/a/b', '/a/bc'), false);
	assert.equal(removeMcpServerFromJson('not json', 'x'), undefined);
	assert.equal(removeMcpServerFromJson('{"servers":{}}', 'x'), undefined);
	assert.match(describeChangeSet({ changes: [{ action: 'create', path: '/p', after: 'a' }], notes: ['n'] }), /create \/p\n\+ a\nnote: n/);
});

test('toBacklogItemViews: serializable view carries id/kind/title/evidence and no apply function', () => {
	const root = tmp();
	try {
		const items = collectBacklog({ workspaceRoot: root, repeatedTasks: report(cluster()), curation: curation(root) });
		const view = toBacklogItemViews(items);
		assert.equal(view.items.length, 2);
		for (const item of view.items) {
			assert.deepEqual(Object.keys(item).sort(), ['evidence', 'id', 'kind', 'title']);
			assert.equal(typeof (item as any).apply, 'undefined');
		}
		// Round-trips through JSON unchanged (it is a payload).
		assert.deepEqual(JSON.parse(JSON.stringify(view)), view);
		// The view never carries prompt text even though the scaffold input did.
		assert.ok(!JSON.stringify(view).includes('SECRET'));
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('describeFileChange: per-change preview lines for create/modify/rename', () => {
	assert.deepEqual(describeFileChange({ action: 'create', path: '/p', after: 'a\nb' }), ['create /p', '+ a', '+ b']);
	assert.deepEqual(
		describeFileChange({ action: 'modify', path: '/p', before: 'a\nb', after: 'a\nc' }),
		['modify /p', '- b', '+ c'],
	);
	assert.deepEqual(describeFileChange({ action: 'rename', path: '/p', renameTo: '/p.bak' }), ['rename /p -> /p.bak']);
});
