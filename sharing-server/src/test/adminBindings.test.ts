/**
 * Admin login bindings (trust on first use, keyed by the immutable numeric GitHub user ID).
 *
 * ADMIN_GITHUB_LOGINS lists admins by login, but a GitHub login can be renamed or deleted
 * and then registered by someone else. The server therefore binds each listed login to the
 * GitHub ID that first signs in with it, and afterwards grants admin only when the login is
 * listed AND the ID matches the binding. Covered here:
 *  - first sign-in binds; the same ID again stays admin
 *  - a different ID presenting a bound login (any case) is refused and audited
 *  - removing a login revokes and unbinds; re-adding re-binds on the next sign-in
 *  - a renamed admin loses the role until the new login is listed; the binding then moves
 *  - emptying or unsetting the whole configuration revokes what it granted, and only that
 *  - upgrading an older database: the configuration decides, and an empty one keeps no admin
 *  - ADMIN_GITHUB_IDS pins admins by ID without a binding
 *  - upgrade migration binds existing admins instead of demoting or re-opening them
 *  - /admin shows the bindings; a non-admin still cannot reach it
 *
 * Uses a real node:sqlite database in a temp directory and calls `upsertUser` directly
 * (what the OAuth callback and bearer auth call with GitHub's verified /user response).
 * No live GitHub, no network, no production data.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../app.js';
import {
	ADMIN_ENV_ACTOR, closeDb, getAdminBindings, getDb, getRecentAuditLog, getUserByGithubId,
	syncAdminLogins, upsertUser,
} from '../db.js';
import { COOKIE_NAME, encodeSession, makeClaims } from '../session.js';

const app = createApp();
let dataDir: string;
const ENV_KEYS = ['LOCAL_DATA_DIR', 'ADMIN_GITHUB_LOGINS', 'ADMIN_GITHUB_IDS', 'ALLOWED_GITHUB_ORG', 'GITHUB_ORG_CHECK_TOKEN'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

// Never let a test reach the network.
const realFetch = globalThis.fetch;

before(() => {
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-admin-bindings-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.GITHUB_ORG_CHECK_TOKEN;
	globalThis.fetch = (async (input: unknown) => { throw new Error(`Unexpected network request: ${String(input)}`); }) as typeof fetch;
});

after(() => {
	globalThis.fetch = realFetch;
	for (const k of ENV_KEYS) {
		if (originalEnv[k] === undefined) delete process.env[k];
		else process.env[k] = originalEnv[k];
	}
	closeDb();
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function reset(): void {
	const db = getDb();
	db.exec('DELETE FROM users; DELETE FROM admin_bindings; DELETE FROM audit_log;');
	delete process.env.ADMIN_GITHUB_LOGINS;
	delete process.env.ADMIN_GITHUB_IDS;
}

function isAdmin(githubId: number): boolean {
	return getUserByGithubId(githubId)?.is_admin === 1;
}

function bindingFor(login: string): number | undefined {
	return getAdminBindings().find(b => b.login === login)?.github_id;
}

function audit(action: string): Array<Record<string, unknown>> {
	return getRecentAuditLog(200).reverse()
		.filter(r => r.action === action)
		.map(r => { assert.equal(r.actor, ADMIN_ENV_ACTOR); return JSON.parse(r.detail_json ?? 'null') as Record<string, unknown>; });
}

function captureWarnings<T>(fn: () => T): { result: T; warnings: string[] } {
	const warnings: string[] = [];
	const realWarn = console.warn;
	console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
	try {
		return { result: fn(), warnings };
	} finally {
		console.warn = realWarn;
	}
}

describe('admin login bindings (trust on first use)', () => {
	beforeEach(reset);

	test('first sign-in binds the login to the GitHub ID; the same ID stays admin', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'Bind-Alice';
		const alice = upsertUser(970001, 'bind-alice', null, null);
		assert.equal(alice.is_admin, 1);
		assert.equal(bindingFor('bind-alice'), 970001);
		assert.deepEqual(audit('admin-binding.bind'), [{ login: 'bind-alice', github_id: 970001, source: 'first-sign-in' }]);

		upsertUser(970001, 'Bind-Alice', null, null);
		upsertUser(970001, 'bind-alice', null, null);
		assert.equal(isAdmin(970001), true);
		assert.equal(audit('admin-binding.bind').length, 1, 'binds only once');
		assert.equal(audit('admin-role.binding-mismatch').length, 0);
	});

	test('a different GitHub ID presenting a bound login is refused admin, audited and warned', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		upsertUser(970001, 'bind-alice', null, null);

		for (const presented of ['bind-alice', 'BIND-ALICE', 'Bind-Alice']) {
			// The original account renamed away; someone else registered the login.
			const { result: squatter, warnings } = captureWarnings(() => upsertUser(970099, presented, null, null));
			assert.equal(squatter.is_admin, 0, `${presented} must not be admin`);
			assert.ok(warnings.some(w => w.includes('SECURITY') && w.includes('970001') && w.includes('970099')));
			getDb().prepare('DELETE FROM users WHERE github_id = 970099').run();
		}
		const mismatches = audit('admin-role.binding-mismatch');
		assert.deepEqual(mismatches.map(m => m.presented_github_id), [970099, 970099, 970099]);
		assert.deepEqual(mismatches[1], { login: 'BIND-ALICE', bound_github_id: 970001, presented_github_id: 970099 });
		for (const row of getRecentAuditLog(200)) {
			assert.ok(!/token|secret/i.test(row.detail_json ?? ''), 'audit detail carries no tokens');
		}
		assert.equal(bindingFor('bind-alice'), 970001, 'binding unchanged by the mismatch');

		// The startup sync keeps the squatter out too.
		upsertUser(970099, 'bind-alice', null, null);
		getDb().prepare('UPDATE users SET is_admin = 1 WHERE github_id = 970099').run();
		syncAdminLogins();
		assert.equal(isAdmin(970099), false);
	});

	test('removing a login revokes admin and unbinds; re-adding re-binds on the next sign-in', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice,bind-bob';
		upsertUser(970001, 'bind-alice', null, null);
		upsertUser(970002, 'bind-bob', null, null);
		assert.equal(isAdmin(970002), true);

		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		syncAdminLogins();
		assert.equal(isAdmin(970002), false);
		assert.equal(bindingFor('bind-bob'), undefined);
		assert.deepEqual(audit('admin-binding.remove'), [{ login: 'bind-bob', github_id: 970002 }]);
		assert.deepEqual(audit('admin-role.revoke'), [{ login: 'bind-bob' }]);
		assert.equal(isAdmin(970001), true, 'still-listed admin keeps the role');

		// Re-added: not granted at startup (the login is re-claimed by signing in) ...
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice,bind-bob';
		syncAdminLogins();
		assert.equal(isAdmin(970002), false);
		// ... and whichever account signs in with it first binds it.
		upsertUser(970003, 'bind-bob', null, null);
		assert.equal(isAdmin(970003), true);
		assert.equal(bindingFor('bind-bob'), 970003);
	});

	test('a renamed admin loses the role until the new login is listed, then the binding moves', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		upsertUser(970001, 'bind-alice', null, null);

		// Alice renames on GitHub and signs in: her new login is not listed.
		upsertUser(970001, 'bind-alice-renamed', null, null);
		assert.equal(isAdmin(970001), false);
		assert.deepEqual(audit('admin-role.revoke'), [{ login: 'bind-alice-renamed' }]);
		assert.equal(bindingFor('bind-alice'), 970001, 'old binding still blocks a squatter on the old login');
		assert.equal(upsertUser(970099, 'bind-alice', null, null).is_admin, 0);

		// The operator lists the new login and restarts: the binding moves with the same ID.
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice-renamed';
		syncAdminLogins();
		assert.equal(bindingFor('bind-alice'), undefined);
		assert.equal(bindingFor('bind-alice-renamed'), 970001);
		assert.deepEqual(audit('admin-binding.move'), [{ from_login: 'bind-alice', to_login: 'bind-alice-renamed', github_id: 970001 }]);
		assert.equal(isAdmin(970001), true);
		assert.equal(isAdmin(970099), false);
	});

	test('ADMIN_GITHUB_IDS pins admins by numeric ID without a login binding', () => {
		process.env.ADMIN_GITHUB_IDS = ' 970010 , not-a-number, 970011';
		const { result: pinned } = captureWarnings(() => upsertUser(970010, 'bind-pinned', null, null));
		assert.equal(pinned.is_admin, 1);
		assert.equal(getAdminBindings().length, 0);
		assert.equal(captureWarnings(() => upsertUser(970012, 'bind-other', null, null)).result.is_admin, 0);

		// The pinned ID is admin whatever its login, and survives the startup sync.
		captureWarnings(() => upsertUser(970010, 'bind-pinned-renamed', null, null));
		captureWarnings(() => syncAdminLogins());
		assert.equal(isAdmin(970010), true);

		// Also holds alongside ADMIN_GITHUB_LOGINS, even when the login is bound to someone else.
		process.env.ADMIN_GITHUB_IDS = '970010';
		process.env.ADMIN_GITHUB_LOGINS = 'bind-shared';
		upsertUser(970020, 'bind-shared', null, null);
		captureWarnings(() => upsertUser(970010, 'bind-shared', null, null));
		assert.equal(isAdmin(970010), true);
		assert.equal(isAdmin(970020), true);
	});

	test('upgrade migration binds existing admins and does not demote them', () => {
		// Pre-upgrade state: admins granted by login, no bindings.
		upsertUser(970001, 'Bind-Alice', null, null);
		upsertUser(970002, 'bind-bob', null, null);
		upsertUser(970003, 'bind-carol', null, null);
		getDb().prepare('UPDATE users SET is_admin = 1 WHERE github_id IN (970001, 970002)').run();
		getDb().exec('DELETE FROM admin_bindings; DELETE FROM audit_log;');

		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice,bind-carol';
		syncAdminLogins();
		assert.equal(bindingFor('bind-alice'), 970001);
		assert.deepEqual(audit('admin-binding.bind'), [{ login: 'bind-alice', github_id: 970001, source: 'existing-admin' }]);
		assert.equal(isAdmin(970001), true, 'existing listed admin is not demoted');
		assert.equal(isAdmin(970002), false, 'unlisted admin is revoked as before');
		// A listed login whose user was not yet admin is claimed on sign-in, not at startup.
		assert.equal(bindingFor('bind-carol'), undefined);
		assert.equal(isAdmin(970003), false);
		assert.equal(upsertUser(970003, 'bind-carol', null, null).is_admin, 1);

		// After migration, a squatter on the migrated login is refused.
		captureWarnings(() => upsertUser(970099, 'BIND-ALICE', null, null));
		assert.equal(isAdmin(970099), false);
	});

	// Unset and empty must behave the same: Terraform omits the variable when it is empty, and
	// .env.example ships it empty. ' , ' and an ID typo leave nobody listed either.
	for (const [name, logins, ids] of [
		['unset', undefined, undefined], ['empty', '', ''], ['only separators', ' , ', ','], ['no valid ID', '', 'not-an-id'],
	] as const) {
		const clearConfig = () => {
			if (logins === undefined) delete process.env.ADMIN_GITHUB_LOGINS; else process.env.ADMIN_GITHUB_LOGINS = logins;
			if (ids === undefined) delete process.env.ADMIN_GITHUB_IDS; else process.env.ADMIN_GITHUB_IDS = ids;
		};

		test(`removing the last configured admin (${name}) revokes it at startup`, async () => {
			process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
			process.env.ADMIN_GITHUB_IDS = '970010';
			const alice = upsertUser(970001, 'bind-alice', null, null);
			upsertUser(970010, 'bind-pinned', null, null);
			syncAdminLogins();
			assert.equal(isAdmin(970001) && isAdmin(970010), true);
			const adminPage = () => app.request('/admin', { headers: { Cookie: `${COOKIE_NAME}=${encodeSession(makeClaims(alice.id))}` } });
			assert.equal((await adminPage()).status, 200);

			clearConfig();
			captureWarnings(() => syncAdminLogins());
			assert.equal(isAdmin(970001), false);
			assert.equal(isAdmin(970010), false);
			assert.equal((await adminPage()).status, 302, 'the open admin session loses /admin');
			assert.equal(getAdminBindings().length, 0);
			assert.deepEqual(audit('admin-role.revoke').map(r => r.login).sort(), ['bind-alice', 'bind-pinned']);

			// A role set by hand afterwards is the operator's own and stays.
			getDb().prepare('UPDATE users SET is_admin = 1 WHERE github_id = 970001').run();
			captureWarnings(() => { syncAdminLogins(); upsertUser(970001, 'bind-alice', null, null); });
			assert.equal(isAdmin(970001), true);
		});

		test(`removing the last configured admin (${name}) revokes it at sign-in`, () => {
			process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
			upsertUser(970001, 'bind-alice', null, null);
			clearConfig();
			assert.equal(captureWarnings(() => upsertUser(970001, 'bind-alice', null, null)).result.is_admin, 0);
			assert.deepEqual(audit('admin-role.revoke'), [{ login: 'bind-alice' }]);
		});
	}

	test('emptying the configuration keeps admins it did not grant', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		upsertUser(970001, 'bind-alice', null, null);
		upsertUser(970002, 'bind-bob', null, null);
		syncAdminLogins();
		// The operator hands over to manual management: grant Bob in SQLite, then drop the list.
		getDb().prepare('UPDATE users SET is_admin = 1 WHERE github_id = 970002').run();
		delete process.env.ADMIN_GITHUB_LOGINS;
		const { warnings } = captureWarnings(() => syncAdminLogins());
		assert.equal(isAdmin(970001), false);
		assert.equal(isAdmin(970002), true);
		assert.ok(warnings.some(w => w.includes('revoked 1') && w.includes('kept 1')));
	});

	test('no ADMIN_GITHUB_LOGINS / ADMIN_GITHUB_IDS: nothing is bound, granted or revoked', () => {
		upsertUser(970001, 'bind-alice', null, null);
		getDb().prepare('UPDATE users SET is_admin = 1 WHERE github_id = 970001').run();
		syncAdminLogins();
		upsertUser(970001, 'bind-alice', null, null);
		assert.equal(isAdmin(970001), true);
		assert.equal(getAdminBindings().length, 0);
		assert.equal(getRecentAuditLog(10).length, 0);
	});
});

describe('upgrading an older database', () => {
	const CORE_TABLE = 'ai_engineering_fluency_core_schema';
	const dbPath = () => join(dataDir, 'sharing.db');
	const isAdminNow = () => (getDb().prepare('SELECT github_login FROM users WHERE is_admin = 1 ORDER BY github_login').all() as unknown as { github_login: string }[])
		.map(u => u.github_login);
	const recordedVersion = () => (getDb().prepare(`SELECT version FROM ${CORE_TABLE}`).get() as unknown as { version: number } | undefined)?.version;
	const grantByHand = (id: number) => getDb().prepare('UPDATE users SET is_admin = 1 WHERE github_id = ?').run(id);

	/** Edits the closed database file, as something other than this version of the server. */
	function editFile(sql: string): void {
		closeDb();
		const db = new DatabaseSync(dbPath());
		try { db.exec(sql); } finally { db.close(); }
	}

	/** Alice (bound), Pinned (audited) and Bob (no trace) are admins, Carol is not. */
	function seedOldDatabase(alsoDrop: string): void {
		reset();
		for (const [id, login] of [[970001, 'up-alice'], [970010, 'up-pinned'], [970002, 'up-bob'], [970003, 'up-carol']] as const) {
			upsertUser(id, login, null, null);
		}
		editFile(`
			UPDATE users SET is_admin = 1 WHERE github_id <> 970003;
			INSERT INTO admin_bindings (login, github_id) VALUES ('up-alice', 970001);
			INSERT INTO audit_log (actor, action, detail_json) VALUES ('${ADMIN_ENV_ACTOR}', 'admin-role.grant', '{"login":"up-pinned"}');
			DROP TABLE IF EXISTS ${CORE_TABLE};
			${alsoDrop}
		`);
	}

	for (const [name, alsoDrop] of [
		['without admin_from_env', 'ALTER TABLE users DROP COLUMN admin_from_env;'],
		// What an earlier commit of this change left behind: the column, but no recorded version.
		['with admin_from_env but no version', 'UPDATE users SET admin_from_env = 1 WHERE github_id = 970001;'],
	] as const) {
		test(`${name}, nobody configured: opening it revokes every admin, once`, () => {
			seedOldDatabase(alsoDrop);
			// Only opened, never synced: an embedder may not call syncAdminLogins.
			const { warnings } = captureWarnings(() => getDb());
			assert.deepEqual(isAdminNow(), []);
			assert.equal(getAdminBindings().length, 0);
			assert.deepEqual(audit('admin-role.revoke').map(r => r.login).sort(), ['up-alice', 'up-bob', 'up-pinned']);
			assert.equal(warnings.length, 1);
			for (const text of ['up-alice', 'up-bob', 'up-pinned', 'ADMIN_GITHUB_LOGINS', 'ADMIN_GITHUB_IDS', 'restart']) {
				assert.ok(warnings[0].includes(text), `the warning names ${text}`);
			}
			assert.ok(!warnings[0].includes('up-carol'));
			assert.equal(recordedVersion(), 1);

			// A role set by hand from here on survives restarts and sign-ins, with nothing repeated.
			grantByHand(970002);
			closeDb();
			const again = captureWarnings(() => { getDb(); syncAdminLogins(); upsertUser(970002, 'up-bob', null, null); });
			assert.deepEqual(isAdminNow(), ['up-bob']);
			assert.equal(audit('admin-role.revoke').length, 3);
			assert.ok(!again.warnings.some(w => w.includes('upgraded')));
		});

		test(`${name}, admins configured: the configuration decides`, () => {
			seedOldDatabase(alsoDrop);
			process.env.ADMIN_GITHUB_LOGINS = 'up-alice';
			process.env.ADMIN_GITHUB_IDS = '970010';
			const { warnings } = captureWarnings(() => getDb());
			assert.deepEqual(isAdminNow(), ['up-alice', 'up-pinned']);
			assert.deepEqual(audit('admin-role.revoke'), [{ login: 'up-bob' }]);
			assert.equal(bindingFor('up-alice'), 970001);
			assert.equal(warnings.length, 0);

			// They now count as granted by the configuration, so emptying it revokes them.
			delete process.env.ADMIN_GITHUB_LOGINS;
			delete process.env.ADMIN_GITHUB_IDS;
			captureWarnings(() => syncAdminLogins());
			assert.deepEqual(isAdminNow(), []);
		});
	}

	test('a sign-in that opens the database cannot get in before the upgrade', () => {
		seedOldDatabase('ALTER TABLE users DROP COLUMN admin_from_env;');
		assert.equal(captureWarnings(() => upsertUser(970002, 'up-bob', null, null)).result.is_admin, 0);
	});

	for (const [name, trigger] of [
		['while revoking', "BEFORE UPDATE OF is_admin ON users WHEN NEW.github_login = 'up-bob'"],
		['after the last revoke', "AFTER INSERT ON audit_log WHEN NEW.detail_json = '{\"login\":\"up-pinned\"}'"],
	] as const) {
		test(`an upgrade interrupted ${name} changes nothing and is retried`, () => {
			seedOldDatabase('');
			editFile(`
				CREATE TRIGGER interrupt ${trigger} BEGIN SELECT RAISE(ABORT, 'interrupted'); END;
			`);
			const { warnings } = captureWarnings(() => assert.throws(() => getDb(), /interrupted/));
			assert.equal(warnings.length, 0, 'no claim that the admins were revoked');
			const db = new DatabaseSync(dbPath());
			const count = (sql: string) => (db.prepare(sql).get() as unknown as { n: number }).n;
			const left = {
				admins: count('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1'),
				revokes: count("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'admin-role.revoke'"),
				versions: count(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '${CORE_TABLE}'`),
			};
			db.exec('DROP TRIGGER interrupt');
			db.close();
			assert.deepEqual(left, { admins: 3, revokes: 0, versions: 0 });

			captureWarnings(() => getDb());
			assert.deepEqual(isAdminNow(), []);
			assert.equal(audit('admin-role.revoke').length, 3);
			assert.equal(recordedVersion(), 1);
		});
	}

	test('a new database starts at the current version without a warning', () => {
		closeDb();
		const freshDir = mkdtempSync(join(tmpdir(), 'sharing-admin-fresh-test-'));
		process.env.LOCAL_DATA_DIR = freshDir;
		try {
			delete process.env.ADMIN_GITHUB_LOGINS;
			delete process.env.ADMIN_GITHUB_IDS;
			const { warnings } = captureWarnings(() => { getDb(); syncAdminLogins(); });
			assert.deepEqual(warnings, []);
			assert.equal(recordedVersion(), 1);
			assert.equal(getRecentAuditLog(10).length, 0);
		} finally {
			closeDb();
			process.env.LOCAL_DATA_DIR = dataDir;
			rmSync(freshDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		}
	});

	test('a higher version is left alone', () => {
		reset();
		upsertUser(970002, 'up-bob', null, null);
		grantByHand(970002);
		editFile(`UPDATE ${CORE_TABLE} SET version = 7`);
		captureWarnings(() => syncAdminLogins());
		assert.equal(recordedVersion(), 7);
		assert.deepEqual(isAdminNow(), ['up-bob']);
		editFile(`UPDATE ${CORE_TABLE} SET version = 1`);
	});

	for (const [name, sql] of [
		['with a version', 'CREATE TABLE core_schema_version (id INTEGER PRIMARY KEY, version INTEGER NOT NULL); INSERT INTO core_schema_version VALUES (1, 9);'],
		['without a version column', 'CREATE TABLE core_schema_version (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO core_schema_version VALUES (1, \'mine\');'],
	] as const) {
		test(`an extension's own core_schema_version ${name} neither skips the upgrade nor is changed`, () => {
			seedOldDatabase(sql);
			const rows = () => getDb().prepare('SELECT * FROM core_schema_version').all().map(r => Object.values(r));
			captureWarnings(() => getDb());
			assert.deepEqual(isAdminNow(), []);
			assert.equal(recordedVersion(), 1);
			assert.deepEqual(rows(), [name === 'with a version' ? [1, 9] : [1, 'mine']]);

			// A second start does nothing.
			grantByHand(970002);
			closeDb();
			captureWarnings(() => syncAdminLogins());
			assert.deepEqual(isAdminNow(), ['up-bob']);
			assert.equal(audit('admin-role.revoke').length, 3);
			editFile('DROP TABLE core_schema_version');
		});
	}

	const COLUMNS = '(id INTEGER PRIMARY KEY, owner TEXT, version INTEGER)';
	for (const [name, sql] of [
		['other columns', `CREATE TABLE ${CORE_TABLE} (id INTEGER PRIMARY KEY, version INTEGER); INSERT INTO ${CORE_TABLE} VALUES (1, 9);`],
		['another owner', `CREATE TABLE ${CORE_TABLE} ${COLUMNS}; INSERT INTO ${CORE_TABLE} VALUES (1, 'someone-else', 9);`],
		['no row', `CREATE TABLE ${CORE_TABLE} ${COLUMNS};`],
		['another case of the name', `CREATE TABLE ${CORE_TABLE.toUpperCase()} (note TEXT);`],
	] as const) {
		test(`a foreign table under the reserved name (${name}) stops startup and changes no role`, () => {
			seedOldDatabase(sql);
			assert.throws(() => getDb(), /did not create.*No admin roles were changed.*Rename that table/);
			assert.throws(() => upsertUser(970002, 'up-bob', null, null), /did not create/, 'and keeps refusing');
			const db = new DatabaseSync(dbPath());
			const { n } = db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').get() as unknown as { n: number };
			db.exec(`DROP TABLE ${CORE_TABLE}`);
			db.close();
			assert.equal(n, 3);
			captureWarnings(() => getDb());
			assert.deepEqual(isAdminNow(), []);
		});
	}

	test('a user_version set by a schema extension neither skips the upgrade nor is changed by it', () => {
		seedOldDatabase('PRAGMA user_version = 9;');
		captureWarnings(() => getDb());
		assert.deepEqual(isAdminNow(), []);
		assert.equal((getDb().prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version, 9);
		getDb().exec('PRAGMA user_version = 0');
	});
});

describe('/admin shows the bindings', () => {
	before(reset);

	test('admins see login, bound ID and bound time; non-admins are redirected', async () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-page-admin';
		process.env.ADMIN_GITHUB_IDS = '970077';
		const admin = upsertUser(970050, 'bind-page-admin', null, null);
		const member = upsertUser(970051, 'bind-page-member', null, null);
		const bound = getAdminBindings()[0];

		const res = await app.request('/admin', { headers: { Cookie: `${COOKIE_NAME}=${encodeSession(makeClaims(admin.id))}` } });
		assert.equal(res.status, 200);
		const html = await res.text();
		const card = html.slice(html.indexOf('id="admin-bindings"'));
		assert.ok(html.includes('id="admin-bindings"'), 'bindings card rendered');
		assert.ok(card.includes('<td>bind-page-admin</td>'));
		assert.ok(card.includes('<td>970050</td>'));
		assert.ok(card.includes(bound.bound_at));
		assert.ok(card.includes('970077'), 'pinned IDs listed');

		const denied = await app.request('/admin', { headers: { Cookie: `${COOKIE_NAME}=${encodeSession(makeClaims(member.id))}` } });
		assert.equal(denied.status, 302);
		assert.ok(!(await denied.text()).includes('970050'));

		const team = await app.request('/team', { headers: { Cookie: `${COOKIE_NAME}=${encodeSession(makeClaims(member.id))}` } });
		const teamHtml = await team.text();
		assert.ok(!teamHtml.includes('admin-bindings') && !teamHtml.includes('970050'), 'bindings never reach member pages');
	});
});
