import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, copyFileSync, renameSync, rmSync, statSync, readdirSync, type Stats } from 'fs';
import { basename, dirname, extname, join } from 'path';
import { getDatabasePath, getBackupPath } from './config/databaseConfig';
import type { AiSpendReport } from './validation/aiSpendSchema.js';

export interface UserRow {
	id: number;
	github_id: number;
	github_login: string;
	github_name: string | null;
	avatar_url: string | null;
	created_at: string;
	last_seen_at: string | null;
	is_admin: number;
	fluency_score_json: string | null;
	/** Last time ALLOWED_GITHUB_ORG membership was confirmed with GitHub (UTC `datetime('now')`). */
	org_verified_at?: string | null;
	/** Bumped to revoke every dashboard session cookie of this user (see sessionUser.ts). */
	session_epoch: number;
}

export interface UserUsageSummary {
	user_id: number;
	github_login: string;
	github_name: string | null;
	avatar_url: string | null;
	is_admin: number;
	total_input: number;
	total_output: number;
	total_interactions: number;
	days_active: number;
	last_upload_day: string | null;
}

export interface AdminDailyRow {
	day: string;
	github_login: string;
	input_tokens: number;
	output_tokens: number;
	interactions: number;
}

export interface UploadRow {
	id: number;
	user_id: number;
	dataset_id: string;
	day: string;
	model: string;
	workspace_id: string;
	workspace_name: string | null;
	machine_id: string;
	machine_name: string | null;
	editor: string;
	input_tokens: number;
	output_tokens: number;
	interactions: number;
	schema_version: number;
	uploaded_at: string;
	fluency_json: string | null;
	estimated_cost_usd: number | null;
	client_version: string | null;
	activity_json: string | null;
	practice_json: string | null;
}

/**
 * Validated activity counters attached to a rollup entry. Counts only: tool and MCP
 * server names are product vocabulary, never prompt text or paths. Shape and limits are
 * enforced by `validation/uploadSchema.ts`.
 */
export interface UploadActivity {
	sessions?: number;
	modes?: { ask?: number; agent?: number; plan?: number; customAgent?: number; cli?: number };
	toolCalls?: number;
	toolsByName?: Record<string, number>;
	mcpCalls?: number;
	mcpByServer?: Record<string, number>;
}

/**
 * Validated aggregate-only practice insights attached to a rollup entry (issue #2799).
 * Counts, a bounded skill name→count map and 16-hex-char task hashes only — never prompt
 * text, snippets or paths. Shape and limits are enforced by
 * `validation/uploadSchema.ts` (`validatePractice`); computed client-side by
 * src/teamInsights.ts. `skillCandidates` is day-level, `corrections` and `skillsByName`
 * are scoped to the entry's (day, workspace).
 */
export interface UploadPractice {
	skillCandidates?: Array<{ id: string; sessions: number }>;
	corrections?: { moments?: number; userCorrections?: number; sessions?: number; sessionsWithCorrections?: number };
	skillsByName?: Record<string, number>;
}

export interface UploadEntry {
	datasetId?: string;
	day: string;
	model: string;
	workspaceId: string;
	workspaceName?: string;
	machineId: string;
	machineName?: string;
	editor?: string;
	inputTokens: number;
	outputTokens: number;
	interactions: number;
	fluencyMetrics?: Record<string, unknown>;
	/** Extension-side cost estimate in USD for this row's tokens (public price list). */
	estimatedCostUsd?: number;
	/** Version of the uploading client, e.g. the VS Code extension version. */
	clientVersion?: string;
	activity?: UploadActivity;
	/** Aggregate-only practice insights for the entry's (day, workspace). See UploadPractice. */
	practice?: UploadPractice;
}

let _db: DatabaseSync | undefined;

/** Dated backup generations (`sharing.YYYY-MM-DD.db` beside the backup) kept after pruning. */
export const BACKUP_GENERATIONS = 7;

/**
 * Health of the Azure Files backup, reported on `/health` so a failing backup is visible
 * outside the logs. Deliberately carries no paths or error text (the endpoint is public).
 * - `disabled`: no backup location configured (the database lives on the persistent volume).
 * - `pending`: no backup attempted yet in this process.
 * - `ok`: the last backup succeeded.
 * - `failed`: the last backup threw (I/O error, share unavailable, …).
 * - `refused`: the last backup was deliberately skipped to protect the existing backup:
 *   the startup restore failed, or the backup holds clearly more data than this database.
 */
export type BackupState = 'disabled' | 'pending' | 'ok' | 'failed' | 'refused';

export interface BackupStatus {
	status: BackupState;
	/** ISO timestamp of the last backup attempt in this process, or null. */
	lastAttemptAt: string | null;
	/** ISO timestamp of the last successful backup in this process, or null. */
	lastSuccessAt: string | null;
}

let backupStatus: BackupStatus = { status: 'pending', lastAttemptAt: null, lastSuccessAt: null };

/** Current backup health; `disabled` when no backup location is configured. */
export function getBackupStatus(): BackupStatus {
	if (!getBackupPath()) {
		return { status: 'disabled', lastAttemptAt: null, lastSuccessAt: null };
	}
	return { ...backupStatus };
}

/**
 * Set when a backup exists but could not be restored. The live database is then not the
 * backed-up one (it starts empty), so copying it over the backup would destroy the only good
 * copy of the data: every later backup is refused until the process restarts and a restore
 * succeeds. Production once started empty after a failed restore and the periodic backup then
 * overwrote the good backup with that empty database.
 */
let backupOverwriteBlocked = false;

/** Whether backups are refused because the startup restore failed (see `restoreFromBackup`). */
export function isBackupOverwriteBlocked(): boolean {
	return backupOverwriteBlocked;
}

/** Reset module-level backup state between isolated test cases. */
export function resetBackupStateForTests(): void {
	backupOverwriteBlocked = false;
	backupStatus = { status: 'pending', lastAttemptAt: null, lastSuccessAt: null };
}

function errnoCode(err: unknown): string | undefined {
	return (err as NodeJS.ErrnoException | null)?.code;
}

/** `statSync` that returns undefined only for ENOENT and rethrows every other error. */
function statOrMissing(path: string): Stats | undefined {
	try {
		return statSync(path);
	} catch (err) {
		if (errnoCode(err) === 'ENOENT') return undefined;
		throw err;
	}
}

/** `sharing.db` → `sharing.2026-12-14.db`, in the backup's directory. */
function generationName(backupPath: string, day: string): string {
	const ext = extname(backupPath);
	return `${basename(backupPath, ext)}.${day}${ext}`;
}

function listGenerations(backupPath: string): string[] {
	const ext = extname(backupPath);
	const stem = basename(backupPath, ext);
	const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const pattern = new RegExp(`^${escape(stem)}\\.\\d{4}-\\d{2}-\\d{2}${escape(ext)}$`);
	return readdirSync(dirname(backupPath)).filter(f => pattern.test(f)).sort();
}

function failRestore(backupPath: string, err: unknown): false {
	backupOverwriteBlocked = true;
	backupStatus = { ...backupStatus, status: 'refused' };
	console.error(`[db] Failed to restore from backup ${backupPath}. Backups are disabled until a restart restores it, so the existing backup is not overwritten; data uploaded meanwhile is not backed up:`, err);
	return false;
}

/**
 * Restore the database from Azure Files backup (if one exists) onto local disk.
 *
 * Returns `false` when a backup exists, or may exist, but could not be restored. The server then
 * runs on an empty local database, and `backupToAzureFiles` refuses to overwrite the existing
 * backup with it. Only a backup path that stats as ENOENT (with no dated generations beside it)
 * counts as "no backup yet": any other stat error, such as a transient SMB or permission error
 * on the share, is a failure, because reading it as a first deploy would start the server empty
 * and let the next backup replace the good one.
 */
export function restoreFromBackup(): boolean {
	const backupPath = getBackupPath();
	if (!backupPath) {
		backupOverwriteBlocked = false;
		return true;
	}
	let stats: Stats | undefined;
	try {
		stats = statOrMissing(backupPath);
		if (!stats) {
			// The main backup is gone but dated generations remain: something removed or renamed
			// it, so this is not a first deploy. Start blocked rather than overwrite history.
			const generations = existsSync(dirname(backupPath)) ? listGenerations(backupPath) : [];
			if (generations.length > 0) {
				throw new Error(`backup file is missing but ${generations.length} dated generation(s) exist (newest: ${generations[generations.length - 1]}); restore one manually`);
			}
			backupOverwriteBlocked = false;
			console.log('[db] No Azure Files backup found: starting with a new database (first deploy)');
			return true;
		}
		if (!stats.isFile()) {
			throw new Error('backup path is not a regular file');
		}
	} catch (err) {
		return failRestore(backupPath, err);
	}
	const localPath = getDatabasePath();
	const tmpPath = `${localPath}.restore.tmp`;
	try {
		mkdirSync(dirname(localPath), { recursive: true });
		// A stale -wal/-shm from another database would be replayed onto the restored file.
		rmSync(`${localPath}-wal`, { force: true });
		rmSync(`${localPath}-shm`, { force: true });
		copyFileSync(backupPath, tmpPath);
		renameSync(tmpPath, localPath);
		backupOverwriteBlocked = false;
		console.log('[db] Restored database from Azure Files backup');
		return true;
	} catch (err) {
		rmSync(tmpPath, { force: true });
		return failRestore(backupPath, err);
	}
}

/** Rows in `users`, or 0 when the file is not a readable database or has no users table. */
function countUsersIn(path: string): number {
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(path, { readOnly: true });
		return (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
	} catch (err) {
		console.warn(`[db] Could not count users in ${path}:`, err);
		return 0;
	} finally {
		db?.close();
	}
}

/**
 * Write a consistent snapshot of the live database, including every committed row still in
 * the WAL, to `snapshotPath` on local disk. `VACUUM INTO` reads through SQLite (so it sees the
 * WAL) inside one read transaction, and does not block writers or need a checkpoint.
 */
function snapshotLiveDb(localPath: string, snapshotPath: string): void {
	rmSync(snapshotPath, { force: true });
	const db = _db ?? new DatabaseSync(localPath);
	try {
		db.prepare('VACUUM INTO ?').run(snapshotPath);
	} finally {
		if (db !== _db) db.close();
	}
}

/** Copy `source` over `target` via a temporary file in the target's directory and a rename. */
function copyAtomically(source: string, target: string): void {
	const tmp = `${target}.${process.pid}.tmp`;
	try {
		copyFileSync(source, tmp);
		renameSync(tmp, target);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

/** Keep today's dated generation (written once per UTC day) and the newest `BACKUP_GENERATIONS`. */
function rotateGenerations(snapshotPath: string, backupPath: string): void {
	const today = new Date().toISOString().slice(0, 10);
	const todayPath = join(dirname(backupPath), generationName(backupPath, today));
	if (!statOrMissing(todayPath)) {
		copyAtomically(snapshotPath, todayPath);
	}
	const generations = listGenerations(backupPath);
	for (const old of generations.slice(0, Math.max(0, generations.length - BACKUP_GENERATIONS))) {
		try {
			rmSync(join(dirname(backupPath), old), { force: true });
		} catch (err) {
			console.warn(`[db] Could not prune old backup generation ${old}:`, err);
		}
	}
}

/**
 * Copy the local database to Azure Files for persistence across container restarts.
 *
 * 1. `VACUUM INTO` a snapshot on local disk. SQLite never opens a file on the Azure Files SMB
 *    mount (which lacks the byte-range locks SQLite needs); the share only sees plain copies.
 * 2. Refuse when the existing backup has clearly more users than the snapshot (an accidental
 *    empty start), unless `BACKUP_ALLOW_SHRINK=true`.
 * 3. Copy the snapshot to a temporary file beside the backup and rename it over the backup, so
 *    a crash or a full share mid-copy never leaves a torn backup.
 * 4. Keep one dated generation per UTC day and prune all but the newest `BACKUP_GENERATIONS`.
 */
export function backupToAzureFiles(): void {
	const backupPath = getBackupPath();
	if (!backupPath) return;
	const attemptAt = new Date().toISOString();
	if (backupOverwriteBlocked) {
		backupStatus = { ...backupStatus, status: 'refused', lastAttemptAt: attemptAt };
		console.error(`[db] Not backing up: the startup restore from ${backupPath} failed, and overwriting it would replace the good backup with this database. Fix the restore and restart.`);
		return;
	}
	const localPath = getDatabasePath();
	const snapshotPath = `${localPath}.snapshot.tmp`;
	const previousPath = `${localPath}.previous-backup.tmp`;
	try {
		if (!_db && !statOrMissing(localPath)) return;
		snapshotLiveDb(localPath, snapshotPath);
		const liveUsers = countUsersIn(snapshotPath);

		mkdirSync(dirname(backupPath), { recursive: true });
		if (statOrMissing(backupPath)) {
			// Count on a local copy: SQLite must not open files on the SMB share.
			copyFileSync(backupPath, previousPath);
			const backupUsers = countUsersIn(previousPath);
			if (liveUsers * 2 < backupUsers && process.env.BACKUP_ALLOW_SHRINK !== 'true') {
				backupStatus = { ...backupStatus, status: 'refused', lastAttemptAt: attemptAt };
				console.error(`[db] Refusing to back up: the existing backup ${backupPath} has ${backupUsers} users but this database has only ${liveUsers}. This looks like an accidental empty start; the good backup is kept. Restore it and restart, or set BACKUP_ALLOW_SHRINK=true if the drop is intended.`);
				return;
			}
		}

		copyAtomically(snapshotPath, backupPath);
		rotateGenerations(snapshotPath, backupPath);
		backupStatus = { status: 'ok', lastAttemptAt: attemptAt, lastSuccessAt: attemptAt };
		console.log(`[db] Backed up database to Azure Files (${liveUsers} users)`);
	} catch (err) {
		backupStatus = { ...backupStatus, status: 'failed', lastAttemptAt: attemptAt };
		console.error('[db] Failed to backup to Azure Files:', err);
	} finally {
		rmSync(snapshotPath, { force: true });
		rmSync(previousPath, { force: true });
	}
}

export function getDb(): DatabaseSync {
	if (!_db) {
		const dbPath = getDatabasePath();
		const dataDir = dirname(dbPath);
		if (!existsSync(dataDir)) {
			mkdirSync(dataDir, { recursive: true });
		}
		// Open first, then configure. `_db` is assigned only after the core schema is in
		// place, so a failed startup leaves it unset and the next request retries.
		const db = new DatabaseSync(dbPath);
		try {
			db.exec('PRAGMA busy_timeout = 5000');
			// WAL mode is safe on local disk and gives better concurrency than DELETE.
			db.exec('PRAGMA journal_mode = WAL');
			db.exec('PRAGMA foreign_keys = ON');
			initSchema(db);
			// Publish the handle *before* running downstream extensions. An extension is
			// handed `db` directly, but it may call a query helper that reaches for
			// getDb() itself; with `_db` still unset that would re-enter this branch and
			// open a second handle to the same file (recursing until it blows up).
			_db = db;
			upgradeCoreData(db); // writes audit rows through getDb(), so it needs the handle too
			runSchemaExtensions(db);
		} catch (err) {
			// Roll back the publish so a failed extension does not leave a half-built
			// database in place for the next caller.
			_db = undefined;
			try { db.close(); } catch { /* ignore */ }
			throw err;
		}
	}
	return _db;
}

const UPLOADS_TABLE_DDL = `
	CREATE TABLE usage_uploads (
		id             INTEGER PRIMARY KEY,
		user_id        INTEGER NOT NULL REFERENCES users(id),
		dataset_id     TEXT NOT NULL DEFAULT 'default',
		day            TEXT NOT NULL,
		model          TEXT NOT NULL,
		workspace_id   TEXT NOT NULL,
		workspace_name TEXT,
		machine_id     TEXT NOT NULL,
		machine_name   TEXT,
		editor         TEXT NOT NULL DEFAULT 'VS Code',
		input_tokens   INTEGER NOT NULL DEFAULT 0,
		output_tokens  INTEGER NOT NULL DEFAULT 0,
		interactions   INTEGER NOT NULL DEFAULT 0,
		schema_version INTEGER NOT NULL DEFAULT 3,
		uploaded_at    TEXT DEFAULT (datetime('now')),
		fluency_json   TEXT,
		estimated_cost_usd REAL,
		client_version TEXT,
		activity_json  TEXT,
		UNIQUE(user_id, dataset_id, day, model, workspace_id, machine_id, editor)
	)`;

function initSchema(db: DatabaseSync): void {
	// Users table — stable schema
	db.exec(`
		CREATE TABLE IF NOT EXISTS users (
			id           INTEGER PRIMARY KEY,
			github_id    INTEGER UNIQUE NOT NULL,
			github_login TEXT NOT NULL,
			github_name  TEXT,
			avatar_url   TEXT,
			created_at   TEXT DEFAULT (datetime('now')),
			last_seen_at TEXT,
			is_admin     INTEGER DEFAULT 0
		)
	`);

	// Check whether usage_uploads needs to be created or migrated
	const tableRow = db
		.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='usage_uploads'")
		.get() as unknown as { sql: string } | undefined;

	if (!tableRow) {
		// Fresh database — create with current schema
		db.exec(UPLOADS_TABLE_DDL);
	} else if (!tableRow.sql.includes('editor')) {
		// Old schema without the editor column — rebuild to add editor to the UNIQUE key.
		// A plain ALTER TABLE is insufficient because SQLite cannot modify existing constraints.
		db.exec(`
			BEGIN TRANSACTION;

			CREATE TABLE usage_uploads_v2 (
				id             INTEGER PRIMARY KEY,
				user_id        INTEGER NOT NULL REFERENCES users(id),
				dataset_id     TEXT NOT NULL DEFAULT 'default',
				day            TEXT NOT NULL,
				model          TEXT NOT NULL,
				workspace_id   TEXT NOT NULL,
				workspace_name TEXT,
				machine_id     TEXT NOT NULL,
				machine_name   TEXT,
				editor         TEXT NOT NULL DEFAULT 'VS Code',
				input_tokens   INTEGER NOT NULL DEFAULT 0,
				output_tokens  INTEGER NOT NULL DEFAULT 0,
				interactions   INTEGER NOT NULL DEFAULT 0,
				schema_version INTEGER NOT NULL DEFAULT 3,
				uploaded_at    TEXT DEFAULT (datetime('now')),
				UNIQUE(user_id, dataset_id, day, model, workspace_id, machine_id, editor)
			);

			INSERT INTO usage_uploads_v2
				SELECT id, user_id, dataset_id, day, model, workspace_id, workspace_name,
				       machine_id, machine_name, 'VS Code',
				       input_tokens, output_tokens, interactions, schema_version, uploaded_at
				FROM usage_uploads;

			DROP TABLE usage_uploads;
			ALTER TABLE usage_uploads_v2 RENAME TO usage_uploads;

			COMMIT;
		`);
	}

	db.exec(`
		CREATE INDEX IF NOT EXISTS idx_uploads_user_day ON usage_uploads(user_id, day);
		CREATE INDEX IF NOT EXISTS idx_uploads_dataset   ON usage_uploads(dataset_id, day);
		CREATE INDEX IF NOT EXISTS idx_uploads_day       ON usage_uploads(day);
	`);

	// Add fluency_json column if it doesn't exist (migration for existing DBs)
	const cols = db
		.prepare("PRAGMA table_info(usage_uploads)")
		.all() as unknown as Array<{ name: string }>;
	if (!cols.some(c => c.name === 'fluency_json')) {
		db.exec('ALTER TABLE usage_uploads ADD COLUMN fluency_json TEXT');
	}
	// Team-safe extras (migration for existing DBs): cost estimate, client version, the
	// validated activity counters and the aggregate-only practice insights. Nullable so
	// older clients keep uploading unchanged.
	for (const [column, type] of [
		['estimated_cost_usd', 'REAL'], ['client_version', 'TEXT'], ['activity_json', 'TEXT'], ['practice_json', 'TEXT'],
	] as const) {
		if (!cols.some(c => c.name === column)) {
			db.exec(`ALTER TABLE usage_uploads ADD COLUMN ${column} ${type}`);
		}
	}

	// Add fluency_score_json column to users if it doesn't exist (migration for existing DBs)
	const userCols = db
		.prepare("PRAGMA table_info(users)")
		.all() as unknown as Array<{ name: string }>;
	if (!userCols.some(c => c.name === 'fluency_score_json')) {
		db.exec('ALTER TABLE users ADD COLUMN fluency_score_json TEXT');
	}
	// When ALLOWED_GITHUB_ORG membership was last confirmed with GitHub (migration for existing
	// DBs). Server-issued upload tokens are only honoured while this is recent enough; see
	// uploadTokens.ts.
	if (!userCols.some(c => c.name === 'org_verified_at')) {
		db.exec('ALTER TABLE users ADD COLUMN org_verified_at TEXT');
	}

	// Server-issued, revocable upload tokens (bearer auth for /api). Only the SHA-256 of the
	// token is stored; the token itself is shown to its owner once and never persisted.
	db.exec(`
		CREATE TABLE IF NOT EXISTS upload_tokens (
			id            INTEGER PRIMARY KEY,
			user_id       INTEGER NOT NULL REFERENCES users(id),
			token_hash    TEXT NOT NULL UNIQUE,
			token_hint    TEXT NOT NULL,
			label         TEXT NOT NULL,
			created_at    TEXT NOT NULL DEFAULT (datetime('now')),
			last_used_at  TEXT,
			expires_at    TEXT,
			revoked_at    TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_upload_tokens_user ON upload_tokens(user_id);
	`);
	// Session revocation (SS-01): a cookie is valid only while its `ver` claim equals this value.
	if (!userCols.some(c => c.name === 'session_epoch')) {
		db.exec('ALTER TABLE users ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 0');
	}

	// Repo AI-spend reports from the GitHub Action (docs/specs/pr-ai-cost-action.md). Additive
	// table: repo-level aggregates keyed by uploader, one row per (user, repo, period, pr).
	// `pr_number = 0` marks the repo-level rollup row. Never widened with per-session detail.
	db.exec(`
		CREATE TABLE IF NOT EXISTS repo_ai_spend (
			id                  INTEGER PRIMARY KEY,
			user_id             INTEGER NOT NULL REFERENCES users(id),
			owner               TEXT NOT NULL,
			repo                TEXT NOT NULL,
			period              TEXT NOT NULL,
			pr_number           INTEGER NOT NULL DEFAULT 0,
			window_days         INTEGER NOT NULL DEFAULT 30,
			sessions            INTEGER NOT NULL DEFAULT 0,
			interactions        INTEGER NOT NULL DEFAULT 0,
			tokens              INTEGER NOT NULL DEFAULT 0,
			estimated_cost_usd  REAL,
			copilot_credits     REAL,
			corrections         INTEGER NOT NULL DEFAULT 0,
			work_items          INTEGER NOT NULL DEFAULT 0,
			cloud_agent_credits REAL,
			client_version      TEXT,
			uploaded_at         TEXT DEFAULT (datetime('now')),
			UNIQUE(user_id, owner, repo, period, pr_number)
		);
		CREATE INDEX IF NOT EXISTS idx_repo_ai_spend_repo_period ON repo_ai_spend(owner, repo, period);
	`);

	// Team budget + weekly digest state (issue #2804, team side — docs/specs/budgets-alerts.md).
	// Additive tables: one advisory budget row per (UTC month, kind) set by an admin, an
	// audit trail for admin mutations, and a singleton row tracking the last weekly
	// digest delivery. Never widened with per-member budget data; per-member proximity is
	// derived at read time and only ever leaves through admin-guarded routes.
	db.exec(`
		CREATE TABLE IF NOT EXISTS team_budgets (
			id            INTEGER PRIMARY KEY,
			month_key     TEXT NOT NULL,
			limit_kind    TEXT NOT NULL CHECK (limit_kind IN ('tokens','cost_usd')),
			limit_value   REAL NOT NULL,
			warning_pct   REAL NOT NULL DEFAULT 80,
			exceeded_pct  REAL NOT NULL DEFAULT 100,
			created_by    TEXT NOT NULL,
			created_at    TEXT NOT NULL DEFAULT (datetime('now')),
			UNIQUE(month_key, limit_kind)
		);
		CREATE TABLE IF NOT EXISTS audit_log (
			id          INTEGER PRIMARY KEY,
			actor       TEXT NOT NULL,
			action      TEXT NOT NULL,
			detail_json TEXT,
			created_at  TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at);
		CREATE TABLE IF NOT EXISTS digest_state (
			id                 INTEGER PRIMARY KEY CHECK (id = 1),
			last_sent_period   TEXT,
			last_sent_at       TEXT,
			last_status        TEXT,
			last_error         TEXT,
			last_fluency_stage INTEGER
		);
	`);

	// Admin bindings: trust-on-first-use pin of each ADMIN_GITHUB_LOGINS entry to the
	// immutable numeric GitHub user ID that first claimed it, so a renamed or deleted
	// admin login re-registered by someone else does not inherit the admin role.
	// `login` is stored lowercased. Admin-only: rendered on /admin, never on member routes.
	db.exec(`
		CREATE TABLE IF NOT EXISTS admin_bindings (
			login     TEXT PRIMARY KEY,
			github_id INTEGER NOT NULL,
			bound_at  TEXT NOT NULL DEFAULT (datetime('now'))
		);
	`);
}

const CORE_SCHEMA_VERSION = 1;
/** Ownership marker in the core's version table, checked before its version is trusted. */
const CORE_SCHEMA_OWNER = '@rajbos/ai-engineering-fluency-sharing-server';

/**
 * Which one-time core upgrades have run (see `upgradeCoreData`), or 0 when the table does not
 * exist. Schema extensions share this database and may use any table name or PRAGMA
 * user_version, so the table is named after this package. The table and its row are
 * created in one transaction, so a table without the expected row is never ours: throws then,
 * because guessing a version could skip the upgrade and keep admins that should be revoked.
 */
function getCoreSchemaVersion(db: DatabaseSync): number {
	const existing = db.prepare("SELECT type FROM sqlite_master WHERE name = 'ai_engineering_fluency_core_schema' COLLATE NOCASE").get();
	if (!existing) { return 0; }
	const columns = (db.prepare('PRAGMA table_info(ai_engineering_fluency_core_schema)').all() as unknown as { name: string }[]).map(c => c.name);
	if (columns.join() === 'id,owner,version') {
		const rows = db.prepare('SELECT owner, version FROM ai_engineering_fluency_core_schema').all() as unknown as { owner: unknown; version: unknown }[];
		const version = rows[0]?.version;
		if (rows.length === 1 && rows[0].owner === CORE_SCHEMA_OWNER && typeof version === 'number' && Number.isInteger(version) && version >= 1) {
			return version;
		}
	}
	throw new Error(
		`The database already has a table "ai_engineering_fluency_core_schema" that ${CORE_SCHEMA_OWNER} did not create. That name is reserved for `
		+ 'the server, so it cannot tell whether the database was upgraded. No admin roles were changed. Rename that table and restart.',
	);
}

/**
 * One-time data upgrades, run by `getDb()` before anything else can use the database, so they
 * also happen for embedders that never call `syncAdminLogins`. The version is recorded in the
 * same transaction as the changes: an interrupted upgrade is retried at the next open.
 *
 * Version 1: older databases do not record whether the configuration or an operator granted
 * an admin role, so every existing admin is treated as granted by the configuration. The
 * normal sync then keeps those it names, or nobody when it names no one.
 */
function upgradeCoreData(db: DatabaseSync): void {
	if (getCoreSchemaVersion(db) >= CORE_SCHEMA_VERSION) return;
	let result: AdminSyncResult | undefined;
	db.exec('BEGIN IMMEDIATE');
	try {
		// Checked again under the write lock: another process may have upgraded meanwhile.
		if (getCoreSchemaVersion(db) < CORE_SCHEMA_VERSION) {
			// Whether is_admin came from ADMIN_GITHUB_LOGINS / ADMIN_GITHUB_IDS (1) or was set by hand
			// in SQLite (0), so emptying that configuration revokes exactly what it granted.
			const userCols = db.prepare('PRAGMA table_info(users)').all() as unknown as { name: string }[];
			if (!userCols.some(c => c.name === 'admin_from_env')) {
				db.exec('ALTER TABLE users ADD COLUMN admin_from_env INTEGER NOT NULL DEFAULT 0');
			}
			db.exec('UPDATE users SET admin_from_env = 1 WHERE is_admin = 1');
			result = applyAdminConfiguration(db);
			db.exec('CREATE TABLE ai_engineering_fluency_core_schema (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, version INTEGER NOT NULL)');
			db.prepare('INSERT INTO ai_engineering_fluency_core_schema (id, owner, version) VALUES (1, ?, ?)').run(CORE_SCHEMA_OWNER, CORE_SCHEMA_VERSION);
		}
		db.exec('COMMIT');
	} catch (err) {
		try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled back; keep the first error */ }
		throw err;
	}
	if (result && !result.configured && result.revoked.length > 0) {
		console.warn(
			`[db] SECURITY: database upgraded with no admins configured, so all existing admins lost the role: ${result.revoked.join(', ')}. `
			+ 'To restore access, set ADMIN_GITHUB_LOGINS or ADMIN_GITHUB_IDS, restart and sign in again.',
		);
	}
}

export type SchemaExtension = (db: DatabaseSync) => void;

const _schemaExtensions = new Map<string, SchemaExtension>();

/**
 * Register additional schema (tables, indexes, migrations) owned by a downstream server.
 *
 * Downstream tables live alongside the core ones instead of widening `usage_uploads`, so
 * core migrations and downstream migrations stay independent. Join downstream rows onto
 * core rows on `(user_id, dataset_id, day, workspace_id, machine_id)` at read time.
 *
 * The core tables belong to this package. The name `ai_engineering_fluency_core_schema` is
 * reserved: startup fails if a table of that name is not the core's own. `PRAGMA user_version`
 * is not used by the core, so an extension may keep its own version there.
 *
 * Call this before the first `getDb()`. If the database is already open the extension is
 * applied immediately. Registering the same `name` twice is a no-op.
 *
 * The extension receives the database handle directly, and may also call `getDb()` (or a
 * helper that does) — during initialization that returns this same handle rather than
 * opening a second one.
 */
export function registerSchemaExtension(name: string, fn: SchemaExtension): void {
	if (_schemaExtensions.has(name)) return;
	_schemaExtensions.set(name, fn);
	if (_db) {
		applySchemaExtension(_db, name, fn);
	}
}

function applySchemaExtension(db: DatabaseSync, name: string, fn: SchemaExtension): void {
	try {
		fn(db);
		console.log(`[db] Applied schema extension "${name}"`);
	} catch (err) {
		console.error(`[db] Schema extension "${name}" failed:`, err);
		throw err;
	}
}

function runSchemaExtensions(db: DatabaseSync): void {
	for (const [name, fn] of _schemaExtensions) {
		applySchemaExtension(db, name, fn);
	}
}

/** Returns the parsed ADMIN_GITHUB_LOGINS env var as an array of lowercase logins. */
function getAdminLoginsFromEnv(): string[] {
	const raw = process.env.ADMIN_GITHUB_LOGINS ?? '';
	return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

/**
 * Returns the parsed optional ADMIN_GITHUB_IDS env var: numeric GitHub user IDs that are
 * admin outright, without a login binding. Non-numeric entries are ignored with a warning.
 */
function getAdminIdsFromEnv(): number[] {
	const raw = process.env.ADMIN_GITHUB_IDS ?? '';
	const ids: number[] = [];
	for (const part of raw.split(',')) {
		const entry = part.trim();
		if (!entry) { continue; }
		if (/^[1-9]\d{0,15}$/.test(entry)) {
			ids.push(Number(entry));
		} else {
			console.warn('[db] Ignoring an ADMIN_GITHUB_IDS entry that is not a numeric GitHub user ID');
		}
	}
	return ids;
}

/**
 * Returns true if `login` (case-insensitive) is listed in ADMIN_GITHUB_LOGINS.
 * Unlike is_admin on the users table, this can be checked before a user row
 * exists — e.g. to decide whether to show extra diagnostics to an admin who
 * is being rejected during login (such as an org-membership check failure).
 * Being listed does not by itself make someone admin: see `upsertUser`.
 */
export function isConfiguredAdminLogin(login: string): boolean {
	return getAdminLoginsFromEnv().includes(login.toLowerCase());
}

/** Audit actor for admin-role changes driven by the ADMIN_GITHUB_LOGINS env var (an operator action). */
export const ADMIN_ENV_ACTOR = 'env:ADMIN_GITHUB_LOGINS';

/** One trust-on-first-use pin of a listed admin login to a numeric GitHub user ID. Admin page only. */
export interface AdminBindingRow {
	login: string;
	github_id: number;
	bound_at: string;
}

/** All admin login bindings, for the admin page. Never served on member routes. */
export function getAdminBindings(): AdminBindingRow[] {
	return getDb().prepare('SELECT login, github_id, bound_at FROM admin_bindings ORDER BY login')
		.all() as unknown as AdminBindingRow[];
}

/** The numeric GitHub user IDs pinned via ADMIN_GITHUB_IDS, for the admin page. */
export function getPinnedAdminIds(): number[] {
	return getAdminIdsFromEnv();
}

function getAdminBinding(db: DatabaseSync, login: string): AdminBindingRow | undefined {
	return db.prepare('SELECT login, github_id, bound_at FROM admin_bindings WHERE login = ?')
		.get(login) as unknown as AdminBindingRow | undefined;
}

function bindAdminLogin(db: DatabaseSync, login: string, githubId: number, source: 'first-sign-in' | 'existing-admin'): void {
	db.prepare('INSERT INTO admin_bindings (login, github_id) VALUES (?, ?)').run(login, githubId);
	logAudit(ADMIN_ENV_ACTOR, 'admin-binding.bind', { login, github_id: githubId, source });
	console.log(`[db] Admin login "${login}" bound to GitHub user ID ${githubId} (${source})`);
}

/**
 * The admin rule. A user is admin when their numeric GitHub ID is pinned in
 * ADMIN_GITHUB_IDS, or when their current login is listed in ADMIN_GITHUB_LOGINS and that
 * login is bound to their GitHub ID. Admin therefore follows the bound ID only while its
 * current login is listed: an admin who renames loses the role until the operator lists
 * the new login.
 */
function isEntitledAdmin(db: DatabaseSync, githubId: number, login: string, logins: string[], ids: number[]): boolean {
	if (ids.includes(githubId)) { return true; }
	const key = login.toLowerCase();
	if (!logins.includes(key)) { return false; }
	return getAdminBinding(db, key)?.github_id === githubId;
}

/**
 * Startup: handle bindings whose login is no longer listed. When the bound account has
 * since been seen under a new login that is listed and unbound (the operator renamed the
 * entry after the admin renamed on GitHub), the binding moves to that login, keeping the
 * same GitHub ID. Otherwise it is removed, so re-adding the login later binds afresh on
 * the next sign-in.
 */
function reconcileUnlistedBindings(db: DatabaseSync, logins: string[]): void {
	const bindings = db.prepare('SELECT login, github_id, bound_at FROM admin_bindings').all() as unknown as AdminBindingRow[];
	for (const binding of bindings) {
		if (logins.includes(binding.login)) { continue; }
		const user = db.prepare('SELECT github_login FROM users WHERE github_id = ?')
			.get(binding.github_id) as unknown as { github_login: string } | undefined;
		const currentLogin = user?.github_login.toLowerCase();
		if (currentLogin && currentLogin !== binding.login && logins.includes(currentLogin) && !getAdminBinding(db, currentLogin)) {
			db.prepare("UPDATE admin_bindings SET login = ?, bound_at = datetime('now') WHERE login = ?").run(currentLogin, binding.login);
			logAudit(ADMIN_ENV_ACTOR, 'admin-binding.move', { from_login: binding.login, to_login: currentLogin, github_id: binding.github_id });
			continue;
		}
		db.prepare('DELETE FROM admin_bindings WHERE login = ?').run(binding.login);
		logAudit(ADMIN_ENV_ACTOR, 'admin-binding.remove', { login: binding.login, github_id: binding.github_id });
	}
}

/**
 * Startup migration: a listed, unbound login whose existing user already holds the admin
 * role (granted before bindings existed) is bound to that user's GitHub ID, so upgrading
 * neither demotes current admins nor leaves their login open to a first-come claim.
 * Listed logins without such an admin wait for their first sign-in.
 */
function bindExistingAdmins(db: DatabaseSync, logins: string[]): void {
	for (const login of logins) {
		if (getAdminBinding(db, login)) { continue; }
		const admins = db.prepare('SELECT github_id FROM users WHERE LOWER(github_login) = ? AND is_admin = 1')
			.all(login) as unknown as { github_id: number }[];
		if (admins.length === 1) {
			bindAdminLogin(db, login, admins[0].github_id, 'existing-admin');
		} else if (admins.length > 1) {
			console.warn(`[db] SECURITY: ${admins.length} existing admin accounts carry the login "${login}"; not binding it. The first of them to sign in claims it.`);
		}
	}
}

interface AdminState {
	is_admin: number;
	admin_from_env: number;
}

/**
 * The role a user should have under the current configuration. With at least one usable login
 * or ID configured, the configuration decides alone (`isEntitledAdmin`). With none (unset and
 * empty mean the same), a role the configuration granted earlier is revoked and a role set by
 * hand in SQLite is kept.
 */
function desiredAdminState(
	db: DatabaseSync, user: Pick<UserRow, 'github_id' | 'github_login'> & AdminState, logins: string[], ids: number[],
): AdminState {
	if (logins.length === 0 && ids.length === 0) {
		return { is_admin: user.is_admin === 1 && user.admin_from_env !== 1 ? 1 : 0, admin_from_env: 0 };
	}
	const entitled = isEntitledAdmin(db, user.github_id, user.github_login, logins, ids) ? 1 : 0;
	return { is_admin: entitled, admin_from_env: entitled };
}

/**
 * Sync admin status for all existing users from ADMIN_GITHUB_LOGINS / ADMIN_GITHUB_IDS.
 * When either names someone it is authoritative: users entitled by `isEntitledAdmin` get
 * is_admin=1, all others get is_admin=0. When both are unset or empty, the admins and login
 * bindings the configuration created are removed, so taking out the last entry revokes
 * access; admins set by hand in SQLite keep their role.
 */
export function syncAdminLogins(): void {
	const { configured, revoked, kept } = applyAdminConfiguration(getDb());
	if (configured) {
		console.log(`[db] Admin sync from ADMIN_GITHUB_LOGINS: ${getAdminLoginsFromEnv().join(', ') || '(none)'}; ADMIN_GITHUB_IDS: ${getAdminIdsFromEnv().join(', ') || '(none)'}`);
	} else if (revoked.length > 0 || kept > 0) {
		console.warn(
			`[db] No admins configured (ADMIN_GITHUB_LOGINS / ADMIN_GITHUB_IDS): revoked ${revoked.length} admin(s) `
			+ `granted by that configuration, kept ${kept} set manually in the database`,
		);
	}
}

interface AdminSyncResult {
	/** Whether the configuration names anyone. */
	configured: boolean;
	/** Logins that lost the role. */
	revoked: string[];
	/** Number of admins that kept it. */
	kept: number;
}

function applyAdminConfiguration(db: DatabaseSync): AdminSyncResult {
	const logins = getAdminLoginsFromEnv();
	const ids = getAdminIdsFromEnv();
	reconcileUnlistedBindings(db, logins);
	bindExistingAdmins(db, logins);
	const users = db.prepare('SELECT github_id, github_login, is_admin, admin_from_env FROM users')
		.all() as unknown as (Pick<UserRow, 'github_id' | 'github_login'> & AdminState)[];
	const setAdmin = db.prepare('UPDATE users SET is_admin = ?, admin_from_env = ? WHERE github_id = ?');
	const revoked: string[] = [];
	let kept = 0;
	for (const u of users) {
		const want = desiredAdminState(db, u, logins, ids);
		if (u.is_admin !== want.is_admin || u.admin_from_env !== want.admin_from_env) {
			setAdmin.run(want.is_admin, want.admin_from_env, u.github_id);
		}
		if (u.is_admin === 1 && want.is_admin === 1) {
			kept++;
		} else if (want.is_admin === 1) {
			logAudit(ADMIN_ENV_ACTOR, 'admin-role.grant', { login: u.github_login });
		} else if (u.is_admin === 1) {
			revoked.push(u.github_login);
			logAudit(ADMIN_ENV_ACTOR, 'admin-role.revoke', { login: u.github_login });
		}
	}
	return { configured: logins.length > 0 || ids.length > 0, revoked, kept };
}

/**
 * Sign-in: bind a listed, unbound login to the signing-in GitHub ID (trust on first use),
 * refuse and audit a listed login presented by a different ID than the bound one, then set
 * is_admin from `desiredAdminState`.
 */
function applyAdminRoleOnSignIn(db: DatabaseSync, githubId: number, login: string): void {
	const logins = getAdminLoginsFromEnv();
	const ids = getAdminIdsFromEnv();
	const key = login.toLowerCase();
	if (logins.includes(key)) {
		const binding = getAdminBinding(db, key);
		if (!binding) {
			bindAdminLogin(db, key, githubId, 'first-sign-in');
		} else if (binding.github_id !== githubId) {
			logAudit(ADMIN_ENV_ACTOR, 'admin-role.binding-mismatch', {
				login, bound_github_id: binding.github_id, presented_github_id: githubId,
			});
			console.warn(
				`[db] SECURITY: GitHub login "${login}" is listed in ADMIN_GITHUB_LOGINS but bound to GitHub user ID ${binding.github_id}; `
				+ `sign-in by GitHub user ID ${githubId} was NOT granted admin. If this account change is legitimate, remove the login, `
				+ 'restart, re-add it and restart (or pin the ID in ADMIN_GITHUB_IDS).',
			);
		}
	}
	const row = db.prepare('SELECT is_admin, admin_from_env FROM users WHERE github_id = ?').get(githubId) as unknown as AdminState;
	const want = desiredAdminState(db, { github_id: githubId, github_login: login, ...row }, logins, ids);
	if (row.is_admin === want.is_admin && row.admin_from_env === want.admin_from_env) return;
	db.prepare('UPDATE users SET is_admin = ?, admin_from_env = ? WHERE github_id = ?').run(want.is_admin, want.admin_from_env, githubId);
	if ((row.is_admin === 1) === (want.is_admin === 1)) return; // only the origin of the role changed
	logAudit(ADMIN_ENV_ACTOR, want.is_admin === 1 ? 'admin-role.grant' : 'admin-role.revoke', { login });
}

export function upsertUser(
	githubId: number,
	login: string,
	name: string | null,
	avatarUrl: string | null,
): UserRow {
	const db = getDb();
	db.prepare(`
		INSERT INTO users (github_id, github_login, github_name, avatar_url, last_seen_at)
		VALUES (?, ?, ?, ?, datetime('now'))
		ON CONFLICT(github_id) DO UPDATE SET
			github_login = excluded.github_login,
			github_name  = excluded.github_name,
			avatar_url   = excluded.avatar_url,
			last_seen_at = datetime('now')
	`).run(githubId, login, name, avatarUrl);
	// Apply the env-var admin rule immediately so a configured admin gets the role on first login.
	applyAdminRoleOnSignIn(db, githubId, login);
	return db.prepare('SELECT * FROM users WHERE github_id = ?').get(githubId) as unknown as UserRow;
}

export function getUserById(id: number): UserRow | undefined {
	return getDb().prepare('SELECT * FROM users WHERE id = ?').get(id) as unknown as UserRow | undefined;
}

/** Invalidates every session cookie issued to `userId` so far; returns the new epoch. */
export function bumpSessionEpoch(userId: number): number {
	const row = getDb()
		.prepare('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = ? RETURNING session_epoch')
		.get(userId) as { session_epoch: number } | undefined;
	return row?.session_epoch ?? 0;
}

export function getUserByGithubId(githubId: number): UserRow | undefined {
	return getDb().prepare('SELECT * FROM users WHERE github_id = ?').get(githubId) as unknown as UserRow | undefined;
}

export function upsertUpload(userId: number, entry: UploadEntry): void {
	const editor = ((entry.editor ?? '').trim() || 'VS Code').slice(0, 100);
	const fluencyJson = entry.fluencyMetrics ? JSON.stringify(entry.fluencyMetrics) : null;
	const activityJson = entry.activity ? JSON.stringify(entry.activity) : null;
	const practiceJson = entry.practice ? JSON.stringify(entry.practice) : null;
	const estimatedCost = typeof entry.estimatedCostUsd === 'number' && Number.isFinite(entry.estimatedCostUsd)
		? entry.estimatedCostUsd : null;
	const clientVersion = ((entry.clientVersion ?? '').trim() || null)?.slice(0, 64) ?? null;
	getDb().prepare(`
		INSERT INTO usage_uploads
			(user_id, dataset_id, day, model, workspace_id, workspace_name, machine_id, machine_name,
			 editor, input_tokens, output_tokens, interactions, fluency_json,
			 estimated_cost_usd, client_version, activity_json, practice_json)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(user_id, dataset_id, day, model, workspace_id, machine_id, editor) DO UPDATE SET
			workspace_name = excluded.workspace_name,
			machine_name   = excluded.machine_name,
			input_tokens   = excluded.input_tokens,
			output_tokens  = excluded.output_tokens,
			interactions   = excluded.interactions,
			fluency_json   = excluded.fluency_json,
			estimated_cost_usd = excluded.estimated_cost_usd,
			client_version = excluded.client_version,
			activity_json  = excluded.activity_json,
			practice_json  = excluded.practice_json,
			uploaded_at    = datetime('now')
	`).run(
		userId,
		entry.datasetId ?? 'default',
		entry.day,
		entry.model,
		entry.workspaceId,
		entry.workspaceName ?? null,
		entry.machineId,
		entry.machineName ?? null,
		editor,
		entry.inputTokens,
		entry.outputTokens,
		entry.interactions,
		fluencyJson,
		estimatedCost,
		clientVersion,
		activityJson,
		practiceJson,
	);
}

/**
 * Delete all rows for a user+dataset for specific days before a full re-upload.
 * This prevents stale rows (e.g. old editor="VS Code" rows for what are now
 * correctly-attributed CLI/Claude sessions) from accumulating when the upload
 * schema changes.
 *
 * With `machineId`, only what that machine uploaded is deleted, so a laptop and a
 * container that share a dataset keep each other's days. Rows from clients that predate the
 * host-based machine ID (`host-…`, src/teamServer/sharingProfile.ts) are deleted as well:
 * those clients gave each app on one computer its own ID, so keeping their rows would count
 * that computer twice after an upgrade. A client that has not been upgraded restores its rows
 * with its next upload, and never deletes the rows of an upgraded one.
 */
export function deleteUploadsForDays(userId: number, datasetId: string, days: string[], machineId?: string): void {
	if (days.length === 0) return;
	const placeholders = days.map(() => '?').join(', ');
	if (machineId !== undefined) {
		getDb().prepare(`
			DELETE FROM usage_uploads
			WHERE user_id = ? AND dataset_id = ? AND day IN (${placeholders})
			  AND (machine_id = ? OR machine_id NOT LIKE 'host-%')
		`).run(userId, datasetId, ...days, machineId);
		return;
	}
	getDb().prepare(`
		DELETE FROM usage_uploads
		WHERE user_id = ? AND dataset_id = ? AND day IN (${placeholders})
	`).run(userId, datasetId, ...days);
}

export function getUploadsForUser(userId: number, days = 30): UploadRow[] {
	return getDb().prepare(`
		SELECT * FROM usage_uploads
		WHERE user_id = ?
		  AND day >= date('now', '-' || ? || ' days')
		ORDER BY day DESC, model
	`).all(userId, days) as unknown as UploadRow[];
}

export function getAllUsers(): UserRow[] {
	return getDb().prepare('SELECT * FROM users ORDER BY created_at DESC').all() as unknown as UserRow[];
}

/** Internal aggregates for Team Insights; user IDs must never leave the server. */
export interface TeamUsageDayRow {
	user_id: number;
	day: string;
	input_tokens: number;
	output_tokens: number;
	interactions: number;
}

export function getTeamUsageDays(startDay: string, endDay: string): TeamUsageDayRow[] {
	return getDb().prepare(`
		SELECT user_id, day,
			SUM(input_tokens) AS input_tokens,
			SUM(output_tokens) AS output_tokens,
			SUM(interactions) AS interactions
		FROM usage_uploads
		WHERE day >= ? AND day <= ?
		GROUP BY user_id, day
		HAVING SUM(input_tokens) + SUM(output_tokens) > 0 OR SUM(interactions) > 0
	`).all(startDay, endDay) as unknown as TeamUsageDayRow[];
}

/**
 * Row-level inputs for the identity-free team breakdowns (by model, editor, repository
 * and activity). `user_id` is only used to count distinct uploaders and to mark the
 * viewer's own share; it never leaves the server.
 */
export interface TeamBreakdownRow {
	user_id: number;
	day: string;
	model: string;
	editor: string;
	workspace_name: string | null;
	input_tokens: number;
	output_tokens: number;
	interactions: number;
	estimated_cost_usd: number | null;
	activity_json: string | null;
}

export function getTeamBreakdownRows(startDay: string, endDay: string): TeamBreakdownRow[] {
	return getDb().prepare(`
		SELECT user_id, day, model, editor, workspace_name,
			input_tokens, output_tokens, interactions, estimated_cost_usd, activity_json
		FROM usage_uploads
		WHERE day >= ? AND day <= ?
	`).all(startDay, endDay) as unknown as TeamBreakdownRow[];
}

/** Admin-only: the same breakdown inputs joined to the uploader's login and client version. */
export interface AdminBreakdownRow extends TeamBreakdownRow {
	github_login: string;
	client_version: string | null;
}

export function getAdminBreakdownRows(days: number): AdminBreakdownRow[] {
	return getDb().prepare(`
		SELECT uu.user_id, uu.day, uu.model, uu.editor, uu.workspace_name,
			uu.input_tokens, uu.output_tokens, uu.interactions, uu.estimated_cost_usd, uu.activity_json,
			uu.client_version, u.github_login
		FROM usage_uploads uu
		JOIN users u ON uu.user_id = u.id
		WHERE uu.day >= date('now', '-' || ? || ' days')
	`).all(days) as unknown as AdminBreakdownRow[];
}

/**
 * Row-level inputs for the identity-free team practice insights (issue #2799). Rows come
 * back ordered by id, so the last row of a (user, dataset, machine, day, workspace) group is
 * the latest upload; `user_id` is only used to count distinct uploaders and to mark the
 * viewer's own numbers. `user_id` and `machine_id` never leave the server.
 */
export interface TeamPracticeRow {
	id: number;
	user_id: number;
	dataset_id: string;
	day: string;
	workspace_id: string;
	workspace_name: string | null;
	/** Optional: rows built by callers of the published helpers from before it was added have none, and count as one machine. */
	machine_id?: string;
	practice_json: string | null;
	activity_json: string | null;
}

export function getTeamPracticeRows(startDay: string, endDay: string): TeamPracticeRow[] {
	return getDb().prepare(`
		SELECT id, user_id, dataset_id, day, workspace_id, workspace_name, machine_id, practice_json, activity_json
		FROM usage_uploads
		WHERE day >= ? AND day <= ?
		ORDER BY id
	`).all(startDay, endDay) as unknown as TeamPracticeRow[];
}

/** Stored fluency-score blobs for the given users (team fluency distribution; admin never sees more). */
export function getFluencyScoresForUsers(userIds: readonly number[]): Array<{ id: number; fluency_score_json: string | null }> {
	if (userIds.length === 0) return [];
	const placeholders = userIds.map(() => '?').join(', ');
	return getDb().prepare(`
		SELECT id, fluency_score_json FROM users WHERE id IN (${placeholders})
	`).all(...userIds) as unknown as Array<{ id: number; fluency_score_json: string | null }>;
}

/**
 * Admin-only: practice-insight rows joined to the uploader's GitHub login, for the named
 * admin practice view. Only ever rendered on `/admin` behind the server-side admin check.
 */
export interface AdminPracticeRow {
	id: number;
	user_id: number;
	dataset_id: string;
	day: string;
	workspace_id: string;
	workspace_name: string | null;
	/** Always set by getAdminPracticeRows(); optional so rows built by library callers stay valid. */
	machine_id?: string;
	practice_json: string | null;
	github_login: string;
}

export function getAdminPracticeRows(days: number): AdminPracticeRow[] {
	return getDb().prepare(`
		SELECT uu.id, uu.user_id, uu.dataset_id, uu.day, uu.workspace_id, uu.workspace_name, uu.machine_id, uu.practice_json,
		       u.github_login
		FROM usage_uploads uu
		JOIN users u ON uu.user_id = u.id
		WHERE uu.day >= date('now', '-' || ? || ' days')
		ORDER BY uu.id
	`).all(days) as unknown as AdminPracticeRow[];
}

export interface AdminUploadRow extends UploadRow {
	github_login: string;
}

export function getAllUploads(days = 30): AdminUploadRow[] {
	return getDb().prepare(`
		SELECT uu.*, u.github_login
		FROM usage_uploads uu
		JOIN users u ON uu.user_id = u.id
		WHERE uu.day >= date('now', '-' || ? || ' days')
		ORDER BY uu.day DESC, uu.model
	`).all(days) as unknown as AdminUploadRow[];
}

export function upsertUserFluencyScore(userId: number, scoreJson: string): void {
	getDb().prepare(`
		UPDATE users SET fluency_score_json = ? WHERE id = ?
	`).run(scoreJson, userId);
}

/** One stored repo AI-spend row (see the repo_ai_spend table). */
export interface RepoAiSpendRow {
	id: number;
	user_id: number;
	owner: string;
	repo: string;
	period: string;
	pr_number: number;
	window_days: number;
	sessions: number;
	interactions: number;
	tokens: number;
	estimated_cost_usd: number | null;
	copilot_credits: number | null;
	corrections: number;
	work_items: number;
	cloud_agent_credits: number | null;
	client_version: string | null;
	uploaded_at: string;
}

/** Team aggregate over the uploaders' rows for one repo+period(+PR): identity-free sums plus the uploader count. */
export interface RepoAiSpendAggregate {
	sessions: number;
	interactions: number;
	tokens: number;
	estimatedCostUsd: number;
	copilotCredits: number;
	corrections: number;
	workItems: number;
	cloudAgentCredits: number;
	uploaders: number;
}

/**
 * Store one user's ai-spend report, replacing their previous row for the same
 * (owner, repo, period, pr_number) key — idempotent, like the upload upsert.
 */
export function upsertRepoAiSpend(userId: number, owner: string, repo: string, report: AiSpendReport): void {
	getDb().prepare(`
		INSERT INTO repo_ai_spend
			(user_id, owner, repo, period, pr_number, window_days, sessions, interactions, tokens,
			 estimated_cost_usd, copilot_credits, corrections, work_items, cloud_agent_credits,
			 client_version)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(user_id, owner, repo, period, pr_number) DO UPDATE SET
			window_days         = excluded.window_days,
			sessions            = excluded.sessions,
			interactions        = excluded.interactions,
			tokens              = excluded.tokens,
			estimated_cost_usd  = excluded.estimated_cost_usd,
			copilot_credits     = excluded.copilot_credits,
			corrections         = excluded.corrections,
			work_items          = excluded.work_items,
			cloud_agent_credits = excluded.cloud_agent_credits,
			client_version      = excluded.client_version,
			uploaded_at         = datetime('now')
	`).run(
		userId,
		owner,
		repo,
		report.period,
		report.prNumber ?? 0,
		report.windowDays,
		report.sessions,
		report.interactions,
		report.tokens,
		report.estimatedCostUsd ?? null,
		report.copilotCredits ?? null,
		report.corrections ?? 0,
		report.workItems ?? 0,
		report.cloudAgentCredits ?? null,
		report.clientVersion ?? null,
	);
}

/** One repo's row in the AI-spend dashboard breakdown: team aggregate + uploader count. */
export interface RepoAiSpendBreakdownRow {
	owner: string;
	repo: string;
	uploaders: number;
	sessions: number;
	interactions: number;
	tokens: number;
	estimatedCostUsd: number;
	copilotCredits: number;
	corrections: number;
	workItems: number;
	cloudAgentCredits: number;
}

/**
 * Per-repository team aggregates for one UTC month, for the dashboard's AI-spend panel.
 * Repository labels are allowed work-context labels: team totals plus the distinct-uploader
 * count only (sharing-server/AGENTS.md) — never per-user rows.
 */
export function getRepoAiSpendBreakdown(period: string): RepoAiSpendBreakdownRow[] {
	const rows = getDb().prepare(`
		SELECT
			owner, repo,
			COUNT(DISTINCT user_id)               AS uploaders,
			COALESCE(SUM(sessions), 0)            AS sessions,
			COALESCE(SUM(interactions), 0)        AS interactions,
			COALESCE(SUM(tokens), 0)              AS tokens,
			COALESCE(SUM(estimated_cost_usd), 0)  AS estimated_cost_usd,
			COALESCE(SUM(copilot_credits), 0)     AS copilot_credits,
			COALESCE(SUM(corrections), 0)         AS corrections,
			COALESCE(SUM(work_items), 0)          AS work_items,
			COALESCE(SUM(cloud_agent_credits), 0) AS cloud_agent_credits
		FROM repo_ai_spend
		WHERE period = ? AND pr_number = 0
		GROUP BY owner, repo
		ORDER BY estimated_cost_usd DESC, tokens DESC, owner, repo
	`).all(period) as unknown as Array<{
		owner: string; repo: string; uploaders: number; sessions: number; interactions: number;
		tokens: number; estimated_cost_usd: number; copilot_credits: number; corrections: number;
		work_items: number; cloud_agent_credits: number;
	}>;
	return rows.map(r => ({
		owner: r.owner,
		repo: r.repo,
		uploaders: r.uploaders,
		sessions: r.sessions,
		interactions: r.interactions,
		tokens: r.tokens,
		estimatedCostUsd: r.estimated_cost_usd,
		copilotCredits: r.copilot_credits,
		corrections: r.corrections,
		workItems: r.work_items,
		cloudAgentCredits: r.cloud_agent_credits,
	}));
}

/** One user's own repo-level AI-spend rows for one UTC month (their own data, for the "You" share column). */
export function getRepoAiSpendForUser(userId: number, period: string): RepoAiSpendRow[] {
	return getDb().prepare(`
		SELECT * FROM repo_ai_spend
		WHERE user_id = ? AND period = ? AND pr_number = 0
		ORDER BY estimated_cost_usd DESC, tokens DESC
	`).all(userId, period) as unknown as RepoAiSpendRow[];
}

/**
 * The identity-free team aggregate for one repo in one UTC month, optionally narrowed to one PR
 * (prNumber undefined → the repo-level rows, pr_number = 0). Sums across uploaders and adds the
 * distinct-uploader count; no per-user rows leave this function (sharing-server/AGENTS.md).
 */
export function getRepoAiSpendAggregate(owner: string, repo: string, period: string, prNumber?: number): RepoAiSpendAggregate {
	const pr = prNumber ?? 0;
	const row = getDb().prepare(`
		SELECT
			COUNT(DISTINCT user_id)                          AS uploaders,
			COALESCE(SUM(sessions), 0)                       AS sessions,
			COALESCE(SUM(interactions), 0)                   AS interactions,
			COALESCE(SUM(tokens), 0)                         AS tokens,
			COALESCE(SUM(estimated_cost_usd), 0)             AS estimated_cost_usd,
			COALESCE(SUM(copilot_credits), 0)                AS copilot_credits,
			COALESCE(SUM(corrections), 0)                    AS corrections,
			COALESCE(SUM(work_items), 0)                     AS work_items,
			COALESCE(SUM(cloud_agent_credits), 0)            AS cloud_agent_credits
		FROM repo_ai_spend
		WHERE owner = ? AND repo = ? AND period = ? AND pr_number = ?
	`).get(owner, repo, period, pr) as unknown as {
		uploaders: number; sessions: number; interactions: number; tokens: number;
		estimated_cost_usd: number; copilot_credits: number; corrections: number;
		work_items: number; cloud_agent_credits: number;
	};
	return {
		sessions: row.sessions,
		interactions: row.interactions,
		tokens: row.tokens,
		estimatedCostUsd: row.estimated_cost_usd,
		copilotCredits: row.copilot_credits,
		corrections: row.corrections,
		workItems: row.work_items,
		cloudAgentCredits: row.cloud_agent_credits,
		uploaders: row.uploaders,
	};
}

export function getUserFluencyScore(userId: number): string | null {
	const row = getDb().prepare('SELECT fluency_score_json FROM users WHERE id = ?').get(userId) as unknown as { fluency_score_json: string | null } | undefined;
	return row?.fluency_score_json ?? null;
}

/** Cleanly close the database connection — call on SIGTERM to release Azure Files SMB locks. */
export function closeDb(): void {
	if (_db) {
		try { _db.close(); } catch { /* ignore */ }
		_db = undefined;
	}
}

/**
 * Per-user aggregate stats for the admin dashboard.
 * LEFT JOIN ensures users with no uploads in the period still appear (with zeros).
 * `last_upload_day` reflects their all-time last upload, not filtered to the period.
 */
export function getAdminUserSummaries(days: number): UserUsageSummary[] {
	const cutoff = new Date();
	cutoff.setUTCDate(cutoff.getUTCDate() - days);
	const cutoffStr = cutoff.toISOString().slice(0, 10);
	return getDb().prepare(`
		SELECT
			u.id                                                                       AS user_id,
			u.github_login,
			u.github_name,
			u.avatar_url,
			u.is_admin,
			COALESCE(SUM(CASE WHEN uu.day >= ? THEN uu.input_tokens  ELSE 0 END), 0)  AS total_input,
			COALESCE(SUM(CASE WHEN uu.day >= ? THEN uu.output_tokens ELSE 0 END), 0)  AS total_output,
			COALESCE(SUM(CASE WHEN uu.day >= ? THEN uu.interactions  ELSE 0 END), 0)  AS total_interactions,
			COUNT(DISTINCT CASE WHEN uu.day >= ? THEN uu.day END)                     AS days_active,
			MAX(uu.day)                                                                AS last_upload_day
		FROM users u
		LEFT JOIN usage_uploads uu ON uu.user_id = u.id
		GROUP BY u.id
		ORDER BY total_input + total_output DESC
	`).all(cutoffStr, cutoffStr, cutoffStr, cutoffStr) as unknown as UserUsageSummary[];
}

/** Daily per-user token totals for the admin trend chart. */
export function getAdminDailyTotals(days: number): AdminDailyRow[] {
	return getDb().prepare(`
		SELECT
			uu.day,
			u.github_login,
			SUM(uu.input_tokens)  AS input_tokens,
			SUM(uu.output_tokens) AS output_tokens,
			SUM(uu.interactions)  AS interactions
		FROM usage_uploads uu
		JOIN users u ON u.id = uu.user_id
		WHERE uu.day >= date('now', '-' || ? || ' days')
		GROUP BY uu.day, u.github_login
		ORDER BY uu.day, u.github_login
	`).all(days) as unknown as AdminDailyRow[];
}

// ── Team budget & weekly digest state (issue #2804, team side) ─────────────────

export type TeamBudgetKind = 'tokens' | 'cost_usd';

/** One row of the `team_budgets` table (see the additive migration in initSchema). */
export interface TeamBudgetRow {
	id: number;
	month_key: string;
	limit_kind: TeamBudgetKind;
	limit_value: number;
	warning_pct: number;
	exceeded_pct: number;
	created_by: string;
	created_at: string;
}

/** Upsert one team budget row for (monthKey, kind); returns the stored row. */
export function upsertTeamBudget(
	monthKey: string,
	kind: TeamBudgetKind,
	limitValue: number,
	warningPct: number,
	exceededPct: number,
	createdBy: string,
): TeamBudgetRow {
	getDb().prepare(`
		INSERT INTO team_budgets (month_key, limit_kind, limit_value, warning_pct, exceeded_pct, created_by)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(month_key, limit_kind) DO UPDATE SET
			limit_value  = excluded.limit_value,
			warning_pct  = excluded.warning_pct,
			exceeded_pct = excluded.exceeded_pct,
			created_by   = excluded.created_by,
			created_at   = datetime('now')
	`).run(monthKey, kind, limitValue, warningPct, exceededPct, createdBy);
	return getDb()
		.prepare('SELECT * FROM team_budgets WHERE month_key = ? AND limit_kind = ?')
		.get(monthKey, kind) as unknown as TeamBudgetRow;
}

/** Delete one team budget row; returns whether a row was actually removed. */
export function deleteTeamBudget(monthKey: string, kind: TeamBudgetKind): boolean {
	const result = getDb()
		.prepare('DELETE FROM team_budgets WHERE month_key = ? AND limit_kind = ?')
		.run(monthKey, kind);
	return result.changes > 0;
}

/** All budget rows for one UTC month (0, 1 or 2 rows). */
export function getTeamBudgets(monthKey: string): TeamBudgetRow[] {
	return getDb()
		.prepare('SELECT * FROM team_budgets WHERE month_key = ? ORDER BY limit_kind')
		.all(monthKey) as unknown as TeamBudgetRow[];
}

export interface AuditLogRow {
	id: number;
	actor: string;
	action: string;
	detail_json: string | null;
	created_at: string;
}

/**
 * Append one admin-mutation audit entry: team-budget upsert/delete, manual digest send,
 * admin-role grant/revoke. Rows are kept indefinitely (no purge) and travel with the
 * database backup; see docs/SECURITY-TESTING.md (SS-05). Never put tokens, webhook URLs
 * or peer usage data in `detail`.
 */
export function logAudit(actor: string, action: string, detail?: Record<string, unknown>): void {
	getDb().prepare('INSERT INTO audit_log (actor, action, detail_json) VALUES (?, ?, ?)')
		.run(actor, action, detail ? JSON.stringify(detail) : null);
}

/** Most recent audit entries, newest first. */
export function getRecentAuditLog(limit = 50): AuditLogRow[] {
	return getDb().prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit) as unknown as AuditLogRow[];
}

export interface DigestStateRow {
	last_sent_period: string | null;
	last_sent_at: string | null;
	last_status: string | null;
	last_error: string | null;
	last_fluency_stage: number | null;
}

/** The singleton digest_state row (all nulls before the first digest is sent). */
export function getDigestState(): DigestStateRow {
	const row = getDb().prepare(
		'SELECT last_sent_period, last_sent_at, last_status, last_error, last_fluency_stage FROM digest_state WHERE id = 1',
	).get() as unknown as DigestStateRow | undefined;
	return row ?? {
		last_sent_period: null, last_sent_at: null,
		last_status: null, last_error: null, last_fluency_stage: null,
	};
}

/** Record one digest delivery attempt (at-most-once-per-period state lives here). */
export function recordDigestSend(periodKey: string, status: 'ok' | 'error', error: string | null, fluencyStage: number | null): void {
	getDb().prepare(`
		INSERT INTO digest_state (id, last_sent_period, last_sent_at, last_status, last_error, last_fluency_stage)
		VALUES (1, ?, datetime('now'), ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			last_sent_period   = excluded.last_sent_period,
			last_sent_at       = excluded.last_sent_at,
			last_status        = excluded.last_status,
			last_error         = excluded.last_error,
			last_fluency_stage = excluded.last_fluency_stage
	`).run(periodKey, status, error, fluencyStage);
}

/** First and last UTC day (YYYY-MM-DD) of a YYYY-MM month key. */
export function monthDayRange(monthKey: string): { startDay: string; endDay: string } {
	const [year, month] = monthKey.split('-').map(Number);
	const start = new Date(Date.UTC(year, month - 1, 1));
	const end = new Date(Date.UTC(year, month, 0));
	return { startDay: start.toISOString().slice(0, 10), endDay: end.toISOString().slice(0, 10) };
}

/** Team-aggregate spend for one UTC month, from the usage_uploads rollup. */
export interface TeamMonthSpend {
	monthKey: string;
	tokens: number;
	costUsd: number;
	interactions: number;
	sessions: number;
	activeUsers: number;
}

/**
 * Team spend for one UTC month — the same aggregation the team insights use, summed over
 * all uploaders. `costUsd` is the sum of the uploaders' own cost estimates (the server has
 * no pricing table of its own; the dashboard labels these as estimates). `sessions` comes
 * from the validated activity counters. Never split per user here.
 */
export function getTeamMonthSpend(monthKey: string): TeamMonthSpend {
	const { startDay, endDay } = monthDayRange(monthKey);
	const rows = getDb().prepare(`
		SELECT user_id, input_tokens, output_tokens, interactions, estimated_cost_usd, activity_json
		FROM usage_uploads
		WHERE day >= ? AND day <= ?
	`).all(startDay, endDay) as unknown as Array<{
		user_id: number; input_tokens: number; output_tokens: number; interactions: number;
		estimated_cost_usd: number | null; activity_json: string | null;
	}>;
	let tokens = 0;
	let costUsd = 0;
	let interactions = 0;
	let sessions = 0;
	const users = new Set<number>();
	for (const row of rows) {
		tokens += row.input_tokens + row.output_tokens;
		costUsd += row.estimated_cost_usd ?? 0;
		interactions += row.interactions;
		users.add(row.user_id);
		if (row.activity_json) {
			try {
				const activity = JSON.parse(row.activity_json) as { sessions?: number };
				sessions += typeof activity.sessions === 'number' && Number.isFinite(activity.sessions) ? activity.sessions : 0;
			} catch { /* malformed stored activity: skip */ }
		}
	}
	return { monthKey, tokens, costUsd, interactions, sessions, activeUsers: users.size };
}

/** Admin-only per-member month spend joined to the login. Never exposed on member routes. */
export interface TeamMemberMonthSpend {
	user_id: number;
	github_login: string;
	tokens: number;
	costUsd: number;
	interactions: number;
}

export function getTeamMemberMonthSpend(monthKey: string): TeamMemberMonthSpend[] {
	const { startDay, endDay } = monthDayRange(monthKey);
	const rows = getDb().prepare(`
		SELECT
			uu.user_id,
			u.github_login,
			SUM(uu.input_tokens + uu.output_tokens) AS tokens,
			COALESCE(SUM(uu.estimated_cost_usd), 0) AS cost_usd,
			SUM(uu.interactions)                    AS interactions
		FROM usage_uploads uu
		JOIN users u ON uu.user_id = u.id
		WHERE uu.day >= ? AND uu.day <= ?
		GROUP BY uu.user_id
		ORDER BY tokens DESC
	`).all(startDay, endDay) as unknown as Array<{
		user_id: number; github_login: string; tokens: number; cost_usd: number; interactions: number;
	}>;
	return rows.map(r => ({
		user_id: r.user_id,
		github_login: r.github_login,
		tokens: r.tokens,
		costUsd: r.cost_usd,
		interactions: r.interactions,
	}));
}

/** Team-only daily totals (no per-user split), for the digest's day-anomaly scan. */
export interface TeamDailyTotalRow {
	day: string;
	totalTokens: number;
	interactions: number;
}

export function getTeamDailyTotals(startDay: string, endDay: string): TeamDailyTotalRow[] {
	return getDb().prepare(`
		SELECT day,
			SUM(input_tokens + output_tokens) AS totalTokens,
			SUM(interactions)                 AS interactions
		FROM usage_uploads
		WHERE day >= ? AND day <= ?
		GROUP BY day
		ORDER BY day
	`).all(startDay, endDay) as unknown as TeamDailyTotalRow[];
}
