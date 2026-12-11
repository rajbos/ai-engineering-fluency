import { serve } from '@hono/node-server';
import type { Hono } from 'hono';
import { getDb, closeDb, restoreFromBackup, backupToAzureFiles, syncAdminLogins } from './db.js';
import { BACKUP_INTERVAL_MS, DIGEST_CHECK_INTERVAL_MS } from './config.js';
import { getDigestConfigFromEnv, maybeSendScheduledDigest } from './digest.js';
import { scheduleWrappedSharePurge } from './wrappedShares.js';
import { assertSessionSecretConfigured } from './session.js';

export interface StartServerOptions {
	/** Port to listen on. Defaults to `PORT` env var, then 3000. */
	port?: number;
	/** Interval between Azure Files backups in ms. Defaults to `BACKUP_INTERVAL_MS`. Set to 0 to disable. */
	backupIntervalMs?: number;
	/**
	 * Interval between purges of expired shared Wrapped reviews in ms. They are also purged once at
	 * startup and on every publish. Defaults to `WRAPPED_SHARE_PURGE_INTERVAL_MS`; 0 keeps only the
	 * startup purge.
	 */
	wrappedSharePurgeIntervalMs?: number;
	/** Extra work to run after the database is initialised but before listening. */
	onReady?: () => void | Promise<void>;
}

/** Open the database, retrying with backoff — Azure Files restore can lag behind container start. */
export async function initDbWithRetry(maxAttempts = 20): Promise<void> {
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			getDb();
			console.log(`[db] Initialised successfully (attempt ${attempt})`);
			return;
		} catch (err) {
			if (attempt < maxAttempts) {
				const delay = Math.min(attempt * 5_000, 30_000);
				console.warn(`[db] Init attempt ${attempt}/${maxAttempts} failed: ${err}. Retrying in ${delay}ms…`);
				await new Promise(r => setTimeout(r, delay));
			} else {
				console.error('[db] All init attempts exhausted:', err);
				throw err;
			}
		}
	}
}

/**
 * Restore the backup, retrying a failed copy with backoff. During a rollout the previous
 * replica may still hold the backup file while it writes its shutdown backup, so a first
 * failure is often transient. If every attempt fails, the server starts on an empty database
 * with backups refused (see `restoreFromBackup` in db.ts), so the good backup survives.
 */
export async function restoreFromBackupWithRetry(maxAttempts = 5, baseDelayMs = 2_000): Promise<boolean> {
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		if (restoreFromBackup()) {
			return true;
		}
		if (attempt < maxAttempts) {
			const delay = Math.min(attempt * baseDelayMs, 10_000);
			console.warn(`[db] Restore attempt ${attempt}/${maxAttempts} failed. Retrying in ${delay}ms…`);
			await new Promise(r => setTimeout(r, delay));
		}
	}
	console.error('[db] All restore attempts failed: starting with an empty database and backups disabled.');
	return false;
}

/**
 * Back up the DB to Azure Files then close cleanly on SIGTERM/SIGINT.
 *
 * Idempotent: as a library this may be called both by a downstream app and by
 * `startServer`, and registering twice would double-run the backup on shutdown and
 * leak listeners (`MaxListenersExceededWarning`) across multiple servers in a test run.
 */
let shutdownHandlersRegistered = false;

export function registerShutdownHandlers(): void {
	if (shutdownHandlersRegistered) {
		return;
	}
	shutdownHandlersRegistered = true;

	function shutdown(signal: string): void {
		console.log(`Received ${signal}, backing up database and exiting...`);
		backupToAzureFiles();
		closeDb();
		process.exit(0);
	}
	process.on('SIGTERM', () => shutdown('SIGTERM'));
	process.on('SIGINT',  () => shutdown('SIGINT'));
}

/**
 * Boot the full server lifecycle: restore backup, open the database, register shutdown
 * handlers and start listening. Downstream servers call this with their own composed app.
 */
export async function startServer(app: Hono, options: StartServerOptions = {}): Promise<void> {
	// Fail fast, before touching the database or listening, on an unusable production secret.
	assertSessionSecretConfigured();

	const port = options.port ?? parseInt(process.env.PORT ?? '3000', 10);

	registerShutdownHandlers();

	// Restore database from Azure Files backup before opening SQLite.
	// SQLite runs on local container disk (/tmp/db) to avoid Azure Files SMB
	// locking issues. Azure Files is used only as a backup/restore store.
	await restoreFromBackupWithRetry();
	await initDbWithRetry();
	syncAdminLogins();

	const backupIntervalMs = options.backupIntervalMs ?? BACKUP_INTERVAL_MS;
	if (backupIntervalMs > 0) {
		// Periodic backup in case of unexpected SIGKILL.
		setInterval(() => backupToAzureFiles(), backupIntervalMs).unref();
	}

	// Expired shared Wrapped reviews: once now, then periodically, not only when someone publishes.
	scheduleWrappedSharePurge(options.wrappedSharePurgeIntervalMs);

	await options.onReady?.();

	// Weekly team digest webhook (issue #2804): hourly check that sends at most once per
	// period on the configured UTC day of week. Disabled when DIGEST_WEBHOOK_URL is unset,
	// so an unconfigured server never makes outbound requests.
	const digestConfig = getDigestConfigFromEnv();
	if (digestConfig.webhookUrl) {
		setInterval(() => {
			maybeSendScheduledDigest().catch((err) => console.error('[digest] Scheduled digest run failed:', err));
		}, DIGEST_CHECK_INTERVAL_MS).unref();
		console.log(`  Weekly team digest webhook configured (UTC day of week ${digestConfig.dayOfWeek})`);
	}

	const org = process.env.ALLOWED_GITHUB_ORG;
	const adminLogins = process.env.ADMIN_GITHUB_LOGINS;
	serve({ fetch: app.fetch, port }, (info) => {
		console.log(`Token Tracker sharing server listening on port ${info.port}`);
		if (org) {
			console.log(`  Access restricted to members of GitHub org: ${org}`);
		} else {
			console.log('  Access: open to any GitHub user (set ALLOWED_GITHUB_ORG to restrict)');
		}
		if (adminLogins) {
			console.log(`  Admin logins (ADMIN_GITHUB_LOGINS): ${adminLogins}`);
		}
	});
}
