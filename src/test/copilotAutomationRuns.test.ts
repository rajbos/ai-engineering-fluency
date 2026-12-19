import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { automationRunName, CopilotAutomationRunsAccess } from '../copilotAutomationRuns';

const RUN_SESSION = '11111111-2222-3333-4444-555555555555';
const MANUAL_SESSION = '66666666-7777-8888-9999-000000000000';

/** A data.db-shaped fixture with the Copilot app's workflows/workflow_runs tables, written by node:sqlite. */
function createDataDbFixture(withTables = true) {
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-data-db-'));
	const dbPath = path.join(tmpDir, 'data.db');
	const db = new DatabaseSync(dbPath);
	if (withTables) {
		db.exec(`CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, interval TEXT NOT NULL);
			CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL, session_id TEXT);
			INSERT INTO workflows VALUES ('w1', 'Daily dependabot review', 'review the PRs', 'daily');
			INSERT INTO workflows VALUES ('w2', '   ', 'x', 'manual');
			INSERT INTO workflow_runs VALUES ('r1', 'w1', 'completed', 'schedule', '${RUN_SESSION}');
			INSERT INTO workflow_runs VALUES ('r2', 'w1', 'failed', 'schedule', NULL);
			INSERT INTO workflow_runs VALUES ('r3', 'w2', 'completed', 'manual', '${MANUAL_SESSION}');`);
	} else {
		db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY);');
	}
	db.close();
	return { dbPath, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

test('CopilotAutomationRunsAccess: maps each run session to its automation name, skipping runs without a session', async (t) => {
	const fixture = createDataDbFixture();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const runs = await access.getAutomationRuns();
	assert.deepEqual([...runs.entries()].sort(), [
		[RUN_SESSION, 'Daily dependabot review'],
		[MANUAL_SESSION, 'Copilot automation'], // blank name falls back to a generic label
	].sort());
});

test('CopilotAutomationRunsAccess: no data.db or no automation tables means no runs', async (t) => {
	const fixture = createDataDbFixture(false);
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	const missing = new CopilotAutomationRunsAccess(path.join(path.dirname(fixture.dbPath), 'does-not-exist', 'data.db'));
	t.after(() => { access.dispose(); missing.dispose(); fixture.cleanup(); });
	assert.equal((await access.getAutomationRuns()).size, 0);
	assert.equal((await missing.getAutomationRuns()).size, 0);
});

test('automationRunName: matches Copilot CLI session paths by UUID, nothing else', () => {
	const runs = new Map([[RUN_SESSION, 'Daily dependabot review']]);
	assert.equal(automationRunName(`/home/u/.copilot/session-store.db#${RUN_SESSION}`, runs), 'Daily dependabot review');
	assert.equal(automationRunName(path.join('/home/u/.copilot/session-state', RUN_SESSION, 'events.jsonl'), runs), 'Daily dependabot review');
	assert.equal(automationRunName(`/home/u/.copilot/session-store.db#${MANUAL_SESSION}`, runs), null);
	assert.equal(automationRunName(`/home/u/.claude/projects/p/${RUN_SESSION}.jsonl`, runs), null);
	assert.equal(automationRunName(`/home/u/.copilot/session-store.db#${RUN_SESSION}`, new Map()), null);
});

/** data.db fixture with the automation inventory columns the Copilot app writes. */
function createInventoryFixture() {
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-data-db-inv-'));
	const dbPath = path.join(tmpDir, 'data.db');
	const db = new DatabaseSync(dbPath);
	db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, main_repo_path TEXT, github_owner TEXT, github_repo TEXT);
		CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, project_id TEXT, interval TEXT NOT NULL,
			cron_expression TEXT, schedule_hour INTEGER, schedule_minute INTEGER, enabled INTEGER, created_at TEXT, last_run_at TEXT, next_run_at TEXT);
		CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL, session_id TEXT, started_at TEXT);
		INSERT INTO projects VALUES ('p1', 'C:/code/app', 'octo', 'app');
		INSERT INTO projects VALUES ('p2', 'C:/code/local-only', NULL, NULL);
		INSERT INTO workflows VALUES ('w1', 'Daily review', 'x', 'p1', 'daily', NULL, 9, 5, 1, '2026-09-01T00:00:00Z', '2026-11-23T09:05:00Z', '2026-11-24T09:05:00Z');
		INSERT INTO workflows VALUES ('w2', 'Cron job', 'x', 'p2', 'daily', '0 6 * * 1', 9, 0, 0, '2026-09-01T00:00:00Z', NULL, NULL);
		INSERT INTO workflows VALUES ('w3', 'By hand', 'x', NULL, 'manual', NULL, 9, 0, 1, '2026-09-01T00:00:00Z', NULL, NULL);
		INSERT INTO workflow_runs VALUES ('r1', 'w1', 'completed', 'schedule', 's1', '2026-11-23T09:05:00Z');
		INSERT INTO workflow_runs VALUES ('r2', 'w1', 'failed', 'schedule', 's2', '2026-11-22T09:05:00Z');
		INSERT INTO workflow_runs VALUES ('r3', 'w1', 'running', 'schedule', 's3', '2026-11-24T09:05:00Z');
		INSERT INTO workflow_runs VALUES ('r4', 'w2', 'failed', 'manual', 's4', '2026-11-01T06:00:00Z');`);
	db.close();
	return { dbPath, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

test('CopilotAutomationRunsAccess.getAutomations: schedule, enabled, repository and finished runs per automation', async (t) => {
	const fixture = createInventoryFixture();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const automations = await access.getAutomations();
	const byName = new Map(automations.map(a => [a.name, a]));

	const daily = byName.get('Daily review')!;
	assert.equal(daily.platform, 'copilot');
	assert.equal(daily.schedule, 'daily at 09:05');
	assert.equal(daily.enabled, true);
	assert.equal(daily.manual, false);
	assert.equal(daily.folder, 'C:/code/app');
	assert.equal(daily.repository, 'octo/app');
	assert.equal(daily.lastRunAt, '2026-11-23T09:05:00Z');
	assert.equal(daily.nextRunAt, '2026-11-24T09:05:00Z');
	assert.equal(daily.totalRuns, 2, 'a running run has no outcome yet');
	assert.equal(daily.failedRuns, 1);
	assert.deepEqual(daily.recentRuns.map(r => r.ok), [true, false]);
	assert.deepEqual(daily.recentRuns.map(r => r.sessionId), ['s1', 's2']);

	const cron = byName.get('Cron job')!;
	assert.equal(cron.schedule, '0 6 * * 1', 'a cron expression wins over the interval');
	assert.equal(cron.enabled, false);
	assert.equal(cron.repository, null, 'no GitHub metadata and no git remote in the folder');
	assert.equal(cron.lastRunAt, '2026-11-01T06:00:00Z', 'falls back to the newest run');

	const manual = byName.get('By hand')!;
	assert.equal(manual.manual, true);
	assert.equal(manual.schedule, 'manual');
	assert.equal(manual.folder, null);
});

test('CopilotAutomationRunsAccess.getAutomations: an older schema without the inventory columns yields nothing', async (t) => {
	const fixture = createDataDbFixture();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	assert.deepEqual(await access.getAutomations(), []);
});

// ── Session automations (the Copilot app's current automations) ───────────

const OWNER = 'c0ffee00-0000-4000-8000-000000000001';
const AUTO_SESSION = 'c0ffee00-0000-4000-8000-000000000021';
const LONE_AUTO_SESSION = 'c0ffee00-0000-4000-8000-000000000022';

/** A data.db fixture with two session automations: one owned by a project coordinator, one paused and unowned. */
function createSessionAutomationFixture() {
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-session-automations-'));
	const dbPath = path.join(tmpDir, 'data.db');
	const db = new DatabaseSync(dbPath);
	db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT);
		CREATE TABLE persistent_projects (session_id TEXT PRIMARY KEY);
		CREATE TABLE session_automations (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL, interval TEXT NOT NULL,
			every_minutes INTEGER, schedule_hour INTEGER NOT NULL DEFAULT 9, schedule_minute INTEGER NOT NULL DEFAULT 0, cron_expression TEXT,
			last_run_at TEXT, next_run_at TEXT, updated_at TEXT, name TEXT, owner_session_id TEXT, paused_at TEXT);
		CREATE TABLE session_automation_runs (automation_id TEXT PRIMARY KEY, automation_json TEXT NOT NULL, run_json TEXT NOT NULL);
		INSERT INTO sessions VALUES ('${OWNER}', 'Checkout platform roadmap');
		INSERT INTO persistent_projects VALUES ('${OWNER}');
		INSERT INTO session_automations (id, session_id, prompt, interval, schedule_hour, schedule_minute, last_run_at, next_run_at, name, owner_session_id)
			VALUES ('a1', '${AUTO_SESSION}', 'Each run, sweep the open dependency PRs', 'daily', 8, 0, '2026-03-14T07:00:00Z', '2026-03-15T07:00:00Z', 'Nightly dependency PR sweep', '${OWNER}');
		INSERT INTO session_automations (id, session_id, prompt, interval, every_minutes, name, paused_at)
			VALUES ('a2', '${LONE_AUTO_SESSION}', '${'Poll the release queue and report anything stuck for longer than an hour, every time'}', 'minutes', 30, NULL, '2026-03-10T00:00:00Z');
		INSERT INTO session_automation_runs VALUES ('a1', '{}', '{"status":"succeeded","startedAt":"2026-03-14T07:00:00Z","result":"Nothing new."}');
		INSERT INTO session_automation_runs VALUES ('a2', '{}', '{"status":"failed","startedAt":"2026-03-09T23:30:00Z","result":null}');`);
	db.close();
	return { dbPath, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

test('CopilotAutomationRunsAccess: session automations become scheduled tasks with their session, project and latest run', async (t) => {
	const fixture = createSessionAutomationFixture();
	const access = new CopilotAutomationRunsAccess(fixture.dbPath);
	t.after(() => { access.dispose(); fixture.cleanup(); });
	const automations = await access.getAutomations();
	const sweep = automations.find(a => a.sessionId === AUTO_SESSION)!;
	assert.equal(sweep.name, 'Nightly dependency PR sweep');
	assert.equal(sweep.schedule, 'daily at 08:00');
	assert.equal(sweep.enabled, true);
	assert.equal(sweep.project, 'Checkout platform roadmap');
	assert.equal(sweep.lastResult, 'Nothing new.');
	assert.equal(sweep.id, 'a1', 'the automation id is kept, so equally named automations are not merged');
	assert.deepEqual(sweep.recentRuns, [{ at: '2026-03-14T07:00:00Z', ok: true, sessionId: AUTO_SESSION, sharedSession: true }]);
	const poll = automations.find(a => a.sessionId === LONE_AUTO_SESSION)!;
	assert.equal(poll.schedule, 'every 30 minutes');
	assert.equal(poll.enabled, false, 'a paused automation is disabled');
	assert.equal(poll.project, null, 'no owning project');
	assert.equal(poll.failedRuns, 1);
	assert.ok(poll.name.endsWith('…') && poll.name.length <= 60, 'an unnamed automation is named after its prompt');
	const runs = await access.getAutomationRuns();
	assert.equal(runs.has(AUTO_SESSION), false, 'the shared session is not a run: typing into it later must not count as one');
});

test('CopilotAutomationRunsAccess: session automations are listed without the optional run and project tables', async (t) => {
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-session-automations-min-'));
	const dbPath = path.join(tmpDir, 'data.db');
	const db = new DatabaseSync(dbPath);
	db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT);
		CREATE TABLE session_automations (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL, interval TEXT NOT NULL,
			every_minutes INTEGER, schedule_hour INTEGER NOT NULL DEFAULT 9, schedule_minute INTEGER NOT NULL DEFAULT 0, cron_expression TEXT,
			last_run_at TEXT, next_run_at TEXT, updated_at TEXT, name TEXT, owner_session_id TEXT, paused_at TEXT);
		INSERT INTO session_automations (id, session_id, prompt, interval, name, owner_session_id) VALUES ('a1', '${AUTO_SESSION}', 'p', 'daily', 'Sweep', '${OWNER}');`);
	db.close();
	const access = new CopilotAutomationRunsAccess(dbPath);
	t.after(() => { access.dispose(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
	const [only] = (await access.getAutomations()).filter(a => a.sessionId === AUTO_SESSION);
	assert.equal(only.name, 'Sweep');
	assert.equal(only.project, null, 'no project table: no project, but the automation is still listed');
	assert.deepEqual(only.recentRuns, []);
});

test('CopilotAutomationRunsAccess: rows committed to the WAL are visible while the app holds data.db open', async (t) => {
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-projects-wal-'));
	const dbPath = path.join(tmpDir, 'data.db');
	const writer = new DatabaseSync(dbPath);
	writer.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
		CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT);
		CREATE TABLE persistent_projects (session_id TEXT PRIMARY KEY);`);
	writer.exec(`INSERT INTO sessions VALUES ('${OWNER}', 'WAL project'); INSERT INTO persistent_projects VALUES ('${OWNER}');`);
	const access = new CopilotAutomationRunsAccess(dbPath);
	t.after(() => { access.dispose(); writer.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
	assert.ok(fs.existsSync(`${dbPath}-wal`) && fs.statSync(`${dbPath}-wal`).size > 0, 'the rows are still only in the WAL');
	assert.equal((await access.getProjectMemberships()).get(OWNER)?.projectName, 'WAL project');
});
