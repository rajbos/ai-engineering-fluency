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

/**
 * Server-wide caps on GitHub identity checks per GITHUB_CHECK_RATE_WINDOW_MS, one budget per
 * path so a flood on one cannot starve the other (SS-12):
 *
 * - GITHUB_CHECK_BEARER_RATE_MAX: bearer tokens that miss the token cache (uploads, API).
 * - GITHUB_CHECK_OAUTH_RATE_MAX: OAuth sign-in callbacks (dashboard sign-in).
 *
 * Together they bound outbound GitHub calls during an unauthenticated flood from any number of
 * addresses. Cached tokens are not counted. Recently validated tokens (KNOWN_TOKEN_TTL_MS) can
 * be re-checked from their own reserve (GITHUB_CHECK_KNOWN_BEARER_RATE_MAX), so members keep
 * working while the bearer budget is exhausted; unknown tokens get 429. Malformed tokens never reach the budget (see tokenFormat.ts).
 */
export const GITHUB_CHECK_BEARER_RATE_MAX = 60;

/**
 * Reserve for re-checking known bearer tokens (KNOWN_TOKEN_TTL_MS) once the ordinary bearer
 * budget, or the client's share of it, is used up. Only tokens GitHub accepted recently can
 * spend it, so a flood of unknown tokens cannot. A re-checked token is cached for
 * TOKEN_CACHE_TTL_MS, so 60 per minute covers about 600 active members during a flood.
 */
export const GITHUB_CHECK_KNOWN_BEARER_RATE_MAX = 60;

/** Reserved sign-in share of the GitHub identity-check budget; see GITHUB_CHECK_BEARER_RATE_MAX. */
export const GITHUB_CHECK_OAUTH_RATE_MAX = 60;

/** Total GitHub identity checks per window across all paths. */
export const GITHUB_CHECK_RATE_MAX = GITHUB_CHECK_BEARER_RATE_MAX + GITHUB_CHECK_KNOWN_BEARER_RATE_MAX + GITHUB_CHECK_OAUTH_RATE_MAX;

/** Duration (ms) of the global GitHub identity-check windows. */
export const GITHUB_CHECK_RATE_WINDOW_MS = 60 * 1000; // 1 minute

/**
 * Maximum GitHub identity checks one client address may spend per GITHUB_CHECK_RATE_WINDOW_MS
 * on each path. Kept well below every global budget, so a single address can never exhaust
 * one on its own; cached tokens do not count against it.
 */
export const IP_GITHUB_CHECK_RATE_MAX = 20;

/**
 * How long (ms) a token GitHub accepted stays "known": while the bearer budget is exhausted, a
 * known token is re-checked with GitHub from a reserved budget instead of getting 429. It is
 * never accepted without that check, so this is not a period of validity. Only SHA-256 hashes
 * are stored, never tokens. A token GitHub rejects is dropped at once.
 */
export const KNOWN_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Trusted reverse-proxy hops assumed on Azure Container Apps (detected by CONTAINER_APP_NAME),
 * whose ingress is one hop. Everywhere else the default is 0: `x-forwarded-for` is written by
 * the client unless a proxy is in front, so it is trusted only when TRUSTED_PROXY_HOPS says so.
 * With hops, the client address is the entry this many places from the right, since every
 * trusted proxy appends the address it saw; use 2 behind another proxy such as Front Door.
 */
export const AZURE_CONTAINER_APPS_PROXY_HOPS = 1;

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

// ── Database / Backup ─────────────────────────────────────────────────────────

/** How often (ms) the database is backed up to Azure Files. */
export const BACKUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// ── Team budget & weekly digest webhook (issue #2804, team side) ─────────────

/**
 * Maximum request body (bytes) accepted by the admin action forms on /admin (set/clear the
 * team budget, send the digest): a few bounded fields, so 4 KB is generous headroom.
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

// ── Server-issued upload tokens (bearer auth for /api) ───────────────────────

/** Most unrevoked upload tokens one user may hold. */
export const MAX_UPLOAD_TOKENS_PER_USER = 20;

/** Longest label (characters) a user can give an upload token. */
export const MAX_UPLOAD_TOKEN_LABEL_LENGTH = 64;

/** Expiry options (days) offered on the dashboard; "never" is also allowed. */
export const UPLOAD_TOKEN_EXPIRY_CHOICES_DAYS = [30, 90, 365] as const;

/** Maximum request body (bytes) for the dashboard's token create/revoke forms. */
export const MAX_UPLOAD_TOKEN_FORM_BYTES = 4 * 1024;

/**
 * With ALLOWED_GITHUB_ORG and GITHUB_ORG_CHECK_TOKEN set, how long (ms) a confirmed
 * membership is trusted before an upload token's owner is checked with GitHub again.
 * A removed member's tokens stop working within this window.
 */
export const ORG_RECHECK_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * With ALLOWED_GITHUB_ORG set but no GITHUB_ORG_CHECK_TOKEN, the server cannot re-check
 * membership on its own (it never stores a user's GitHub token). Upload tokens are then
 * honoured only while the owner's last confirmed sign-in is younger than this; signing in
 * to the dashboard again re-confirms membership and restarts the window.
 */
export const ORG_VERIFICATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
