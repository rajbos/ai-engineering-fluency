import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CopilotAutomationRunsAccess } from '../copilotAutomationRuns';
import { UNTITLED_PROJECT_NAME } from '../copilotProjects';

const COORD = 'c0000000-0000-4000-8000-000000000001';
const COORD2 = 'c0000000-0000-4000-8000-000000000002';
const CHILD_OLD = 'a0000000-0000-4000-8000-000000000001';
const CHILD_NEW = 'a0000000-0000-4000-8000-000000000002';
const CHILD_WS = 'a0000000-0000-4000-8000-000000000003';
const LONE = 'b0000000-0000-4000-8000-000000000001';

/** A data.db-shaped fixture with the Copilot app's Project tables (the columns the queries read). */
function createProjectDbFixture(withProjects = true, mergeByCoordinator?: { [id: string]: number }) {
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-projects-db-'));
	const dbPath = path.join(tmpDir, 'data.db');
	const db = new DatabaseSync(dbPath);
	db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, session_type TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT,
			total_input_tokens INTEGER DEFAULT 0, total_output_tokens INTEGER DEFAULT 0, total_cached_tokens INTEGER DEFAULT 0,
			total_reasoning_tokens INTEGER DEFAULT 0, total_nano_aiu INTEGER DEFAULT 0, context_current_tokens INTEGER, context_input_token_limit INTEGER,
			is_running INTEGER DEFAULT 0);
		CREATE TABLE workspaces (id TEXT PRIMARY KEY, session_id TEXT, name TEXT, coordinating_creator_session_id TEXT);
		INSERT INTO sessions (id, title, session_type, created_at, updated_at, total_input_tokens, total_output_tokens, total_nano_aiu, context_current_tokens, context_input_token_limit)
			VALUES ('${COORD}', 'AI Fluency setup', 'agent', '2026-11-24T08:00:00Z', '2026-12-18T18:00:00Z', 33000000, 46000, 448959915250, 90000, 200000);
		INSERT INTO sessions (id, title, session_type, created_at, updated_at) VALUES ('${COORD2}', NULL, 'agent', '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z');
		INSERT INTO sessions (id, title, session_type, created_at, updated_at) VALUES ('${CHILD_OLD}', 'Old child', 'project', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z');
		INSERT INTO sessions (id, title, session_type, created_at, updated_at) VALUES ('${CHILD_NEW}', 'New child', 'general_chat', '2026-12-18T00:00:00Z', '2026-12-18T18:07:00Z');
		INSERT INTO sessions (id, title, session_type, created_at, updated_at) VALUES ('${CHILD_WS}', 'ws child title', 'project', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z');
		INSERT INTO sessions (id, title, session_type, created_at, updated_at) VALUES ('${LONE}', 'Standalone', 'workspace', '2026-12-18T00:00:00Z', '2026-12-18T01:00:00Z');
		INSERT INTO workspaces VALUES ('ws-child', '${CHILD_WS}', 'Workspace name', '${COORD}');`);
	if (withProjects) {
		db.exec(`CREATE TABLE persistent_projects (session_id TEXT PRIMARY KEY, onboarding_state TEXT);
			CREATE TABLE persistent_project_assignments (id TEXT PRIMARY KEY, coordinator_session_id TEXT NOT NULL, child_workspace_id TEXT, child_session_id TEXT);
			CREATE TABLE persistent_project_results (id TEXT PRIMARY KEY, coordinator_session_id TEXT NOT NULL);
			CREATE TABLE persistent_project_subscriptions (id TEXT PRIMARY KEY, owner_session_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1);
			INSERT INTO persistent_projects VALUES ('${COORD}', 'completed');
			INSERT INTO persistent_projects VALUES ('${COORD2}', NULL);
			INSERT INTO persistent_project_assignments VALUES ('as1', '${COORD}', NULL, '${CHILD_OLD}');
			INSERT INTO persistent_project_assignments VALUES ('as2', '${COORD}', NULL, '${CHILD_NEW}');
			INSERT INTO persistent_project_assignments VALUES ('as3', '${COORD}', NULL, '${CHILD_NEW}');
			INSERT INTO persistent_project_assignments VALUES ('as4', '${COORD}', 'ws-child', NULL);
			INSERT INTO persistent_project_results VALUES ('r1', '${COORD}');
			INSERT INTO persistent_project_results VALUES ('r2', '${COORD}');
			INSERT INTO persistent_project_subscriptions VALUES ('s1', '${COORD}', 1);
			INSERT INTO persistent_project_subscriptions VALUES ('s2', '${COORD}', 0);`);
	}
	if (mergeByCoordinator) {
		db.exec('ALTER TABLE sessions ADD COLUMN total_agent_merge_nano_aiu INTEGER DEFAULT 0');
		for (const [id, nano] of Object.entries(mergeByCoordinator)) {
			db.prepare('UPDATE sessions SET total_agent_merge_nano_aiu = ? WHERE id = ?').run(nano, id);
		}
	}
	db.close();
	return { dbPath, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

test('getProjectMemberships: tags coordinators and their de-duplicated children, nothing else', async (t) => {
	const fixture = createProjectDbFixture();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const memberships = await access.getProjectMemberships();
	assert.deepEqual(memberships.get(COORD), { role: 'coordinator', projectSessionId: COORD, projectName: 'AI Fluency setup' });
	assert.deepEqual(memberships.get(COORD2), { role: 'coordinator', projectSessionId: COORD2, projectName: UNTITLED_PROJECT_NAME });
	for (const child of [CHILD_OLD, CHILD_NEW, CHILD_WS]) {
		assert.deepEqual(memberships.get(child), { role: 'child', projectSessionId: COORD, projectName: 'AI Fluency setup' });
	}
	assert.equal(memberships.has(LONE), false, 'a session outside every project is not tagged');
	assert.equal(memberships.size, 5);
});

test('getProjects: data.db totals, exact cost from nano-AIU, children newest first and counted once', async (t) => {
	const fixture = createProjectDbFixture();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const projects = await access.getProjects();
	assert.equal(projects.length, 2);
	const [main] = projects;
	assert.equal(main.sessionId, COORD, 'most recently active project first');
	assert.equal(main.inputTokens, 33000000);
	assert.ok(Math.abs((main.exactCostUsd ?? 0) - 4.4896) < 0.001);
	assert.equal(main.contextCurrentTokens, 90000);
	assert.equal(main.contextWindowLimit, 200000);
	assert.equal(main.handoffs, 2);
	assert.equal(main.activeSubscriptions, 1, 'disabled subscriptions are not counted');
	assert.deepEqual(main.children.map(c => c.sessionId), [CHILD_NEW, CHILD_WS, CHILD_OLD]);
	assert.equal(main.children[1].title, 'Workspace name', 'a child workspace name wins over its session title');
	assert.equal(projects[1].exactCostUsd, undefined);
	assert.deepEqual(projects[1].children, []);
});

test('getProjects: Agent Merge cost is a breakdown inside the total, never added on top', async (t) => {
	// COORD total is 448959915250 nano-AIU; COORD2 has merge but no total (inconsistent row).
	const fixture = createProjectDbFixture(true, { [COORD]: 100000000000, [COORD2]: 5000000000 });
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const [main, other] = await access.getProjects();
	assert.ok(Math.abs((main.agentMergeCostUsd ?? 0) - 1) < 0.001);
	assert.ok(Math.abs((main.exactCostUsd ?? 0) - 4.4896) < 0.001, 'total unchanged by the merge column');
	assert.equal(other.agentMergeCostUsd, undefined, 'merge without a total is dropped, not trusted');
});

test('getProjects: Agent Merge larger than the session total is ignored', async (t) => {
	const fixture = createProjectDbFixture(true, { [COORD]: 900000000000 });
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const [main] = await access.getProjects();
	assert.equal(main.agentMergeCostUsd, undefined);
	assert.ok(Math.abs((main.exactCostUsd ?? 0) - 4.4896) < 0.001);
});

test('getProjects: a data.db without the Agent Merge column still lists projects', async (t) => {
	const fixture = createProjectDbFixture();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const [main] = await access.getProjects();
	assert.equal(main.agentMergeCostUsd, undefined);
	assert.ok(main.exactCostUsd);
});

test('Project queries: an older data.db without Project tables yields nothing', async (t) => {
	const fixture = createProjectDbFixture(false);
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	const missing = new CopilotAutomationRunsAccess(path.join(path.dirname(fixture.dbPath), 'does-not-exist', 'data.db'));
	t.after(() => { access.dispose(); missing.dispose(); fixture.cleanup(); });
	assert.equal((await access.getProjectMemberships()).size, 0);
	assert.deepEqual(await access.getProjects(), []);
	assert.equal((await missing.getProjectMemberships()).size, 0);
	assert.deepEqual(await missing.getProjects(), []);
});

test('getProjectMemberships: the session a project\'s automation runs in is one of its children', async (t) => {
	const fixture = createProjectDbFixture();
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const db = new DatabaseSync(fixture.dbPath);
	db.exec(`CREATE TABLE session_automations (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, owner_session_id TEXT);
		INSERT INTO session_automations VALUES ('a1', '${LONE}', '${COORD}');`);
	db.close();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	assert.deepEqual((await access.getProjectMemberships()).get(LONE), { role: 'child', projectSessionId: COORD, projectName: 'AI Fluency setup' });
	const [main] = await access.getProjects();
	assert.ok(main.children.some(c => c.sessionId === LONE));
});

test('getProjectMemberships: assigned children survive a data.db without workspace back-links', async (t) => {
	const fixture = createProjectDbFixture();
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const db = new DatabaseSync(fixture.dbPath);
	db.exec('ALTER TABLE workspaces DROP COLUMN coordinating_creator_session_id;');
	db.close();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const memberships = await access.getProjectMemberships();
	assert.equal(memberships.get(CHILD_OLD)?.role, 'child', 'assignments are read on their own');
	assert.equal(memberships.get(CHILD_WS)?.role, 'child', 'the assignment through a child workspace still counts');
});

test('getProjectMemberships: children keep their membership when optional session metadata is missing', async (t) => {
	const fixture = createProjectDbFixture();
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const db = new DatabaseSync(fixture.dbPath);
	db.exec('ALTER TABLE sessions DROP COLUMN session_type;');
	db.close();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const memberships = await access.getProjectMemberships();
	for (const child of [CHILD_OLD, CHILD_NEW, CHILD_WS]) {
		assert.equal(memberships.get(child)?.role, 'child', `${child} keeps its project`);
	}
});

test('CopilotAutomationRunsAccess: concurrent first reads share one load, so neither query sees a closed database', async (t) => {
	const fixture = createProjectDbFixture();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const [memberships, projects] = await Promise.all([access.getProjectMemberships(), access.getProjects()]);
	assert.equal(memberships.size, 5);
	assert.equal(projects.length, 2);
});
