/**
 * Storage for published Wrapped reviews (table `wrapped_shares`).
 *
 * A share belongs to the member who published it and is reachable by anyone who has its id,
 * so the id is 128 random bits and never derived from the user or the period. Lookups by id
 * return only the public payload and the image: never the owner.
 */
import { randomBytes } from 'node:crypto';
import { getDb } from './db.js';
import { PUBLIC_SHARE_CACHE_ENTRIES, PUBLIC_SHARE_CACHE_TTL_MS, WRAPPED_SHARE_PURGE_INTERVAL_MS } from './config.js';
import type { WrappedSharePayload } from './validation/wrappedShareSchema.js';

export const SHARE_ID_RE = /^[A-Za-z0-9_-]{22}$/;

export interface PublicShare {
	payload: WrappedSharePayload;
	hasImage: boolean;
	updatedAt: string;
}

export interface OwnShare {
	id: string;
	periodKey: string;
	updatedAt: string;
	expiresAt: string;
}

interface Cached {
	share: PublicShare | null;
	cachedAt: number;
}

/** Recently viewed shares (and recently missed ids), so repeat views do not reach the database. */
const cache = new Map<string, Cached>();

function remember(id: string, share: PublicShare | null, now: number): void {
	cache.delete(id);
	if (cache.size >= PUBLIC_SHARE_CACHE_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) { cache.delete(oldest); }
	}
	cache.set(id, { share, cachedAt: now });
}

export function clearWrappedShareCache(): void {
	cache.clear();
}

/** Creates or replaces the member's share for a period. The link id is kept when one exists. */
export function upsertWrappedShare(userId: number, periodKey: string, payload: WrappedSharePayload, image: Buffer | null, ttlDays: number, now: Date = new Date()): OwnShare {
	const db = getDb();
	const existing = db.prepare('SELECT id FROM wrapped_shares WHERE user_id = ? AND period_key = ?').get(userId, periodKey) as { id: string } | undefined;
	const id = existing?.id ?? randomBytes(16).toString('base64url');
	const updatedAt = now.toISOString();
	const expiresAt = new Date(now.getTime() + ttlDays * 86_400_000).toISOString();
	db.prepare(`
		INSERT INTO wrapped_shares (id, user_id, period_key, payload_json, image, created_at, updated_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(user_id, period_key) DO UPDATE SET
			payload_json = excluded.payload_json, image = excluded.image, updated_at = excluded.updated_at, expires_at = excluded.expires_at
	`).run(id, userId, periodKey, JSON.stringify(payload), image, updatedAt, updatedAt, expiresAt);
	cache.delete(id);
	return { id, periodKey, updatedAt, expiresAt };
}

/** The public view of a share, or null when the id is unknown or the share has expired. */
export function getPublicWrappedShare(id: string, now: Date = new Date()): PublicShare | null {
	const cached = cache.get(id);
	if (cached && now.getTime() - cached.cachedAt < PUBLIC_SHARE_CACHE_TTL_MS) { return cached.share; }
	const row = getDb().prepare('SELECT payload_json, image IS NOT NULL AS has_image, updated_at FROM wrapped_shares WHERE id = ? AND expires_at > ?')
		.get(id, now.toISOString()) as { payload_json: string; has_image: number; updated_at: string } | undefined;
	const share = row ? { payload: JSON.parse(row.payload_json) as WrappedSharePayload, hasImage: row.has_image === 1, updatedAt: row.updated_at } : null;
	remember(id, share, now.getTime());
	return share;
}

/** The summary image of a live share, or null. */
export function getWrappedShareImage(id: string, now: Date = new Date()): Buffer | null {
	const row = getDb().prepare('SELECT image FROM wrapped_shares WHERE id = ? AND expires_at > ?').get(id, now.toISOString()) as { image: Uint8Array | null } | undefined;
	return row?.image ? Buffer.from(row.image) : null;
}

export function listWrappedSharesForUser(userId: number, now: Date = new Date()): OwnShare[] {
	const rows = getDb().prepare('SELECT id, period_key, updated_at, expires_at FROM wrapped_shares WHERE user_id = ? AND expires_at > ? ORDER BY updated_at DESC')
		.all(userId, now.toISOString()) as Array<{ id: string; period_key: string; updated_at: string; expires_at: string }>;
	return rows.map(row => ({ id: row.id, periodKey: row.period_key, updatedAt: row.updated_at, expiresAt: row.expires_at }));
}

/** Deletes a share when it belongs to `userId`. Someone else's id and an unknown id look the same. */
export function deleteWrappedShare(userId: number, id: string): boolean {
	const result = getDb().prepare('DELETE FROM wrapped_shares WHERE id = ? AND user_id = ?').run(id, userId);
	cache.delete(id);
	return Number(result.changes) > 0;
}

/** Removes expired shares; returns how many went. */
export function purgeExpiredWrappedShares(now: Date = new Date()): number {
	const result = getDb().prepare('DELETE FROM wrapped_shares WHERE expires_at <= ?').run(now.toISOString());
	if (Number(result.changes) > 0) { cache.clear(); }
	return Number(result.changes);
}

export interface PurgeScheduleDeps {
	purge: () => number;
	log: Pick<Console, 'log' | 'error'>;
}

/**
 * Deletes expired shares now and then every `intervalMs`, so they do not wait for the next
 * publish to go (on a quiet server that could be never). Returns a function that stops it.
 * A failed purge is logged, never thrown: it must not take the server down. The timer is
 * unref'd, so it does not keep the process alive on its own.
 */
export function scheduleWrappedSharePurge(
	intervalMs: number = WRAPPED_SHARE_PURGE_INTERVAL_MS,
	deps: PurgeScheduleDeps = { purge: () => purgeExpiredWrappedShares(), log: console },
): () => void {
	const run = (): void => {
		try {
			const removed = deps.purge();
			if (removed > 0) { deps.log.log(`[wrapped] Removed ${removed} expired shared Wrapped review(s)`); }
		} catch (err) {
			deps.log.error('[wrapped] Removing expired shared Wrapped reviews failed:', err);
		}
	};
	run();
	if (intervalMs <= 0) { return () => {}; }
	const timer = setInterval(run, intervalMs);
	timer.unref();
	return () => clearInterval(timer);
}
