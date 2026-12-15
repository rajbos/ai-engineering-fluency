/**
 * Server-issued, revocable upload tokens: the bearer credential the VS Code extension, the
 * CLI, the desktop app and the GitHub Action send to `/api`.
 *
 * A token is `aef_` followed by 256 random bits (base64url). It is shown to its owner once,
 * when created on the dashboard; only its SHA-256 is stored, so a copy of the database (or a
 * backup) does not hand out working credentials. A token belongs to exactly one user, is
 * resolved only through its hash, and stops working when revoked, when it expires, or when
 * its owner no longer passes the ALLOWED_GITHUB_ORG check (see auth.ts).
 *
 * The prefix makes the token recognisable in logs and pastes, and lets secret scanning be
 * taught its shape later.
 */
import { createHash, randomBytes } from 'crypto';
import { getDb } from './db.js';
import {
	MAX_UPLOAD_TOKENS_PER_USER,
	MAX_UPLOAD_TOKEN_LABEL_LENGTH,
	UPLOAD_TOKEN_EXPIRY_CHOICES_DAYS,
} from './config.js';

/** Every server-issued upload token starts with this. */
export const UPLOAD_TOKEN_PREFIX = 'aef_';

/** `aef_` + 43 base64url characters (32 random bytes). */
const UPLOAD_TOKEN_PATTERN = /^aef_[A-Za-z0-9_-]{43}$/;

/** What the dashboard lists for a token: never the token or its hash. */
export interface UploadTokenSummary {
	id: number;
	label: string;
	/** `aef_` plus the first four random characters, so the owner can tell tokens apart. */
	hint: string;
	createdAt: string;
	lastUsedAt: string | null;
	expiresAt: string | null;
	/** True once `expiresAt` has passed; expired tokens are listed until revoked. */
	expired: boolean;
}

interface UploadTokenRow {
	id: number;
	label: string;
	token_hint: string;
	created_at: string;
	last_used_at: string | null;
	expires_at: string | null;
	expired: number;
}

/** A fresh token: the prefix plus 256 bits from the OS CSPRNG. */
export function generateUploadToken(): string {
	return UPLOAD_TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

/** The value stored and looked up: hex SHA-256 of the whole token. High-entropy input, so no salt or slow hash is needed. */
export function hashUploadToken(token: string): string {
	return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Whether `token` has the exact shape of a server-issued upload token. */
export function isUploadTokenFormat(token: string): boolean {
	return UPLOAD_TOKEN_PATTERN.test(token);
}

/** Validation for a token label typed on the dashboard; returns an error message or null. */
export function validateUploadTokenLabel(label: string): string | null {
	if (label.length === 0) return 'Give the token a name, such as "work laptop".';
	if (label.length > MAX_UPLOAD_TOKEN_LABEL_LENGTH) return `The name is too long (max ${MAX_UPLOAD_TOKEN_LABEL_LENGTH} characters).`;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f]/.test(label)) return 'The name may not contain control characters.';
	return null;
}

/** Parses the expiry choice from the dashboard form: a number of days, or null for no expiry. */
export function parseUploadTokenExpiry(raw: string | undefined): { days: number | null } | { error: string } {
	const value = (raw ?? '').trim();
	if (value === '' || value === 'never') return { days: null };
	const days = Number(value);
	if (!(UPLOAD_TOKEN_EXPIRY_CHOICES_DAYS as readonly number[]).includes(days)) {
		return { error: 'Choose one of the listed expiry options.' };
	}
	return { days };
}

/** Active (not revoked) tokens a user holds, expired ones included: the per-user cap counts these. */
export function countUploadTokens(userId: number): number {
	const row = getDb().prepare('SELECT COUNT(*) AS n FROM upload_tokens WHERE user_id = ? AND revoked_at IS NULL')
		.get(userId) as unknown as { n: number };
	return Number(row.n);
}

/**
 * Creates a token for `userId`. Returns the token itself (to show once) and its row id, or an
 * error when the user already holds the maximum number of tokens. The caller authenticates
 * the user; nothing here takes a user id from request input.
 */
export function createUploadToken(
	userId: number,
	label: string,
	expiresInDays: number | null,
): { token: string; id: number; expiresAt: string | null } | { error: string } {
	if (countUploadTokens(userId) >= MAX_UPLOAD_TOKENS_PER_USER) {
		return { error: `You already have ${MAX_UPLOAD_TOKENS_PER_USER} upload tokens. Revoke one you no longer use first.` };
	}
	const token = generateUploadToken();
	const hint = token.slice(0, UPLOAD_TOKEN_PREFIX.length + 4);
	const db = getDb();
	const result = expiresInDays === null
		? db.prepare('INSERT INTO upload_tokens (user_id, token_hash, token_hint, label) VALUES (?, ?, ?, ?)')
			.run(userId, hashUploadToken(token), hint, label)
		: db.prepare(`INSERT INTO upload_tokens (user_id, token_hash, token_hint, label, expires_at)
			VALUES (?, ?, ?, ?, datetime('now', ?))`)
			.run(userId, hashUploadToken(token), hint, label, `+${expiresInDays} days`);
	const id = Number(result.lastInsertRowid);
	const { expires_at } = db.prepare('SELECT expires_at FROM upload_tokens WHERE id = ?').get(id) as unknown as { expires_at: string | null };
	return { token, id, expiresAt: expires_at };
}

/** The user's unrevoked tokens, newest first. */
export function listUploadTokens(userId: number): UploadTokenSummary[] {
	const rows = getDb().prepare(`
		SELECT id, label, token_hint, created_at, last_used_at, expires_at,
		       (expires_at IS NOT NULL AND expires_at <= datetime('now')) AS expired
		FROM upload_tokens
		WHERE user_id = ? AND revoked_at IS NULL
		ORDER BY id DESC
	`).all(userId) as unknown as UploadTokenRow[];
	return rows.map((r) => ({
		id: r.id,
		label: r.label,
		hint: r.token_hint,
		createdAt: r.created_at,
		lastUsedAt: r.last_used_at,
		expiresAt: r.expires_at,
		expired: r.expired === 1,
	}));
}

/**
 * Revokes one of `userId`'s tokens. Scoped by owner in SQL, so one user can never revoke
 * (or learn about) another's token. Returns the revoked token's label, or null when there
 * was no such unrevoked token for this user.
 */
export function revokeUploadToken(userId: number, tokenId: number): { label: string } | null {
	const db = getDb();
	const row = db.prepare('SELECT label FROM upload_tokens WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
		.get(tokenId, userId) as unknown as { label: string } | undefined;
	if (!row) return null;
	db.prepare("UPDATE upload_tokens SET revoked_at = datetime('now') WHERE id = ? AND user_id = ?").run(tokenId, userId);
	return { label: row.label };
}

/** Revokes every token a user holds (e.g. after they lose org membership). Returns how many. */
export function revokeAllUploadTokens(userId: number): number {
	const result = getDb().prepare("UPDATE upload_tokens SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL")
		.run(userId);
	return Number(result.changes);
}

/**
 * Looks a presented token up by its hash. Returns the owning user id and token id when the
 * token exists, is not revoked and has not expired; otherwise undefined. Membership and
 * account checks are the caller's (auth.ts).
 */
export function findActiveUploadToken(token: string): { tokenId: number; userId: number } | undefined {
	if (!isUploadTokenFormat(token)) return undefined;
	const row = getDb().prepare(`
		SELECT id, user_id FROM upload_tokens
		WHERE token_hash = ? AND revoked_at IS NULL
		  AND (expires_at IS NULL OR expires_at > datetime('now'))
	`).get(hashUploadToken(token)) as unknown as { id: number; user_id: number } | undefined;
	return row ? { tokenId: row.id, userId: row.user_id } : undefined;
}

/** Records a successful use, at most once a minute per token so uploads do not write on every call. */
export function touchUploadToken(tokenId: number): void {
	getDb().prepare(`
		UPDATE upload_tokens SET last_used_at = datetime('now')
		WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= datetime('now', '-60 seconds'))
	`).run(tokenId);
}

/** Records that the user's ALLOWED_GITHUB_ORG membership was just confirmed with GitHub. */
export function markOrgVerified(userId: number): void {
	getDb().prepare("UPDATE users SET org_verified_at = datetime('now') WHERE id = ?").run(userId);
}

/** Whether a stored `datetime('now')` value is within `maxAgeMs` of `now`. Null or unparsable is not fresh. */
export function isRecentUtcDatetime(value: string | null | undefined, maxAgeMs: number, now: number = Date.now()): boolean {
	if (!value) return false;
	const at = Date.parse(`${value.replace(' ', 'T')}Z`);
	return Number.isFinite(at) && now - at <= maxAgeMs && at <= now + 60_000;
}
