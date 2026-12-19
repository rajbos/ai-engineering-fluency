/**
 * Claude Code projects: a Claude desktop session that started side sessions is a coordinator, every
 * session below it a child. Synthetic session-metadata fixtures only (never real app data).
 */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	buildClaudeCodeProjects, claudeCodeTranscriptPath, ClaudeCodeProjectsAccess, extractClaudeCodeSessionId, loadClaudeCodeProjects,
	parseClaudeDesktopSessionRecord, projectSessionUuid, resolveClaudeLatestChildFiles, UNTITLED_CLAUDE_PROJECT_NAME,
	type ClaudeDesktopSessionRecord,
} from '../claudeCodeProjects';
import { latestProjectChild } from '../copilotProjectInsights';

const ROOT_CLI = 'c1000000-0000-4000-8000-000000000001';
const CHILD_A_CLI = 'a1000000-0000-4000-8000-000000000001';
const CHILD_B_CLI = 'a1000000-0000-4000-8000-000000000002';
const GRANDCHILD_CLI = 'a1000000-0000-4000-8000-000000000003';
const LONE_CLI = 'b1000000-0000-4000-8000-000000000001';
const ORPHAN_CLI = 'b1000000-0000-4000-8000-000000000002';

const tmpDirs: string[] = [];
after(() => { for (const dir of tmpDirs) { fs.rmSync(dir, { recursive: true, force: true }); } });

function meta(id: string, cli: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { sessionId: `local_${id}`, cliSessionId: cli, title: `Session ${id}`, cwd: '/work/demo', isArchived: false, ...extra };
}

function rec(id: string, cli: string, parent: string | null, lastActivity: string, title: string | null = `Session ${id}`): ClaudeDesktopSessionRecord {
	return { sessionId: `local_${id}`, cliSessionIds: [cli], title, createdAt: lastActivity, lastActivity, archived: false, cwd: '/work/demo', parentSessionId: parent ? `local_${parent}` : null };
}

test('parseClaudeDesktopSessionRecord: reads the link and both transcript ids, ignores other files', () => {
	const r = parseClaudeDesktopSessionRecord(JSON.stringify(meta('child', CHILD_A_CLI.toUpperCase(), {
		lastAssistantCliSessionId: CHILD_B_CLI, createdAt: Date.parse('2026-12-01T10:00:00Z'), lastActivityAt: Date.parse('2026-12-02T10:00:00Z'),
		isArchived: true, spawnedFrom: { sessionId: 'local_root', taskId: 't1', sideSession: true },
	})));
	assert.ok(r);
	assert.deepEqual(r.cliSessionIds, [CHILD_B_CLI, CHILD_A_CLI], 'lowercased, both transcripts, the one the latest reply went to first');
	const outOfRange = parseClaudeDesktopSessionRecord(JSON.stringify(meta('far', ROOT_CLI, { createdAt: 9e15, lastActivityAt: 'not a date' })));
	assert.equal(outOfRange?.createdAt, null, 'a number outside the Date range is skipped, not thrown');
	assert.equal(outOfRange?.lastActivity, null);
	assert.equal(r.parentSessionId, 'local_root');
	assert.equal(r.lastActivity, '2026-12-02T10:00:00.000Z');
	assert.equal(r.archived, true);
	assert.equal(parseClaudeDesktopSessionRecord('{"sessionId": '), null, 'malformed JSON');
	assert.equal(parseClaudeDesktopSessionRecord('{"scheduledTasks": []}'), null, 'not a session record');
	assert.deepEqual(parseClaudeDesktopSessionRecord(JSON.stringify(meta('x', 'not-a-uuid')))?.cliSessionIds, []);
});

test('buildClaudeCodeProjects: the starting session is the coordinator, every descendant its child, newest first', () => {
	const projects = buildClaudeCodeProjects([
		rec('root', ROOT_CLI, null, '2026-12-01T09:00:00Z', 'Coordinate the release'),
		rec('a', CHILD_A_CLI, 'root', '2026-12-03T09:00:00Z'),
		rec('b', CHILD_B_CLI, 'root', '2026-12-05T09:00:00Z'),
		rec('g', GRANDCHILD_CLI, 'a', '2026-12-04T09:00:00Z'),
		rec('lone', LONE_CLI, null, '2026-12-05T09:00:00Z'),
		rec('orphan', ORPHAN_CLI, 'deleted-parent', '2026-12-05T09:00:00Z'),
	], '/home/u/.claude');
	assert.deepEqual(projects.memberships.get(ROOT_CLI), { role: 'coordinator', projectSessionId: ROOT_CLI, projectName: 'Coordinate the release', source: 'claude-code' });
	assert.deepEqual(projects.memberships.get(CHILD_A_CLI), { role: 'child', projectSessionId: ROOT_CLI, projectName: 'Coordinate the release', source: 'claude-code' });
	assert.equal(projects.memberships.get(GRANDCHILD_CLI)?.projectSessionId, ROOT_CLI, 'a side session of a side session belongs to the root project');
	assert.equal(projects.memberships.has(LONE_CLI), false, 'a session that started nothing and was started by nothing stays outside');
	assert.equal(projects.memberships.has(ORPHAN_CLI), false, 'a parent whose metadata is gone gives no project');
	assert.equal(projects.records.length, 1);
	const [record] = projects.records;
	assert.deepEqual(record.children.map(c => c.sessionId), [CHILD_B_CLI, GRANDCHILD_CLI, CHILD_A_CLI], 'newest activity first');
	assert.equal(projects.childFiles.get(CHILD_B_CLI), claudeCodeTranscriptPath('/work/demo', CHILD_B_CLI, '/home/u/.claude'));
	assert.equal(record.inputTokens, 0, 'the app keeps no token totals: the logs provide them');
	const latest = latestProjectChild(record, { sessionsById: new Map(), childFiles: projects.childFiles });
	assert.equal(latest?.uuid, CHILD_B_CLI);
	assert.equal(latest?.name, 'Session b');
	assert.equal(latest?.sessionFile, projects.childFiles.get(CHILD_B_CLI));
});

test('buildClaudeCodeProjects: untitled coordinator, cycles and sessions without a transcript', () => {
	const untitled = buildClaudeCodeProjects([rec('root', ROOT_CLI, null, '2026-12-01T09:00:00Z', null), rec('a', CHILD_A_CLI, 'root', '2026-12-02T09:00:00Z')]);
	assert.equal(untitled.memberships.get(CHILD_A_CLI)?.projectName, UNTITLED_CLAUDE_PROJECT_NAME);
	const cycle = buildClaudeCodeProjects([rec('x', CHILD_A_CLI, 'y', '2026-12-01T09:00:00Z'), rec('y', CHILD_B_CLI, 'x', '2026-12-01T09:00:00Z')]);
	assert.equal(cycle.memberships.size, 0, 'a parent cycle has no root: nothing is sliced');
	const noTranscript = buildClaudeCodeProjects([{ ...rec('root', ROOT_CLI, null, '2026-12-01T09:00:00Z'), cliSessionIds: [] }, rec('a', CHILD_A_CLI, 'root', '2026-12-02T09:00:00Z')]);
	assert.equal(noTranscript.memberships.size, 0, 'a coordinator without a transcript cannot be sliced or linked');
});

test('claudeCodeTranscriptPath: the app folder name replaces every non-alphanumeric with a dash', () => {
	assert.equal(
		claudeCodeTranscriptPath('C:\\Users\\dev\\.claude\\worktrees\\repo\\my-branch', CHILD_A_CLI, '/h/.claude'),
		path.join('/h/.claude', 'projects', 'C--Users-dev--claude-worktrees-repo-my-branch', `${CHILD_A_CLI}.jsonl`),
	);
});

test('extractClaudeCodeSessionId / projectSessionUuid: top-level Claude Code transcripts and Copilot CLI logs only', () => {
	assert.equal(extractClaudeCodeSessionId(path.join('/h', '.claude', 'projects', '-work-demo', `${ROOT_CLI}.jsonl`)), ROOT_CLI);
	assert.equal(extractClaudeCodeSessionId(`C:\\Users\\dev\\.claude\\projects\\C--work\\${ROOT_CLI.toUpperCase()}.jsonl`), ROOT_CLI);
	assert.equal(extractClaudeCodeSessionId(path.join('/h', '.claude', 'projects', '-work-demo', ROOT_CLI, 'subagents', `${CHILD_A_CLI}.jsonl`)), null, 'sub-agent transcripts are part of their session');
	assert.equal(extractClaudeCodeSessionId(path.join('/h', '.claude', 'projects', '-work-demo', 'notes.jsonl')), null);
	assert.equal(extractClaudeCodeSessionId(path.join('/home', 'me', 'subagents', 'claude', 'projects', '-w', `${ROOT_CLI}.jsonl`)), ROOT_CLI, 'a store under a folder named subagents is still a store');
	assert.equal(extractClaudeCodeSessionId(path.join('/h', '.copilot', 'session-state', ROOT_CLI, 'events.jsonl')), null);
	assert.equal(projectSessionUuid(path.join('/h', '.copilot', 'session-state', ROOT_CLI, 'events.jsonl')), ROOT_CLI);
	assert.equal(projectSessionUuid(path.join('/h', '.claude', 'projects', '-w', `${CHILD_A_CLI}.jsonl`)), CHILD_A_CLI);
});

test('loadClaudeCodeProjects: reads the app metadata folders read-only; parents found by the side sessions that name them', async () => {
	const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-projects-config-'));
	const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-projects-home-'));
	tmpDirs.push(configDir, claudeHome);
	const machine = path.join(configDir, 'claude-code-sessions', 'account-1', 'machine-1');
	fs.mkdirSync(machine, { recursive: true });
	const write = (id: string, body: Record<string, unknown>) => fs.writeFileSync(path.join(machine, `local_${id}.json`), JSON.stringify(body));
	write('root', meta('root', ROOT_CLI, { title: 'Coordinator', lastActivityAt: Date.parse('2026-12-01T00:00:00Z') }));
	write('a', meta('a', CHILD_A_CLI, { lastActivityAt: Date.parse('2026-12-02T00:00:00Z'), spawnedFrom: { sessionId: 'local_root' } }));
	write('b', meta('b', CHILD_B_CLI, { lastActivityAt: Date.parse('2026-12-03T00:00:00Z'), spawnedFrom: { sessionId: 'local_root' } }));
	write('lone', meta('lone', LONE_CLI));
	write('scheduled', meta('scheduled', ORPHAN_CLI, { scheduledTaskId: 'nightly' }));
	fs.writeFileSync(path.join(machine, 'local_broken.json'), '{"spawnedFrom": ');
	fs.writeFileSync(path.join(machine, 'scheduled-tasks.json'), '{"scheduledTasks": []}');
	const before = fs.readdirSync(machine).map(n => [n, fs.readFileSync(path.join(machine, n), 'utf8')]);

	const projects = await loadClaudeCodeProjects([configDir, path.join(configDir, 'missing')], claudeHome);
	assert.equal(projects.memberships.get(ROOT_CLI)?.role, 'coordinator');
	assert.equal(projects.memberships.get(CHILD_B_CLI)?.role, 'child');
	assert.equal(projects.memberships.size, 3, 'scheduled runs and lone sessions are not projects');
	assert.deepEqual(projects.records[0].children.map(c => c.sessionId), [CHILD_B_CLI, CHILD_A_CLI]);
	assert.deepEqual(fs.readdirSync(machine).map(n => [n, fs.readFileSync(path.join(machine, n), 'utf8')]), before, 'nothing written');

	// The Latest link only opens a transcript that exists and was not analysed.
	assert.equal((await resolveClaudeLatestChildFiles(projects, new Map())).size, 0, 'no transcript on disk');
	const transcript = projects.childFiles.get(CHILD_B_CLI)!;
	fs.mkdirSync(path.dirname(transcript), { recursive: true });
	fs.writeFileSync(transcript, '');
	assert.equal((await resolveClaudeLatestChildFiles(projects, new Map())).get(CHILD_B_CLI), transcript);
	assert.equal((await resolveClaudeLatestChildFiles(projects, new Map([[CHILD_B_CLI, { file: 'x', sessionData: {} as never }]]))).size, 0, 'analysed children link through sessionsById');

	assert.equal((await loadClaudeCodeProjects([path.join(configDir, 'missing')])).memberships.size, 0, 'no app: no projects');

	// Cached access reads once per TTL.
	let calls = 0;
	const access = new ClaudeCodeProjectsAccess(() => { calls++; return [configDir]; }, 60_000, claudeHome);
	await access.get(1_000);
	await access.get(30_000);
	assert.equal(calls, 1);
	assert.equal((await access.get(70_000)).memberships.size, 3);
	assert.equal(calls, 2);
});

test('loadClaudeCodeProjects: the newest config location wins over a legacy copy of the same session', async () => {
	const current = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-projects-current-'));
	const legacy = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-projects-legacy-'));
	tmpDirs.push(current, legacy);
	const write = (configDir: string, dirName: string, id: string, body: Record<string, unknown>) => {
		const machine = path.join(configDir, dirName, 'account-1', 'machine-1');
		fs.mkdirSync(machine, { recursive: true });
		fs.writeFileSync(path.join(machine, `local_${id}.json`), JSON.stringify(body));
	};
	write(current, 'claude-code-sessions', 'root', meta('root', ROOT_CLI, { title: 'Current title' }));
	write(current, 'claude-code-sessions', 'a', meta('a', CHILD_A_CLI, { title: 'Current child', spawnedFrom: { sessionId: 'local_root' } }));
	write(legacy, 'local-agent-mode-sessions', 'root', meta('root', ROOT_CLI, { title: 'Stale title' }));
	write(legacy, 'local-agent-mode-sessions', 'a', meta('a', CHILD_A_CLI, { title: 'Stale child', spawnedFrom: { sessionId: 'local_root' } }));
	const projects = await loadClaudeCodeProjects([current, legacy], '/h/.claude');
	assert.equal(projects.records[0].name, 'Current title');
	assert.equal(projects.records[0].children[0].title, 'Current child');
});

test('loadClaudeCodeProjects: transcript paths follow CLAUDE_CONFIG_DIR unless a home is passed', async () => {
	const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-projects-env-'));
	tmpDirs.push(configDir);
	const machine = path.join(configDir, 'claude-code-sessions', 'account-1', 'machine-1');
	fs.mkdirSync(machine, { recursive: true });
	fs.writeFileSync(path.join(machine, 'local_root.json'), JSON.stringify(meta('root', ROOT_CLI)));
	fs.writeFileSync(path.join(machine, 'local_a.json'), JSON.stringify(meta('a', CHILD_A_CLI, { spawnedFrom: { sessionId: 'local_root' } })));
	const relocated = path.join(configDir, 'claude-home');
	const saved = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = relocated;
	try {
		const projects = await loadClaudeCodeProjects([configDir]);
		assert.equal(projects.childFiles.get(CHILD_A_CLI), claudeCodeTranscriptPath('/work/demo', CHILD_A_CLI, relocated));
		assert.equal(projects.childFiles.get(ROOT_CLI), claudeCodeTranscriptPath('/work/demo', ROOT_CLI, relocated), 'the coordinator\'s transcript too, for the parent link');
		assert.equal((await loadClaudeCodeProjects([configDir], '/explicit')).childFiles.get(CHILD_A_CLI), claudeCodeTranscriptPath('/work/demo', CHILD_A_CLI, '/explicit'));
	} finally {
		if (saved === undefined) { delete process.env.CLAUDE_CONFIG_DIR; } else { process.env.CLAUDE_CONFIG_DIR = saved; }
	}
});
