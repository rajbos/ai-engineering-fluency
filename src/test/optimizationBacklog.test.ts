/**
 * Unit tests for the optimization backlog (src/optimizationBacklog.ts): grouping,
 * id stability, plan() dry-run output for each kind, apply-time workspace
 * containment, and the never-delete guarantees. All filesystem interaction uses
 * temporary directories.
 */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
	applyChangeSet,
	buildOptimizationBacklog,
	findBacklogItem,
	formatChangeSet,
	groupBacklogByKind,
	isJsonc,
	isStrictJson,
	OPTIMIZATION_BACKLOG_KINDS,
	OptimizationBacklogError,
	redactChangeSet,
	removeJsonObjectMember,
	resolveInsideWorkspace,
	skillScaffoldRelPath,
	toBacklogItemView,
	toWorkspaceRelativePath,
	type ChangeSet,
	type OptimizationBacklogItem,
	type OptimizationBacklogInput,
} from '../optimizationBacklog';
import type { MemoryFilesAnalysis, RepeatedTaskCluster, RepeatedTaskReport, ToolCurationAnalysis } from '../types';

// ---------------------------------------------------------------------------
// Temp directory registry — all dirs created via mkTmpDir() are removed after
// the entire test suite completes.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function clusterFixture(overrides: Partial<RepeatedTaskCluster> = {}): RepeatedTaskCluster {
	return {
		representativePrompt: 'run the tests and fix the failures please',
		sessionCount: 4,
		repositories: ['owner/repo'],
		sessions: [
			{ file: '/sessions/a.jsonl', lastInteraction: '2026-11-20T10:00:00Z', repository: 'owner/repo' },
			{ file: '/sessions/b.jsonl', lastInteraction: '2026-11-19T10:00:00Z', repository: 'owner/repo' },
		],
		sharedKeywords: ['tests', 'failures'],
		examplePrompts: ['please run the tests and fix any failures'],
		...overrides,
	};
}

function repeatedTasksFixture(clusters: RepeatedTaskCluster[] = [clusterFixture()]): RepeatedTaskReport {
	return { minClusterSize: 2, sessionsScanned: 6, clusters };
}

/** A curation analysis with one unused MCP server (two config files) and one unused skill. */
function curationFixture(workspaceRoot: string, opts: { outsideFile?: string } = {}): ToolCurationAnalysis {
	const mcpJson = path.join(workspaceRoot, '.vscode', 'mcp.json');
	const skillMd = path.join(workspaceRoot, '.github', 'skills', 'old-skill', 'SKILL.md');
	const outside = opts.outsideFile ?? path.join(mkTmpDir('backlog-outside-'), '.mcp.json');
	return {
		windowDays: 30,
		availableTools: [
			{ name: 'mcp__unused-server', description: 'MCP server: unused-server', source: 'mcp', server: 'unused-server', configFiles: [mcpJson, outside] },
			{ name: 'old-skill', description: 'Skill: old-skill', source: 'skill', skillPath: '.github/skills/old-skill/SKILL.md', configFiles: [skillMd] },
		],
		usedTools: [],
		unusedTools: [
			{ name: 'mcp__unused-server', description: 'MCP server: unused-server', source: 'mcp', server: 'unused-server', configFiles: [mcpJson, outside] },
			{ name: 'old-skill', description: 'Skill: old-skill', source: 'skill', skillPath: '.github/skills/old-skill/SKILL.md', configFiles: [skillMd] },
		],
		underusedMcpServers: [{ server: 'unused-server', availableToolCount: 1, usedToolCount: 0, configFiles: [mcpJson, outside] }],
		underusedAgentPlugins: [],
		estimatedPromptBloat: { totalTokens: 42, byServer: { 'unused-server': 42 } },
		recommendations: [{ type: 'disable-mcp-server', target: 'unused-server', reason: 'unused', estimatedTokenSavings: 42 }],
	};
}

function memoryFilesFixture(workspaceRoot: string): MemoryFilesAnalysis {
	const memoryPath = path.join(mkTmpDir('backlog-mem-'), 'repo', 'project-conventions.md');
	writeFile(memoryPath, '# Conventions\n\nAlways run tests before pushing.\n');
	return {
		staleDays: 90,
		largeFileBytes: 10 * 1024,
		files: [{
			path: memoryPath,
			scope: 'repo',
			workspaceName: workspaceRoot,
			sizeBytes: 52,
			mtimeMs: Date.parse('2026-10-01T00:00:00Z'),
			title: 'project-conventions',
		}],
		byWorkspace: [],
		totalFiles: 1,
		totalBytes: 52,
		staleFileCount: 1,
		largeFileCount: 0,
	};
}

function fullInput(workspaceRoot: string): OptimizationBacklogInput {
	return {
		repeatedTasks: repeatedTasksFixture(),
		curation: curationFixture(workspaceRoot),
		memoryFiles: memoryFilesFixture(workspaceRoot),
	};
}

// ---------------------------------------------------------------------------
// Grouping and id stability
// ---------------------------------------------------------------------------

test('buildOptimizationBacklog groups items by kind in the canonical order and sorts by id', () => {
	const root = mkTmpDir('backlog-group-');
	const items = buildOptimizationBacklog(fullInput(root), { workspaceRoot: root });
	assert.deepEqual(items.map(i => i.kind), [...OPTIMIZATION_BACKLOG_KINDS]);
	const groups = groupBacklogByKind(items);
	assert.deepEqual(Object.keys(groups), [...OPTIMIZATION_BACKLOG_KINDS]);
	for (const kind of OPTIMIZATION_BACKLOG_KINDS) {
		assert.deepEqual(groups[kind].map(i => i.id), items.filter(i => i.kind === kind).map(i => i.id));
	}
});

test('ids are stable across runs and derived from the finding only', () => {
	const root = mkTmpDir('backlog-ids-');
	const input = fullInput(root);
	const first = buildOptimizationBacklog(input, { workspaceRoot: root }).map(i => i.id);
	const second = buildOptimizationBacklog(input, { workspaceRoot: root }).map(i => i.id);
	assert.deepEqual(first, second);
	assert.ok(first.includes('create-skill:tests-failures'));
	assert.ok(first.includes('remove-unused-mcp:unused-server'));
	assert.ok(first.includes('remove-unused-skill:old-skill'));
	assert.ok(first.some(id => id.startsWith('promote-memory:')));
});

test('duplicate skill-name suggestions collapse to one item (first cluster wins)', () => {
	const root = mkTmpDir('backlog-dupe-');
	const clusters = [
		clusterFixture({ sessionCount: 5, sharedKeywords: ['tests', 'failures'] }),
		clusterFixture({ sessionCount: 2, sharedKeywords: ['tests', 'failures'], representativePrompt: 'a different representative prompt for the same task' }),
	];
	const items = buildOptimizationBacklog({ repeatedTasks: repeatedTasksFixture(clusters) }, { workspaceRoot: root });
	const skillItems = items.filter(i => i.kind === 'create-skill');
	assert.equal(skillItems.length, 1);
	assert.equal(skillItems[0].evidence.includes('5 session(s)'), true);
});

test('absent data yields an empty backlog (friendly empty state on every host)', () => {
	const root = mkTmpDir('backlog-empty-');
	assert.deepEqual(buildOptimizationBacklog({}, { workspaceRoot: root }), []);
	assert.deepEqual(buildOptimizationBacklog({ repeatedTasks: null, curation: null, memoryFiles: null }, { workspaceRoot: root }), []);
	assert.equal(findBacklogItem([], 'create-skill:x'), null);
});

test('toBacklogItemView is the serializable shape (no plan function)', () => {
	const root = mkTmpDir('backlog-view-');
	const item = buildOptimizationBacklog(fullInput(root), { workspaceRoot: root })[0];
	const view = toBacklogItemView(item);
	assert.deepEqual(Object.keys(view).sort(), ['evidence', 'id', 'kind', 'title']);
	assert.equal(JSON.parse(JSON.stringify(view)).id, item.id);
});

// ---------------------------------------------------------------------------
// Path safety
// ---------------------------------------------------------------------------

test('resolveInsideWorkspace rejects paths escaping the workspace root', () => {
	const root = mkTmpDir('backlog-escape-');
	assert.equal(resolveInsideWorkspace(root, 'AGENTS.md'), path.join(root, 'AGENTS.md'));
	assert.throws(() => resolveInsideWorkspace(root, '../outside.md'), OptimizationBacklogError);
	assert.throws(() => resolveInsideWorkspace(root, path.join(root, '..', 'evil')), OptimizationBacklogError);
	assert.throws(() => resolveInsideWorkspace(root, '/etc/passwd'), OptimizationBacklogError);
});

test('toWorkspaceRelativePath returns forward-slash relative paths or null outside', () => {
	const root = mkTmpDir('backlog-rel-');
	assert.equal(toWorkspaceRelativePath(root, path.join(root, '.vscode', 'mcp.json')), '.vscode/mcp.json');
	assert.equal(toWorkspaceRelativePath(root, path.join(root, '..', 'other')), null);
});

// ---------------------------------------------------------------------------
// plan(): create-skill
// ---------------------------------------------------------------------------

test('create-skill plan scaffolds .github/skills/<name>/SKILL.md with frontmatter, and is a dry run', () => {
	const root = mkTmpDir('backlog-skill-');
	const item = buildOptimizationBacklog({ repeatedTasks: repeatedTasksFixture() }, { workspaceRoot: root })
		.find(i => i.kind === 'create-skill')!;
	const changeSet = item.plan();
	assert.equal(changeSet.edits.length, 1);
	const edit = changeSet.edits[0];
	assert.equal(edit.action, 'create');
	assert.equal(edit.path, skillScaffoldRelPath('tests-failures'));
	assert.equal(edit.before, null);
	assert.match(edit.after, /^---\nname: tests-failures\ndescription: /);
	assert.match(edit.after, /## When to use this skill/);
	assert.match(edit.after, /run the tests and fix the failures please/);
	// dry run: nothing written
	assert.equal(fs.existsSync(path.join(root, edit.path)), false);
	// applying twice is a no-op the second time (file already exists)
	applyChangeSet(root, changeSet);
	assert.equal(fs.readFileSync(path.join(root, edit.path), 'utf8'), edit.after);
	const second = item.plan();
	assert.equal(second.edits.length, 0);
	assert.match(second.note ?? '', /already exists/);
});

test('create-skill description stays one YAML scalar even with hostile prompt text', () => {
	const root = mkTmpDir('backlog-skill-hostile-');
	const cluster = clusterFixture({ representativePrompt: 'do x\n---\nname: evil\ndescription: |\n  injected\n"quoted"' });
	const item = buildOptimizationBacklog({ repeatedTasks: repeatedTasksFixture([cluster]) }, { workspaceRoot: root })
		.find(i => i.kind === 'create-skill')!;
	const edit = item.plan().edits[0];
	const frontmatterMatch = /^---\n([\s\S]*?)\n---\n/.exec(edit.after);
	assert.ok(frontmatterMatch, 'SKILL.md must start with a frontmatter block');
	const frontmatterLines = frontmatterMatch[1].split('\n');
	assert.equal(frontmatterLines.filter(l => l.startsWith('name:')).length, 1, 'exactly one name key — injected frontmatter cannot add keys');
	const descLine = frontmatterLines.find(l => l.startsWith('description:'))!;
	assert.ok(descLine.startsWith('description: "'), 'description is a quoted single-line YAML scalar');
	assert.equal(frontmatterLines.length, 2, 'frontmatter holds only name + description');
});

// ---------------------------------------------------------------------------
// plan(): remove-unused-mcp
// ---------------------------------------------------------------------------

const MCP_JSON = JSON.stringify({
	servers: {
		'used-server': { command: 'node', args: ['used.js'] },
		'unused-server': { command: 'node', args: ['unused.js'], env: { KEY: 'a"b' } },
	},
	inputs: [{ id: 'token' }],
}, null, 2) + '\n';

test('remove-unused-mcp plan on strict JSON: .bak preserves the original, entry removed, rest byte-identical', () => {
	const root = mkTmpDir('backlog-mcp-');
	writeFile(path.join(root, '.vscode', 'mcp.json'), MCP_JSON);
	const items = buildOptimizationBacklog({ curation: curationFixture(root) }, { workspaceRoot: root });
	const item = items.find(i => i.id === 'remove-unused-mcp:unused-server')!;
	assert.ok(item, 'expected an unused-mcp item');
	assert.match(item.evidence, /outside the workspace, left untouched/);
	const changeSet = item.plan();
	// Only the in-workspace config file is planned; the outside one is left alone.
	assert.deepEqual(changeSet.edits.map(e => e.path).sort(), ['.vscode/mcp.json', '.vscode/mcp.json.bak']);
	const bak = changeSet.edits.find(e => e.path.endsWith('.bak'))!;
	assert.equal(bak.action, 'create');
	assert.equal(bak.after, MCP_JSON, 'the .bak must preserve the removed entry verbatim');
	const edit = changeSet.edits.find(e => e.path === '.vscode/mcp.json')!;
	assert.equal(edit.before, MCP_JSON);
	const parsed = JSON.parse(edit.after);
	assert.deepEqual(Object.keys(parsed.servers), ['used-server']);
	assert.deepEqual(parsed.inputs, [{ id: 'token' }]);
	assert.equal(isStrictJson(edit.after), true, 'edited file must stay strict JSON');
	// dry run wrote nothing; apply writes both files and never deletes content
	assert.equal(fs.existsSync(path.join(root, '.vscode', 'mcp.json.bak')), false);
	applyChangeSet(root, changeSet);
	assert.equal(fs.readFileSync(path.join(root, '.vscode', 'mcp.json.bak'), 'utf8'), MCP_JSON);
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(root, '.vscode', 'mcp.json'), 'utf8')).servers), ['used-server']);
});

test('remove-unused-mcp plan on JSONC: removed entry preserved as a commented-out block', () => {
	const root = mkTmpDir('backlog-mcp-jsonc-');
	const jsonc = '// top comment\n{\n  "servers": {\n    "unused-server": { "command": "node" }, // trailing comment\n    "used-server": { "command": "node" },\n  },\n}\n';
	writeFile(path.join(root, '.vscode', 'mcp.json'), jsonc);
	assert.equal(isJsonc(jsonc), true);
	assert.equal(isStrictJson(jsonc), false);
	const item = buildOptimizationBacklog({ curation: curationFixture(root) }, { workspaceRoot: root })
		.find(i => i.id === 'remove-unused-mcp:unused-server')!;
	const changeSet = item.plan();
	assert.equal(changeSet.edits.length, 1, 'JSONC gets a single edit, no .bak');
	const edit = changeSet.edits[0];
	assert.equal(edit.action, 'edit');
	assert.match(edit.after, /\/\*\n \* Removed by ai-engineering-fluency/);
	assert.match(edit.after, /"unused-server": \{ "command": "node" \}/, 'removed entry preserved in the comment block');
	// The JSON body (before the appended comment block) no longer holds the entry,
	// while every other comment and the used server survive byte-for-byte.
	const body = edit.after.slice(0, edit.after.indexOf('/*\n * Removed'));
	assert.ok(!body.includes('unused-server'), 'entry removed from the JSON body');
	assert.ok(body.includes('"used-server"'));
	assert.ok(body.includes('// top comment'));
	assert.ok(body.includes('// trailing comment'));
	applyChangeSet(root, changeSet);
	assert.equal(fs.readFileSync(path.join(root, '.vscode', 'mcp.json'), 'utf8'), edit.after);
});

test('remove-unused-mcp skips servers whose only config files are outside the workspace', () => {
	const root = mkTmpDir('backlog-mcp-outside-');
	const outsideFile = path.join(mkTmpDir('backlog-mcp-outside2-'), '.mcp.json');
	const entry = (configFiles: string[]) => ({ name: 'mcp__unused-server', description: 'MCP server: unused-server', source: 'mcp' as const, server: 'unused-server', configFiles });
	const curation = (configFiles: string[]): ToolCurationAnalysis => ({
		windowDays: 30,
		availableTools: [entry(configFiles)],
		usedTools: [],
		unusedTools: [entry(configFiles)],
		underusedMcpServers: [{ server: 'unused-server', availableToolCount: 1, usedToolCount: 0, configFiles }],
		underusedAgentPlugins: [],
		estimatedPromptBloat: { totalTokens: 0, byServer: {} },
		recommendations: [],
	});
	const inside = buildOptimizationBacklog({ curation: curation([path.join(root, '.vscode', 'mcp.json')]) }, { workspaceRoot: root });
	assert.equal(inside.filter(i => i.kind === 'remove-unused-mcp').length, 1, 'in-workspace file is planned');
	const outsideOnly = buildOptimizationBacklog({ curation: curation([outsideFile]) }, { workspaceRoot: root });
	assert.equal(outsideOnly.filter(i => i.kind === 'remove-unused-mcp').length, 0, 'outside-only server produces no item');
});

test('remove-unused-mcp plan notes unparseable or already-absent entries instead of failing', () => {
	const root = mkTmpDir('backlog-mcp-bad-');
	writeFile(path.join(root, '.vscode', 'mcp.json'), '{ not json at all');
	const item = buildOptimizationBacklog({ curation: curationFixture(root) }, { workspaceRoot: root })
		.find(i => i.id === 'remove-unused-mcp:unused-server')!;
	const changeSet = item.plan();
	assert.equal(changeSet.edits.length, 0);
	assert.match(changeSet.note ?? '', /could not parse/);
});

// ---------------------------------------------------------------------------
// plan(): remove-unused-skill
// ---------------------------------------------------------------------------

test('remove-unused-skill plan moves SKILL.md to SKILL.md.disabled (content preserved, nothing deleted)', () => {
	const root = mkTmpDir('backlog-skillrm-');
	const skillMd = path.join(root, '.github', 'skills', 'old-skill', 'SKILL.md');
	writeFile(skillMd, '---\nname: old-skill\ndescription: old\n---\n\n# Old skill\n');
	const item = buildOptimizationBacklog({ curation: curationFixture(root) }, { workspaceRoot: root })
		.find(i => i.id === 'remove-unused-skill:old-skill')!;
	const changeSet = item.plan();
	assert.equal(changeSet.edits.length, 1);
	const edit = changeSet.edits[0];
	assert.equal(edit.action, 'move');
	assert.equal(edit.path, '.github/skills/old-skill/SKILL.md');
	assert.equal(edit.toPath, '.github/skills/old-skill/SKILL.md.disabled');
	assert.equal(edit.before, edit.after);
	applyChangeSet(root, changeSet);
	assert.equal(fs.existsSync(skillMd), false);
	assert.equal(fs.readFileSync(skillMd + '.disabled', 'utf8'), edit.after, 'original content preserved at the .disabled path');
});

// ---------------------------------------------------------------------------
// plan(): promote-memory
// ---------------------------------------------------------------------------

test('promote-memory plan appends a marked section to AGENTS.md and leaves the memory file untouched', () => {
	const root = mkTmpDir('backlog-mem-');
	writeFile(path.join(root, 'AGENTS.md'), '# My project\n\nExisting content.\n');
	const analysis = memoryFilesFixture(root);
	const item = buildOptimizationBacklog({ memoryFiles: analysis }, { workspaceRoot: root })
		.find(i => i.kind === 'promote-memory')!;
	const changeSet = item.plan();
	assert.equal(changeSet.edits.length, 1);
	const edit = changeSet.edits[0];
	assert.equal(edit.action, 'edit');
	assert.equal(edit.path, 'AGENTS.md');
	assert.match(edit.after, /# My project/);
	assert.match(edit.after, /ai-engineering-fluency:promoted-memory promote-memory:/);
	assert.match(edit.after, /Always run tests before pushing\./);
	applyChangeSet(root, changeSet);
	assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /Promoted memory: project-conventions/);
	// idempotent: planning again reports already promoted
	const second = item.plan();
	assert.equal(second.edits.length, 0);
	assert.match(second.note ?? '', /already contains/);
	// the source memory file is never modified or deleted
	assert.match(fs.readFileSync(analysis.files[0].path, 'utf8'), /Always run tests/);
});

test('promote-memory creates AGENTS.md when missing, and ignores memory files of other workspaces', () => {
	const root = mkTmpDir('backlog-mem2-');
	const otherRoot = mkTmpDir('backlog-mem-other-');
	const analysis = memoryFilesFixture(otherRoot); // workspaceName points elsewhere
	const items = buildOptimizationBacklog({ memoryFiles: analysis }, { workspaceRoot: root });
	assert.equal(items.filter(i => i.kind === 'promote-memory').length, 0);
	const own = memoryFilesFixture(root);
	const item = buildOptimizationBacklog({ memoryFiles: own }, { workspaceRoot: root }).find(i => i.kind === 'promote-memory')!;
	const edit = item.plan().edits[0];
	assert.equal(edit.action, 'create');
	assert.equal(edit.before, null);
	applyChangeSet(root, item.plan());
	assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /Promoted memory/);
});

// ---------------------------------------------------------------------------
// applyChangeSet safety
// ---------------------------------------------------------------------------

test('applyChangeSet refuses a crafted edit that escapes the workspace and writes nothing outside', () => {
	const root = mkTmpDir('backlog-apply-escape-');
	const outside = path.join(mkTmpDir('backlog-apply-outside-'), 'evil.txt');
	const changeSet: ChangeSet = {
		itemId: 'remove-unused-mcp:x',
		kind: 'remove-unused-mcp',
		edits: [{ action: 'create', path: path.relative(root, outside), before: null, after: 'pwned' }],
	};
	assert.throws(() => applyChangeSet(root, changeSet), OptimizationBacklogError);
	assert.equal(fs.existsSync(outside), false);
});

test('applyChangeSet dryRun validates and reports without writing', () => {
	const root = mkTmpDir('backlog-dry-');
	const items = buildOptimizationBacklog({ repeatedTasks: repeatedTasksFixture() }, { workspaceRoot: root });
	const changeSet = items[0].plan();
	const applied = applyChangeSet(root, changeSet, { dryRun: true });
	assert.equal(applied.length, 1);
	assert.equal(fs.existsSync(path.join(root, changeSet.edits[0].path)), false, 'dry run must not write');
});

test('applyChangeSet refuses to clobber a file whose content changed since plan()', () => {
	const root = mkTmpDir('backlog-clobber-');
	const target = path.join(root, 'AGENTS.md');
	writeFile(target, '# original\n');
	const analysis = memoryFilesFixture(root);
	const item = buildOptimizationBacklog({ memoryFiles: analysis }, { workspaceRoot: root }).find(i => i.kind === 'promote-memory')!;
	const changeSet = item.plan();
	writeFile(target, '# changed by someone else in between\n');
	assert.throws(() => applyChangeSet(root, changeSet), /does not match the planned 'before'/);
	assert.equal(fs.readFileSync(target, 'utf8'), '# changed by someone else in between\n');
});

// ---------------------------------------------------------------------------
// JSON member removal, redaction, formatting
// ---------------------------------------------------------------------------

test('removeJsonObjectMember removes first, middle and last members with their comma', () => {
	const text = '{"a": 1, "b": {"x": [1, 2]}, "c": "str"}';
	const rmB = removeJsonObjectMember(text, [], 'b');
	assert.equal(rmB.text, '{"a": 1, "c": "str"}');
	assert.equal(rmB.removed, '"b": {"x": [1, 2]}');
	const rmA = removeJsonObjectMember(text, [], 'a');
	assert.equal(rmA.text, '{"b": {"x": [1, 2]}, "c": "str"}');
	const rmC = removeJsonObjectMember(text, [], 'c');
	assert.equal(rmC.text, '{"a": 1, "b": {"x": [1, 2]}}');
	assert.equal(removeJsonObjectMember(text, [], 'missing').removed, null);
	const nested = removeJsonObjectMember('{"servers": {"s1": {}, "s2": {}}}', ['servers'], 's1');
	assert.equal(nested.text, '{"servers": {"s2": {}}}');
});

test('redactChangeSet keeps structure but drops content', () => {
	const root = mkTmpDir('backlog-redact-');
	const changeSet = buildOptimizationBacklog({ repeatedTasks: repeatedTasksFixture() }, { workspaceRoot: root })[0].plan();
	const redacted = redactChangeSet(changeSet);
	assert.equal(redacted.edits.length, changeSet.edits.length);
	assert.equal(redacted.edits[0].before, null);
	assert.match(redacted.edits[0].after, /^<redacted \d+ chars, fnv1a:[0-9a-f]{8}>$/);
	assert.ok(!redacted.edits[0].after.includes('run the tests'));
});

test('formatChangeSet renders create/move/diff lines', () => {
	const root = mkTmpDir('backlog-fmt-');
	const items: OptimizationBacklogItem[] = buildOptimizationBacklog(fullInput(root), { workspaceRoot: root });
	const text = formatChangeSet(items.find(i => i.kind === 'create-skill')!.plan());
	assert.match(text, /ChangeSet for create-skill:tests-failures \(create-skill\)/);
	assert.match(text, /create \.github\/skills\/tests-failures\/SKILL\.md/);
	assert.match(text, /\+ ---/);
	const empty = formatChangeSet({ itemId: 'x', kind: 'promote-memory', edits: [], note: 'nothing to do' });
	assert.match(empty, /\(no file changes\)/);
});
