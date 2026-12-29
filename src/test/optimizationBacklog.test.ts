import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	collectBacklog, writeChangeSet, describeChangeSet, backlogItemId, isInsideWorkspace, removeMcpServerFromJson,
	redactChangeSet, toBacklogJson,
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

test('create-skill: stable id, scaffold has no prompt text, written only on non-dry-run', async () => {
	const root = tmp();
	try {
		const a = await collectBacklog({ workspaceRoot: root, repeatedTasks: report(cluster()) });
		const b = await collectBacklog({ workspaceRoot: root, repeatedTasks: report(cluster({ sessionCount: 9 })) });
		assert.equal(a.length, 1);
		assert.equal(a[0].id, b[0].id);
		assert.equal(a[0].id, backlogItemId('create-skill', 'release-notes'));
		const plan = (await a[0].apply());
		assert.equal(plan.changes.length, 1);
		assert.ok(!plan.changes[0].after!.includes('SECRET'));
		assert.match(plan.changes[0].after!, /^---\nname: release-notes\ndescription: /);
		const dry = await writeChangeSet(plan, root);
		assert.equal(dry.dryRun, true);
		assert.ok(!fs.existsSync(plan.changes[0].path));
		await writeChangeSet(plan, root, { dryRun: false });
		assert.ok(fs.existsSync(path.join(root, '.github', 'skills', 'release-notes', 'SKILL.md')));
		assert.equal((await collectBacklog({ workspaceRoot: root, repeatedTasks: report(cluster()) })).length, 0);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('remove-unused-mcp: keeps a .bak, preserves other servers and indentation', async () => {
	const root = tmp();
	try {
		const file = path.join(root, '.vscode', 'mcp.json');
		fs.mkdirSync(path.dirname(file));
		const original = '{\n\t"servers": {\n\t\t"old": {"command": "x"},\n\t\t"keep": {"command": "y"}\n\t}\n}\n';
		fs.writeFileSync(file, original);
		const items = await collectBacklog({ workspaceRoot: root, curation: curation(root) });
		assert.equal(items.length, 1);
		assert.equal(items[0].kind, 'remove-unused-mcp');
		await writeChangeSet((await items[0].apply()), root, { dryRun: false });
		assert.equal(fs.readFileSync(file + '.bak', 'utf8'), original);
		const after = JSON.parse(fs.readFileSync(file, 'utf8'));
		assert.deepEqual(Object.keys(after.servers), ['keep']);
		assert.ok(fs.readFileSync(file, 'utf8').includes('\n\t"servers"'));
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('remove-unused-mcp: ignores used servers and configs outside the workspace', async () => {
	const root = tmp(); const other = tmp();
	try {
		const used = curation(root, { underusedMcpServers: [{ server: 's', availableToolCount: 2, usedToolCount: 1, configFiles: [path.join(root, 'x.json')] }] });
		assert.equal((await collectBacklog({ workspaceRoot: root, curation: used })).length, 0);
		const outside = curation(root, { underusedMcpServers: [{ server: 's', availableToolCount: 1, usedToolCount: 0, configFiles: [path.join(other, 'mcp.json')] }] });
		assert.equal((await collectBacklog({ workspaceRoot: root, curation: outside })).length, 0);
	} finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});

test('remove-unused-skill renames SKILL.md instead of deleting it', async () => {
	const root = tmp();
	try {
		const skill = path.join(root, '.github', 'skills', 'old', 'SKILL.md');
		fs.mkdirSync(path.dirname(skill), { recursive: true });
		fs.writeFileSync(skill, 'keep me');
		const c = curation(root, { underusedMcpServers: [], unusedTools: [{ name: 'old', description: '', source: 'skill', configFiles: [skill] }] });
		const [item] = await collectBacklog({ workspaceRoot: root, curation: c });
		assert.equal(item.kind, 'remove-unused-skill');
		await writeChangeSet((await item.apply()), root, { dryRun: false });
		assert.ok(!fs.existsSync(skill));
		assert.equal(fs.readFileSync(skill + '.bak', 'utf8'), 'keep me');
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('promote-memory appends to the target, is idempotent, and skips errored analyses', async () => {
	const root = tmp();
	try {
		fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n');
		const analysis = {
			repo: 'a/b', totalMemories: 3, truncated: false, promotionCandidateCount: 2, repeatedGroupCount: 1,
			promotionTarget: { path: 'AGENTS.md', exists: true },
			promotionGroups: [{ displaySubject: 'Build', representativeFact: 'run pnpm build', repeatCount: 2, citations: [] }],
		} as unknown as ServerMemoriesAnalysis;
		const [item] = await collectBacklog({ workspaceRoot: root, serverMemories: analysis });
		assert.equal(item.kind, 'promote-memory');
		await writeChangeSet((await item.apply()), root, { dryRun: false });
		const text = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
		assert.ok(text.startsWith('# Agents\n') && text.includes('run pnpm build'));
		assert.equal((await item.apply()).changes.length, 0);
		assert.equal((await collectBacklog({ workspaceRoot: root, serverMemories: { ...analysis, error: 'boom' } })).length, 0);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('writeChangeSet refuses paths outside the workspace and stale modifies', async () => {
	const root = tmp(); const other = tmp();
	try {
		const outside = path.join(other, 'x.txt');
		const r = await writeChangeSet({ changes: [{ action: 'create', path: outside, after: 'x' }], notes: [] }, root, { dryRun: false });
		assert.equal(r.applied.length, 0);
		assert.ok(!fs.existsSync(outside));
		const f = path.join(root, 'f.txt');
		fs.writeFileSync(f, 'changed');
		const stale = await writeChangeSet({ changes: [{ action: 'modify', path: f, before: 'old', after: 'new' }], notes: [] }, root, { dryRun: false });
		assert.equal(stale.skipped.length, 1);
		assert.equal(fs.readFileSync(f, 'utf8'), 'changed');
	} finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});

test('empty input gives an empty backlog; helpers behave', async () => {
	assert.deepEqual(await collectBacklog({ workspaceRoot: os.tmpdir() }), []);
	assert.equal(isInsideWorkspace('/a/b', '/a/b/c'), true);
	assert.equal(isInsideWorkspace('/a/b', '/a/bc'), false);
	assert.equal(removeMcpServerFromJson('not json', 'x'), undefined);
	assert.equal(removeMcpServerFromJson('{"servers":{}}', 'x'), undefined);
	assert.match(describeChangeSet({ changes: [{ action: 'create', path: '/p', after: 'a' }], notes: ['n'] }), /create \/p\n\+ a\nnote: n/);
});

test('toBacklogJson withholds prompt-derived skill names unless prompts are included', async () => {
	const root = tmp();
	try {
		const items = await collectBacklog({ workspaceRoot: root, repeatedTasks: report(cluster()) });
		const redacted = toBacklogJson(items, false);
		assert.equal(redacted.promptsIncluded, false);
		assert.ok(!JSON.stringify(redacted).includes('release-notes'));
		assert.equal(redacted.items[0].title, 'Create a skill for a repeated task');
		assert.equal(redacted.items[0].id, items[0].id);
		assert.equal(redacted.items[0].kind, 'create-skill');
		assert.ok(redacted.items[0].evidence.length > 0);
		const full = toBacklogJson(items, true);
		assert.equal(full.promptsIncluded, true);
		assert.ok(full.items[0].title.includes('release-notes'));
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('redactChangeSet hides file contents but keeps the change structure', async () => {
	const root = tmp();
	try {
		const [item] = await collectBacklog({ workspaceRoot: root, repeatedTasks: report(cluster()) });
		const plan = (await item.apply());
		const redacted = redactChangeSet(plan);
		assert.equal(redacted.changes.length, plan.changes.length);
		assert.equal(redacted.changes[0].action, 'create');
		assert.equal(redacted.changes[0].path, plan.changes[0].path);
		assert.match(redacted.changes[0].after!, /^<redacted \d+ chars, sha256:[0-9a-f]{12}>$/, 'content replaced by a placeholder');
		assert.ok(!describeChangeSet(redacted).includes('SECRET'));
		// The redaction is stable: same content, same placeholder hash.
		assert.equal(redactChangeSet(plan).changes[0].after, redacted.changes[0].after);
		// The original plan is untouched.
		assert.ok(plan.changes[0].after!.includes('release-notes'));
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('writeChangeSet dry run reports no-clobber violations instead of promising them', async () => {
	const root = tmp();
	try {
		const f = path.join(root, 'f.txt');
		fs.writeFileSync(f, 'changed on disk');
		// A stale modify and an already-existing create are both refused by the dry run.
		const dry = await writeChangeSet({
			changes: [
				{ action: 'modify', path: f, before: 'old', after: 'new' },
				{ action: 'create', path: f, after: 'something else' },
				{ action: 'rename', path: path.join(root, 'gone.txt'), renameTo: path.join(root, 'gone.txt.bak') },
			],
			notes: [],
		}, root, { dryRun: true });
		assert.equal(dry.applied.length, 0);
		assert.deepEqual(dry.skipped.map(s => s.slice(s.lastIndexOf(': ') + 2)), ['changed since it was planned', 'already exists', 'source file is gone']);
		assert.equal(fs.readFileSync(f, 'utf8'), 'changed on disk');
		// A matching modify passes the dry run and still writes nothing.
		const ok = await writeChangeSet({ changes: [{ action: 'modify', path: f, before: 'changed on disk', after: 'new' }], notes: [] }, root);
		assert.equal(ok.applied.length, 1);
		assert.equal(fs.readFileSync(f, 'utf8'), 'changed on disk');
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('writeChangeSet revalidates paths at write time, including through a symlink', async () => {
	const root = tmp(); const outside = tmp();
	try {
		const target = path.join(outside, 'secret.txt');
		fs.writeFileSync(target, 'outside');
		// Lexical escape is refused without any filesystem help.
		const escape = await writeChangeSet({ changes: [{ action: 'create', path: path.join(root, '..', 'escape.txt'), after: 'x' }], notes: [] }, root, { dryRun: false });
		assert.equal(escape.applied.length, 0);
		assert.ok(escape.skipped[0].includes('outside the workspace'));
		// A symlink inside the workspace that points outside is refused too — but only
		// where symlinks can be created (Windows needs privileges, so skip there).
		let link: string | undefined;
		try {
			link = path.join(root, 'link.txt');
			fs.symlinkSync(target, link);
		} catch {
			link = undefined;
		}
		if (link) {
			const viaLink = await writeChangeSet({ changes: [{ action: 'modify', path: link, before: 'outside', after: 'pwned' }], notes: [] }, root, { dryRun: false });
			assert.equal(viaLink.applied.length, 0);
			assert.ok(viaLink.skipped[0].includes('outside the workspace'));
			assert.equal(fs.readFileSync(target, 'utf8'), 'outside');
			const dryViaLink = await writeChangeSet({ changes: [{ action: 'create', path: link, after: 'x' }], notes: [] }, root, { dryRun: true });
			assert.equal(dryViaLink.applied.length, 0);
		}
	} finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});

test('remove-unused-mcp plans the .bak preservation before the edit that removes the entry', async () => {
	const root = tmp();
	try {
		const file = path.join(root, '.vscode', 'mcp.json');
		fs.mkdirSync(path.dirname(file));
		fs.writeFileSync(file, '{"servers":{"old":{},"keep":{}}}');
		const [item] = await collectBacklog({ workspaceRoot: root, curation: curation(root) });
		const plan = (await item.apply());
		assert.equal(plan.changes.length, 2);
		assert.deepEqual(plan.changes.map(c => c.action), ['create', 'modify']);
		assert.equal(plan.changes[0].path, `${file}.bak`);
		assert.equal(plan.changes[0].after, '{"servers":{"old":{},"keep":{}}}');
		// A second apply after the write has nothing left to remove.
		await writeChangeSet(plan, root, { dryRun: false });
		const replan = (await item.apply());
		assert.equal(replan.changes.length, 0);
		assert.ok(replan.notes[0].includes('not editable'));
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});
