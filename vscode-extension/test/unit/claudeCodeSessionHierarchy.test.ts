import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildClaudeCodeProjects, type ClaudeDesktopSessionRecord } from '../../../src/claudeCodeProjects';
import type { SessionFileDetails } from '../../../src/types';
import { enrichClaudeCodeSessionHierarchy } from '../../../vscode-extension/src/analysis/sessionHierarchy';

const ROOT = 'c3000000-0000-4000-8000-000000000001';
const OLD_CHILD = 'a3000000-0000-4000-8000-000000000001';
const NEW_CHILD = 'a3000000-0000-4000-8000-000000000002';
const LONE = 'b3000000-0000-4000-8000-000000000001';

const transcript = (id: string) => path.join('/h', '.claude', 'projects', '-work-demo', `${id}.jsonl`);

function details(id: string, title: string): SessionFileDetails {
	return {
		file: transcript(id), title, size: 1, modified: '2026-12-18T09:00:00.000Z', interactions: 1,
		contextReferences: {
			file: 0, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0, workspace: 0,
			terminal: 0, vscode: 0, terminalLastCommand: 0, terminalSelection: 0, clipboard: 0,
			changes: 0, outputPanel: 0, problemsPanel: 0, pullRequest: 0,
			byKind: {}, copilotInstructions: 0, agentsMd: 0, byPath: {},
		},
		firstInteraction: null, lastInteraction: null, editorSource: 'Claude Code',
	};
}

function rec(id: string, cli: string, parent: string | null, at: string, title: string): ClaudeDesktopSessionRecord {
	return { sessionId: id, cliSessionIds: [cli], title, createdAt: at, lastActivity: at, archived: false, cwd: '/work/demo', parentSessionId: parent };
}

test('enrichClaudeCodeSessionHierarchy: project membership, parent link and children newest first', async () => {
	const projects = buildClaudeCodeProjects([
		rec('local_root', ROOT, null, '2026-12-01T00:00:00Z', 'Coordinator'),
		rec('local_old', OLD_CHILD, 'local_root', '2026-12-02T00:00:00Z', 'Old side session'),
		rec('local_new', NEW_CHILD, 'local_root', '2026-12-05T00:00:00Z', 'New side session'),
	], '/h/.claude');
	const files = [details(ROOT, 'Coordinator'), details(OLD_CHILD, 'Old side session'), details(LONE, 'Lone')];
	await enrichClaudeCodeSessionHierarchy({ get: async () => projects }, files);
	const [root, child, lone] = files;
	assert.equal(root.project?.role, 'coordinator');
	assert.equal(root.project?.source, 'claude-code');
	assert.deepEqual(root.childInfo?.map(c => c.uuid), [NEW_CHILD, OLD_CHILD], 'newest first');
	assert.equal(root.childInfo?.[0].lastActivity, '2026-12-05T00:00:00Z');
	assert.equal(root.childInfo?.[1].sessionFile, child.file, 'a loaded child links to its loaded file');
	assert.equal(root.totalChildCount, 2);
	assert.deepEqual(child.parentInfo, { uuid: ROOT, name: 'Coordinator', sessionFile: root.file });
	assert.equal(lone.project, undefined);
	assert.equal(lone.parentInfo, undefined);

	// A side session opened on its own (the viewer) links to the coordinator's transcript, only when it exists.
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hierarchy-'));
	try {
		const onDisk = buildClaudeCodeProjects([
			rec('local_root', ROOT, null, '2026-12-01T00:00:00Z', 'Coordinator'),
			rec('local_new', NEW_CHILD, 'local_root', '2026-12-05T00:00:00Z', 'New side session'),
		], home);
		const missing = [details(NEW_CHILD, 'New side session')];
		await enrichClaudeCodeSessionHierarchy({ get: async () => onDisk }, missing);
		assert.deepEqual(missing[0].parentInfo, { uuid: ROOT, name: 'Coordinator' }, 'a removed transcript is not linked');
		const rootFile = onDisk.childFiles.get(ROOT)!;
		fs.mkdirSync(path.dirname(rootFile), { recursive: true });
		fs.writeFileSync(rootFile, '');
		const alone = [details(NEW_CHILD, 'New side session')];
		await enrichClaudeCodeSessionHierarchy({ get: async () => onDisk }, alone);
		assert.deepEqual(alone[0].parentInfo, { uuid: ROOT, name: 'Coordinator', sessionFile: rootFile });
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}

	const untouched = [details(ROOT, 'Coordinator')];
	await enrichClaudeCodeSessionHierarchy(undefined, untouched);
	await enrichClaudeCodeSessionHierarchy({ get: async () => { throw new Error('unreadable'); } }, untouched);
	assert.equal(untouched[0].project, undefined, 'no access or a failing read leaves sessions as they were');
});
