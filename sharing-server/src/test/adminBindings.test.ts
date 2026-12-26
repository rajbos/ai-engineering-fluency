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
 *  - upgrading a database without `admin_from_env` tells configured admins from manual ones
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

	test('upgrade: an admin left behind by an already emptied configuration is revoked, a manual one kept', () => {
		upsertUser(970001, 'bind-alice', null, null);
		upsertUser(970010, 'bind-pinned', null, null);
		upsertUser(970011, 'bind-regranted', null, null);
		upsertUser(970002, 'bind-bob', null, null);
		closeDb();

		// Rewind the file to the schema before `admin_from_env`, as the previous version left it.
		const old = new DatabaseSync(join(dataDir, 'sharing.db'));
		old.exec(`
			ALTER TABLE users DROP COLUMN admin_from_env;
			UPDATE users SET is_admin = 1;
			INSERT INTO admin_bindings (login, github_id) VALUES ('bind-alice', 970001);
		`);
		const log = old.prepare('INSERT INTO audit_log (actor, action, detail_json) VALUES (?, ?, ?)');
		log.run(ADMIN_ENV_ACTOR, 'admin-role.grant', JSON.stringify({ login: 'bind-pinned' }));
		// Revoked by the configuration, then granted by hand: the last audited change is a revoke.
		log.run(ADMIN_ENV_ACTOR, 'admin-role.grant', JSON.stringify({ login: 'bind-regranted' }));
		log.run(ADMIN_ENV_ACTOR, 'admin-role.revoke', JSON.stringify({ login: 'bind-regranted' }));
		old.close();

		captureWarnings(() => syncAdminLogins());
		assert.equal(isAdmin(970001), false, 'granted through a login binding');
		assert.equal(isAdmin(970010), false, 'granted through a pinned ID');
		assert.equal(isAdmin(970011), true, 'granted by hand after a revoke');
		assert.equal(isAdmin(970002), true, 'granted by hand');
	});

	/**
	 * Rewinds the open database to the schema before `admin_from_env`, lets `edit` change it the
	 * way an operator would while nobody is configured, then upgrades it with an empty config.
	 * The audit rows and bindings come from the real functions, which write what 0.5.1 wrote.
	 */
	function upgradeAfter(edit: (old: DatabaseSync) => void): void {
		delete process.env.ADMIN_GITHUB_LOGINS;
		delete process.env.ADMIN_GITHUB_IDS;
		closeDb();
		const old = new DatabaseSync(join(dataDir, 'sharing.db'));
		old.exec('ALTER TABLE users DROP COLUMN admin_from_env');
		edit(old);
		old.close();
		captureWarnings(() => syncAdminLogins());
	}
	const grantByHand = (old: DatabaseSync, id: number) => old.prepare('UPDATE users SET is_admin = 1 WHERE github_id = ?').run(id);
	const setLogin = (old: DatabaseSync, id: number, login: string) => old.prepare('UPDATE users SET github_login = ? WHERE github_id = ?').run(login, id);

	test('upgrade: a migration interrupted during the backfill is retried', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		upsertUser(970001, 'bind-alice', null, null);
		assert.throws(
			() => upgradeAfter(old => old.exec("CREATE TRIGGER interrupt BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT, 'interrupted'); END")),
			/interrupted/,
		);
		const db = new DatabaseSync(join(dataDir, 'sharing.db'));
		const columns = db.prepare('PRAGMA table_info(users)').all() as unknown as { name: string }[];
		db.exec('DROP TRIGGER interrupt');
		db.close();
		captureWarnings(() => syncAdminLogins());
		assert.equal(isAdmin(970001), false, 'the retry still recognises the configured admin');
		assert.ok(!columns.some(c => c.name === 'admin_from_env'), 'the column is not left behind without its backfill');
	});

	test('upgrade: a pinned admin whose login only changed case is revoked', () => {
		process.env.ADMIN_GITHUB_IDS = '970010';
		upsertUser(970010, 'bind-pinned', null, null);
		upsertUser(970010, 'Bind-Pinned', null, null);
		assert.deepEqual(audit('admin-role.grant'), [{ login: 'bind-pinned' }]);
		upgradeAfter(() => {});
		assert.equal(isAdmin(970010), false);
	});

	test('upgrade: a revoke under another case of the login still precedes a manual grant', () => {
		process.env.ADMIN_GITHUB_IDS = '970010,970011';
		upsertUser(970010, 'Bind-Pinned', null, null);
		upsertUser(970010, 'bind-pinned', null, null);
		process.env.ADMIN_GITHUB_IDS = '970011';
		syncAdminLogins();
		assert.deepEqual(audit('admin-role.revoke'), [{ login: 'bind-pinned' }]);
		upgradeAfter(old => { setLogin(old, 970010, 'Bind-Pinned'); grantByHand(old, 970010); });
		assert.equal(isAdmin(970010), true);
	});

	test('upgrade: a revoke after a rename outweighs the binding left on the old login', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		upsertUser(970001, 'bind-alice', null, null);
		upsertUser(970001, 'bind-alice-renamed', null, null);
		assert.equal(isAdmin(970001), false);
		assert.equal(bindingFor('bind-alice'), 970001);
		upgradeAfter(old => grantByHand(old, 970001));
		assert.equal(isAdmin(970001), true);
	});

	test('upgrade: a configured admin who renamed afterwards is still recognised', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		upsertUser(970001, 'bind-alice', null, null);
		upgradeAfter(old => setLogin(old, 970001, 'bind-alice-renamed'));
		assert.equal(isAdmin(970001), false);
	});

	test('upgrade: a revoke under the old login holds after a later rename', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice,bind-bob';
		upsertUser(970001, 'bind-alice', null, null);
		process.env.ADMIN_GITHUB_LOGINS = 'bind-bob';
		syncAdminLogins();
		assert.deepEqual(audit('admin-role.revoke'), [{ login: 'bind-alice' }]);
		upgradeAfter(old => { setLogin(old, 970001, 'bind-alice-renamed'); grantByHand(old, 970001); });
		assert.equal(isAdmin(970001), true);
	});

	test('upgrade: an account that took over a login does not inherit its audited grant', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		upsertUser(970001, 'bind-alice', null, null);
		upsertUser(970001, 'bind-alice-renamed', null, null);
		captureWarnings(() => upsertUser(970099, 'bind-alice', null, null));
		upgradeAfter(old => grantByHand(old, 970099));
		assert.equal(isAdmin(970099), true, 'granted by hand');
		assert.equal(isAdmin(970001), false);
	});

	test('upgrade: a pinned admin carrying a login bound to someone else is revoked', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		process.env.ADMIN_GITHUB_IDS = '970010';
		upsertUser(970001, 'bind-alice', null, null);
		captureWarnings(() => upsertUser(970010, 'bind-alice', null, null));
		assert.equal(isAdmin(970010), true);
		upgradeAfter(() => {});
		assert.equal(isAdmin(970010), false);
	});

	test('upgrade: a pinned admin carrying a login once bound to someone else is revoked', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		upsertUser(970001, 'bind-alice', null, null);
		delete process.env.ADMIN_GITHUB_LOGINS;
		process.env.ADMIN_GITHUB_IDS = '970010';
		syncAdminLogins();
		upsertUser(970001, 'bind-alice-renamed', null, null);
		upsertUser(970010, 'bind-alice', null, null);
		upgradeAfter(old => grantByHand(old, 970001));
		assert.equal(isAdmin(970010), false, 'granted by the pin');
		assert.equal(isAdmin(970001), true, 'revoked by the configuration, then granted by hand');
	});

	test('upgrade: a manual admin the configuration adopted later is revoked', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice,bind-bob';
		upsertUser(970001, 'bind-alice', null, null);
		process.env.ADMIN_GITHUB_LOGINS = 'bind-bob';
		syncAdminLogins();
		// Granted by hand, then listed again: the startup sync binds it and audits no new grant.
		getDb().prepare('UPDATE users SET is_admin = 1 WHERE github_id = 970001').run();
		process.env.ADMIN_GITHUB_LOGINS = 'bind-alice';
		syncAdminLogins();
		assert.equal(audit('admin-role.grant').length, 1);
		upgradeAfter(() => {});
		assert.equal(isAdmin(970001), false);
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
