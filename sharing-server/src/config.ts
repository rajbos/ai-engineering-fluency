/**
 * Centralized configuration constants for the sharing server.
 * Centralizes rate limits, cache TTLs, and other tunable parameters
 * so they can be adjusted in one place for deployment flexibility.
 */

// ── Auth / Token Cache ────────────────────────────────────────────────────────

/** How long (ms) a successfully validated GitHub token is cached. */
export const TOKEN_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/** How long (ms) an invalid/rejected token is cached (negative cache). */
export const NEGATIVE_CACHE_TTL_MS = 60 * 1000; // 1 minute

/**
 * Maximum number of entries in each in-memory auth/rate-limit map
 * (token cache, negative cache, upload rate map, IP rate map).
 * Caps memory growth when an attacker rotates tokens or spoofed IPs;
 * oldest entries are evicted first once the cap is reached.
 */
export const AUTH_MAP_MAX_ENTRIES = 10_000;

/** How often (ms) expired entries are swept from the auth/rate-limit maps. */
export const AUTH_MAP_SWEEP_INTERVAL_MS = 60 * 1000; // 1 minute

// ── Rate Limits ───────────────────────────────────────────────────────────────

/** Maximum upload requests allowed per user per UPLOAD_RATE_WINDOW_MS. */
export const UPLOAD_RATE_MAX = 100;

/** Duration (ms) of the per-user upload rate limit window. */
export const UPLOAD_RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour

/** Maximum requests allowed per IP per IP_RATE_WINDOW_MS (pre-auth). */
export const IP_RATE_MAX = 200;

/** Duration (ms) of the per-IP rate limit window. */
export const IP_RATE_WINDOW_MS = 60 * 1000; // 1 minute

// ── Session / OAuth ───────────────────────────────────────────────────────────

/** How long (seconds) a session cookie remains valid. */
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7 days

/** Max age (seconds) for the OAuth state CSRF cookie. */
export const OAUTH_STATE_MAX_AGE_SECONDS = 300; // 5 minutes

// ── API Validation ────────────────────────────────────────────────────────────

/** Maximum field lengths for upload entry string fields. */
export const MAX_STRING_LENGTHS = {
	model: 128,
	workspaceId: 256,
	workspaceName: 256,
	machineId: 256,
	machineName: 256,
	datasetId: 128,
	editor: 100,
	clientVersion: 64,
	activityKey: 128,
} as const;

/** Maximum JSON payload size (bytes) for the optional `activity` object per entry. */
export const MAX_ACTIVITY_JSON_BYTES = 20_000; // 20 KB per entry

/** Maximum number of named tools / MCP servers accepted in one entry's `activity`. */
export const MAX_ACTIVITY_NAMED_KEYS = 50;

/** Maximum allowed value for any `activity` count (sessions, tool calls, mode counts). */
export const MAX_ACTIVITY_COUNT = 10_000_000;

/** Maximum JSON payload size (bytes) for the optional `practice` object per entry. */
export const MAX_PRACTICE_JSON_BYTES = 8_000; // 8 KB per entry

/** Maximum number of skill candidates accepted in one entry's `practice.skillCandidates`. */
export const MAX_PRACTICE_SKILL_CANDIDATES = 10;

/** Exact length of a skill-candidate id in `practice.skillCandidates` (lowercase hex). */
export const PRACTICE_SKILL_CANDIDATE_ID_LENGTH = 16;

/** Maximum accepted `estimatedCostUsd` per entry. */
export const MAX_ESTIMATED_COST_USD = 1_000_000;

/** Maximum allowed value for token counts per upload entry. */
export const MAX_TOKEN_VALUE = 2_000_000_000; // 2B tokens — large agent sessions can exceed 100M in one day

/** Maximum number of entries allowed in a single upload request. */
export const MAX_ENTRIES_PER_UPLOAD = 500;

/**
 * Upper bound (bytes) on the raw JSON of one upload entry: up to 10 KB of
 * `fluencyMetrics` (MAX_FLUENCY_METRICS_JSON_BYTES in validation/uploadSchema.ts, kept as a
 * literal here to avoid an import cycle), up to MAX_ACTIVITY_JSON_BYTES of `activity`, up
 * to MAX_PRACTICE_JSON_BYTES of `practice`, and 12 KB for the string fields above, numbers
 * and key names. The string budget covers the worst case of control characters, which
 * JSON-escape to 6 bytes each (~1,450 chars × 6).
 * Raise this when an entry gains another bounded field; requestLimits.test.ts checks it.
 */
export const MAX_UPLOAD_ENTRY_BYTES = 10_000 + MAX_ACTIVITY_JSON_BYTES + MAX_PRACTICE_JSON_BYTES + 12 * 1024; // 50,288 bytes

/**
 * Maximum request body (bytes) accepted by POST /api/upload, enforced before the body
 * is read into memory or parsed. Sized so a full batch of the largest valid entries
 * still fits; anything bigger would fail the per-entry checks anyway.
 */
export const MAX_UPLOAD_BODY_BYTES = MAX_ENTRIES_PER_UPLOAD * MAX_UPLOAD_ENTRY_BYTES; // 21,144,000 bytes (~20.2 MiB)

/**
 * Maximum request body (bytes) accepted by POST /api/fluency-score. The stored score
 * is capped at 100 KB after re-serialization; the raw body gets headroom for whitespace.
 */
export const MAX_FLUENCY_SCORE_BODY_BYTES = 256 * 1024;

/**
 * Maximum request body (bytes) accepted by POST /api/repos/:owner/:repo/ai-spend. The payload
 * is a closed allowlist of a dozen bounded fields (see validation/aiSpendSchema.ts), so 64 KB
 * is generous headroom for JSON escaping of the string fields.
 */
export const MAX_AI_SPEND_BODY_BYTES = 64 * 1024;

// ── Public Wrapped shares ─────────────────────────────────────────────────────

/**
 * Whether members may publish a Wrapped review to an anonymous link (`/w/<id>`). Off unless
 * `WRAPPED_SHARING_ENABLED=true`: it is the only route that serves data without signing in,
 * so an operator has to choose it. Read per request so a test can toggle it.
 */
export function wrappedSharingEnabled(): boolean {
	return process.env.WRAPPED_SHARING_ENABLED === 'true';
}

/** Days a published Wrapped stays reachable (`WRAPPED_SHARE_TTL_DAYS`, 1-3650, default 365). */
export function wrappedShareTtlDays(): number {
	const days = Number.parseInt(process.env.WRAPPED_SHARE_TTL_DAYS ?? '', 10);
	return Number.isInteger(days) && days >= 1 && days <= 3650 ? days : 365;
}

/** Largest summary image (decoded PNG bytes) accepted with a Wrapped share. */
export const MAX_WRAPPED_IMAGE_BYTES = 2 * 1024 * 1024;

/** Largest pixel size accepted for the summary image; the extension's card is 1080 x 1350. */
export const MAX_WRAPPED_IMAGE_WIDTH = 2400;
export const MAX_WRAPPED_IMAGE_HEIGHT = 3000;

/** Maximum request body (bytes) for POST /api/wrapped-shares: the base64 image plus the small payload. */
export const MAX_WRAPPED_SHARE_BODY_BYTES = Math.ceil(MAX_WRAPPED_IMAGE_BYTES * 4 / 3) + 64 * 1024;

/** Anonymous requests one IP may make to the public Wrapped routes per PUBLIC_RATE_WINDOW_MS. */
export const PUBLIC_IP_RATE_MAX = 60;

/**
 * Anonymous requests all clients together may make to the public Wrapped routes per
 * PUBLIC_RATE_WINDOW_MS. Bounds the work a flood can cause even when it rotates or spoofs
 * client addresses, so the authenticated routes sharing this process stay responsive.
 */
export const PUBLIC_GLOBAL_RATE_MAX = 1200;

/** Duration (ms) of the public rate-limit windows. */
export const PUBLIC_RATE_WINDOW_MS = 60 * 1000;

/** Seconds a browser or CDN may cache a public Wrapped page or image. */
export const PUBLIC_CACHE_MAX_AGE_SECONDS = 300;

/** How often (ms) expired Wrapped shares are deleted, besides once at startup and on every publish. */
export const WRAPPED_SHARE_PURGE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

/** Published shares kept in memory so repeat views skip the database, and for how long (ms). */
export const PUBLIC_SHARE_CACHE_ENTRIES = 200;
export const PUBLIC_SHARE_CACHE_TTL_MS = 60 * 1000;

// ── Database / Backup ─────────────────────────────────────────────────────────

/** How often (ms) the database is backed up to Azure Files. */
export const BACKUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// ── Team budget & weekly digest webhook (issue #2804, team side) ─────────────

/**
 * Maximum request body (bytes) accepted by the small admin JSON endpoints
 * (PUT/DELETE /api/team/budget, POST /api/admin/digest/send): a closed allowlist of a
 * few bounded fields, so 4 KB is generous headroom.
 */
export const MAX_ADMIN_ACTION_BODY_BYTES = 4 * 1024;

/** How often (ms) the scheduled weekly-digest check runs. */
export const DIGEST_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

/** Default UTC day of week the weekly digest is sent on (1 = Monday). */
export const DIGEST_DEFAULT_DAY_OF_WEEK = 1;

/** Default timeout (ms) for one webhook delivery attempt. */
export const DIGEST_TIMEOUT_MS = 10_000;

/** Delivery attempts per digest: 1 initial try + 2 retries. */
export const DIGEST_MAX_ATTEMPTS = 3;

/** Backoff (ms) between attempts on 5xx / timeout / network errors. */
export const DIGEST_RETRY_BACKOFF_MS = [1_000, 5_000, 25_000] as const;
