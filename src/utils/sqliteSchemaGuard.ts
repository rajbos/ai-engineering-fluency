/**
 * PA-01 (docs/SECURITY-TESTING.md): never evaluate a view defined in another tool's database.
 *
 * The readers query fixed table names (`sessions`, `messages`, `cursorDiskKV`, ...). A crafted
 * store can define one of those names as a view instead, for example
 * `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT ... FROM c`, which never
 * finishes. sql.js runs synchronously, so that query hangs the extension host, CLI or desktop
 * app for good, and `PRAGMA trusted_schema = OFF` does not stop it (the view calls no functions).
 * None of the stores we read define views, so a reader only ever needs base tables.
 *
 * - sql.js always works on an in-memory copy of the file, so {@link openSqlJsDatabase} drops
 *   every view from that copy as it opens it; a reader that queries a dropped name then gets
 *   "no such table", which every reader already treats as "no data". The other tool's file is
 *   never written.
 * - The copy-free `node:sqlite` read-only connection cannot drop anything, so
 *   {@link SCHEMA_HAS_VIEW_SQL} lets it detect a view and fall back to sql.js instead.
 */
import type initSqlJs from 'sql.js';

type SqlJsStatic = initSqlJs.SqlJsStatic;
type SqlDatabase = initSqlJs.Database;

/** Returns a row when the schema defines at least one view. */
export const SCHEMA_HAS_VIEW_SQL = "SELECT 1 FROM sqlite_master WHERE type = 'view' LIMIT 1";

/** Names of the views in a sql.js database; empty when the schema cannot be read at all. */
function listViews(db: SqlDatabase): string[] {
	try {
		const result = db.exec("SELECT name FROM sqlite_master WHERE type = 'view'");
		return result.length > 0 ? result[0].values.map(row => String(row[0])) : [];
	} catch {
		// An unreadable schema fails every query on this db too, so no view can run.
		return [];
	}
}

/** Drops the named views from an in-memory sql.js database. */
function dropViews(db: SqlDatabase, names: string[]): void {
	for (const name of names) {
		db.exec(`DROP VIEW IF EXISTS "${name.replace(/"/g, '""')}"`);
	}
}

function closeQuietly(db: SqlDatabase): void {
	try { db.close(); } catch { /* ignore */ }
}

/**
 * Opens `buffer` as an in-memory sql.js database with every view dropped. Throws (after closing
 * the database) when a view cannot be dropped, so the caller treats the file as unreadable
 * rather than querying a schema that still holds one.
 *
 * sql.js keeps `buffer` as the backing store of its in-memory file, so a `DROP VIEW` would write
 * into the caller's array, which sqliteWal may cache and serve again. A database with views is
 * therefore reopened from a private copy before they are dropped; one without (every real store)
 * costs no copy.
 */
export function openSqlJsDatabase(SQL: SqlJsStatic, buffer: Uint8Array): SqlDatabase {
	const db = new SQL.Database(buffer);
	const views = listViews(db);
	if (views.length === 0) { return db; }
	closeQuietly(db);
	const copy = new SQL.Database(Uint8Array.from(buffer));
	try {
		dropViews(copy, views);
	} catch (err) {
		closeQuietly(copy);
		throw err;
	}
	return copy;
}
