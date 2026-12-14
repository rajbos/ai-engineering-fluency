import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireBearerAuth, checkUploadRateLimit, type AuthVariables } from '../auth.js';
import { upsertUpload, deleteUploadsForDays, getUploadsForUser, getUserById, getDb, logAudit, upsertUserFluencyScore, upsertRepoAiSpend, getRepoAiSpendAggregate, type UploadEntry } from '../db.js';
import { MAX_ENTRIES_PER_UPLOAD, MAX_UPLOAD_BODY_BYTES, MAX_FLUENCY_SCORE_BODY_BYTES, MAX_AI_SPEND_BODY_BYTES, MAX_ADMIN_ACTION_BODY_BYTES } from '../config.js';
import { validateEntry } from '../validation/uploadSchema.js';
import { validateAiSpendReport, PERIOD_RE, currentUtcPeriod } from '../validation/aiSpendSchema.js';
import { getTeamInsights, parseTeamDays } from '../teamInsights.js';
import { computeTeamBudgetStatus, computeAdminBudgetMembers, validateTeamBudgetPayload, setTeamBudget, clearTeamBudget } from '../teamBudget.js';
import { runDigestNow } from '../digest.js';

// Fluency score payload limits
const MAX_FLUENCY_LABEL_LENGTH = 128;
const MAX_FLUENCY_CATEGORIES = 100;
const MAX_FLUENCY_CATEGORY_NAME_LENGTH = 128;
const MAX_FLUENCY_ICON_LENGTH = 64;
const MAX_FLUENCY_TIPS_PER_CATEGORY = 20;
const MAX_FLUENCY_TIP_LENGTH = 512;
const MAX_FLUENCY_SCORE_JSON_BYTES = 100_000; // 100 KB

export const api = new Hono<{ Variables: AuthVariables }>();

// Every API response is personalized (or an error about the caller's request), so none may
// be stored by a shared proxy or the browser. Registered before any route so it also covers
// auth rejections, body-limit 413s, validation errors and handlers that return early.
api.use('*', async (c, next) => {
	c.header('Cache-Control', 'private, no-store');
	await next();
});

/**
 * Reject bodies over `maxSize` with 413 before they are buffered or parsed. Runs ahead of
 * auth so an oversized request costs neither a GitHub token check nor a full read: a
 * Content-Length over the limit is refused outright, and a chunked body is cut off as
 * soon as it crosses the limit.
 */
function limitBody(maxSize: number): MiddlewareHandler {
	return bodyLimit({
		maxSize,
		onError: (c) => c.json({ error: `Request body too large (max ${maxSize} bytes).` }, 413),
	});
}

// GET /health — no auth required (mounted at root level, not here)

/** POST /api/upload — Upload daily rollup data (one or more entries). */
api.post('/upload', limitBody(MAX_UPLOAD_BODY_BYTES), requireBearerAuth, async (c) => {
	const user = c.get('user');

	if (!checkUploadRateLimit(user.id)) {
		return c.json({ error: 'Rate limit exceeded — max 100 uploads per hour.' }, 429);
	}

	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: 'Invalid JSON body.' }, 400);
	}

	if (!Array.isArray(body)) {
		return c.json({ error: 'Body must be a JSON array of upload entries.' }, 400);
	}

	if (body.length === 0) {
		return c.json({ uploaded: 0 });
	}

	if (body.length > MAX_ENTRIES_PER_UPLOAD) {
		return c.json({ error: `Too many entries (max ${MAX_ENTRIES_PER_UPLOAD}).` }, 400);
	}

	let uploaded = 0;
	const errors: string[] = [];

	// Validate all entries first before touching the DB
	const validEntries: UploadEntry[] = [];
	for (let i = 0; i < body.length; i++) {
		const validationError = validateEntry(body[i]);
		if (validationError) {
			errors.push(`Entry ${i}: ${validationError}`);
		} else {
			validEntries.push(body[i] as UploadEntry);
		}
	}

	if (validEntries.length > 0) {
		// Group by dataset_id so we can delete-then-insert per dataset atomically
		const byDataset = new Map<string, UploadEntry[]>();
		for (const entry of validEntries) {
			const dsId = entry.datasetId ?? 'default';
			if (!byDataset.has(dsId)) byDataset.set(dsId, []);
			byDataset.get(dsId)!.push(entry);
		}

		for (const [datasetId, entries] of byDataset) {
			// Collect the unique days being uploaded for this dataset
			const days = [...new Set(entries.map(e => e.day))];
			try {
				// Run delete + insert in a single transaction so there's never a gap
				getDb().exec('BEGIN');
				deleteUploadsForDays(user.id, datasetId, days);
				for (const entry of entries) {
					upsertUpload(user.id, entry);
					uploaded++;
				}
				getDb().exec('COMMIT');
			} catch (err) {
				getDb().exec('ROLLBACK');
				// Log the database error; the client only learns that this dataset failed.
				console.error(`[api/upload] Storing dataset for user ${user.id} failed:`, err);
				errors.push(`Dataset "${datasetId}": could not be stored.`);
			}
		}
	}

	return c.json({ uploaded, ...(errors.length > 0 ? { errors } : {}) });
});

/** GET /api/me — Return the authenticated user's GitHub profile info. */
api.get('/me', requireBearerAuth, (c) => {
	const user = c.get('user');
	c.header('Cache-Control', 'private, no-store');
	return c.json({
		githubId: user.github_id,
		login: user.github_login,
		name: user.github_name,
		avatarUrl: user.avatar_url,
		createdAt: user.created_at,
	});
});

/** GET /api/data?days=30 — Return the authenticated user's own upload data. */
api.get('/data', requireBearerAuth, (c) => {
	const user = c.get('user');
	c.header('Cache-Control', 'private, no-store');
	const daysRaw = c.req.query('days');
	const days = clampDays(daysRaw);
	const data = getUploadsForUser(user.id, days);
	return c.json(data);
});

/** GET /api/team-insights?days=30 — Anonymous team totals with authenticated self context. */
api.get('/team-insights', requireBearerAuth, (c) => {
	c.header('Cache-Control', 'private, no-store');
	return c.json(getTeamInsights(c.get('user').id, parseTeamDays(c.req.query('days'))));
});

/**
 * POST /api/fluency-score — Store the extension's locally-computed fluency score.
 * Body: { overallStage, overallLabel, categories, computedAt }
 * This is the authoritative score: the server dashboard uses it directly instead of
 * re-computing from aggregated upload blobs.
 */
api.post('/fluency-score', limitBody(MAX_FLUENCY_SCORE_BODY_BYTES), requireBearerAuth, async (c) => {
	const user = c.get('user');

	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: 'Invalid JSON body.' }, 400);
	}

	const validationError = validateFluencyScore(body);
	if (validationError) {
		return c.json({ error: validationError }, 400);
	}

	const scoreJson = JSON.stringify(body);
	upsertUserFluencyScore(user.id, scoreJson);
	return c.json({ ok: true });
});

// ── Repo AI-spend (GitHub Action reports; docs/specs/pr-ai-cost-action.md) ──────

/** GitHub owner/repo name slug: alphanumerics, `-`, `_`, `.`, no leading `.`/`-`. */
const REPO_SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

function validRepoSlug(value: string): boolean {
	return REPO_SLUG.test(value) && !value.endsWith('.') && !value.endsWith('-');
}

/**
 * POST /api/repos/:owner/:repo/ai-spend — store one user's repo-level AI-spend aggregate
 * (optionally keyed to one PR). Bearer-authenticated like /api/upload; the uploader identity
 * comes from the token, never the body. Only allowlisted aggregate fields are accepted
 * (validation/aiSpendSchema.ts) — no per-user rows, session detail, paths or prompt text.
 *
 * Trust model (docs/sharing-server/TEAM-DATA-SCOPE.md#repo-ai-spend): any authenticated team
 * member may report for any valid owner/repo slug — verifying repo access would need extra
 * GitHub scopes and was deliberately ruled out. Rows are per-uploader, upserted idempotently
 * per (user, repo, period, pr), rate-limited, and never exposed per user on member surfaces.
 */
api.post('/repos/:owner/:repo/ai-spend', limitBody(MAX_AI_SPEND_BODY_BYTES), requireBearerAuth, async (c) => {
	const user = c.get('user');
	const { owner, repo } = c.req.param();
	if (!validRepoSlug(owner) || !validRepoSlug(repo)) {
		return c.json({ error: 'Invalid owner or repo name.' }, 400);
	}
	if (!checkUploadRateLimit(user.id)) {
		return c.json({ error: 'Rate limit exceeded — max 100 uploads per hour.' }, 429);
	}

	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: 'Invalid JSON body.' }, 400);
	}

	const validationError = validateAiSpendReport(body);
	if (validationError) {
		return c.json({ error: validationError }, 400);
	}

	try {
		upsertRepoAiSpend(user.id, owner, repo, body as Parameters<typeof upsertRepoAiSpend>[3]);
	} catch (err) {
		console.error(`[api/ai-spend] Storing report for user ${user.id} failed:`, err);
		return c.json({ error: 'Could not store report.' }, 500);
	}

	c.header('Cache-Control', 'private, no-store');
	return c.json({ ok: true });
});

/**
 * GET /api/repos/:owner/:repo/ai-spend?period=YYYY-MM[&pr=N] — the identity-free team
 * aggregate for one repo in one UTC month (or one PR's reported spend), per the team
 * projection in sharing-server/AGENTS.md: sums across uploaders plus the uploader count,
 * never per-user rows.
 */
api.get('/repos/:owner/:repo/ai-spend', requireBearerAuth, (c) => {
	const { owner, repo } = c.req.param();
	if (!validRepoSlug(owner) || !validRepoSlug(repo)) {
		return c.json({ error: 'Invalid owner or repo name.' }, 400);
	}
	const period = c.req.query('period') ?? currentUtcPeriod();
	if (!PERIOD_RE.test(period)) {
		return c.json({ error: '"period" must be a YYYY-MM string.' }, 400);
	}
	const prRaw = c.req.query('pr');
	let prNumber: number | undefined;
	if (prRaw !== undefined) {
		prNumber = Number.parseInt(prRaw, 10);
		if (!Number.isInteger(prNumber) || prNumber < 1) {
			return c.json({ error: '"pr" must be a positive integer.' }, 400);
		}
	}

	c.header('Cache-Control', 'private, no-store');
	return c.json({
		owner,
		repo,
		period,
		...(prNumber !== undefined ? { prNumber } : {}),
		aggregate: getRepoAiSpendAggregate(owner, repo, period, prNumber),
	});
});

// ── Team budget (issue #2804, team side — docs/specs/budgets-alerts.md §3) ────

/**
 * Server-side admin gate for the admin-only API routes: non-admins get 403, never the data.
 * Re-reads is_admin from the database rather than trusting the bearer-token cache's copy of
 * the user row, so a demoted admin loses access at once (as on the cookie-authenticated
 * /admin page) instead of keeping it until the cached token expires.
 */
function adminOnly(c: Context<{ Variables: AuthVariables }>): Response | null {
	// Upload tokens are upload-scoped: they never authorize admin actions, even an admin's.
	if (c.get('authKind') === 'upload-token') {
		return c.json({ error: 'Forbidden — admin access required.' }, 403);
	}
	const user = getUserById(c.get('user').id);
	if (user?.is_admin !== 1) {
		return c.json({ error: 'Forbidden — admin access required.' }, 403);
	}
	return null;
}

function parseMonthKey(c: Context<{ Variables: AuthVariables }>): { monthKey: string } | { error: Response } {
	const monthKey = c.req.query('monthKey') ?? currentUtcPeriod();
	if (!PERIOD_RE.test(monthKey)) {
		return { error: c.json({ error: '"monthKey" must be a YYYY-MM string (UTC month, e.g. "2026-11").' }, 400) };
	}
	return { monthKey };
}

/**
 * GET /api/team/budget?monthKey=YYYY-MM — the team-aggregate budget status for one UTC
 * month (default: current). Team-level numbers are part of the team projection, so any
 * authenticated member may read this (sharing-server/AGENTS.md). `budget` is null when
 * no budget is set.
 */
api.get('/team/budget', requireBearerAuth, (c) => {
	c.header('Cache-Control', 'private, no-store');
	const parsed = parseMonthKey(c);
	if ('error' in parsed) { return parsed.error; }
	return c.json(computeTeamBudgetStatus(parsed.monthKey));
});

/**
 * PUT /api/team/budget — admin-only upsert of the advisory monthly team budget.
 * Body: { monthKey?, kind: 'tokens'|'cost_usd', limit, warningPct?, exceededPct? }.
 * Upserts the row and writes an audit-log entry. Never enforced — GitHub's native
 * Copilot spend budgets remain the real ceiling.
 */
api.put('/team/budget', limitBody(MAX_ADMIN_ACTION_BODY_BYTES), requireBearerAuth, async (c) => {
	const denied = adminOnly(c);
	if (denied) { return denied; }
	const user = c.get('user');
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: 'Invalid JSON body.' }, 400);
	}
	const parsed = validateTeamBudgetPayload(body);
	if (!parsed.ok) { return c.json({ error: parsed.error }, 400); }
	const result = setTeamBudget(user.github_login, parsed.value);
	c.header('Cache-Control', 'private, no-store');
	return c.json(result);
});

/** DELETE /api/team/budget?kind=tokens|cost_usd[&monthKey=YYYY-MM] — admin-only clear + audit-log entry. */
api.delete('/team/budget', requireBearerAuth, (c) => {
	const denied = adminOnly(c);
	if (denied) { return denied; }
	const user = c.get('user');
	const kind = c.req.query('kind');
	if (kind !== 'tokens' && kind !== 'cost_usd') {
		return c.json({ error: '"kind" must be "tokens" or "cost_usd".' }, 400);
	}
	const parsed = parseMonthKey(c);
	if ('error' in parsed) { return parsed.error; }
	clearTeamBudget(user.github_login, parsed.monthKey, kind);
	c.header('Cache-Control', 'private, no-store');
	return c.json(computeTeamBudgetStatus(parsed.monthKey));
});

/**
 * GET /api/admin/budget/members?monthKey=YYYY-MM — admin-only per-member proximity to the
 * active team budget: { userId, login, spent, pct } sorted by pct desc. Named
 * administrator detail: never exposed on /team, /api/team-insights or any other member
 * surface (sharing-server/AGENTS.md).
 */
api.get('/admin/budget/members', requireBearerAuth, (c) => {
	const denied = adminOnly(c);
	if (denied) { return denied; }
	const parsed = parseMonthKey(c);
	if ('error' in parsed) { return parsed.error; }
	c.header('Cache-Control', 'private, no-store');
	return c.json(computeAdminBudgetMembers(parsed.monthKey));
});

/**
 * POST /api/admin/digest/send — admin-only manual weekly digest run (issue #2804 §4).
 * Sends the team aggregate to the configured DIGEST_WEBHOOK_URL; 502 when the webhook is
 * not configured or all retry attempts failed.
 */
api.post('/admin/digest/send', limitBody(MAX_ADMIN_ACTION_BODY_BYTES), requireBearerAuth, async (c) => {
	const denied = adminOnly(c);
	if (denied) { return denied; }
	const user = c.get('user');
	const result = await runDigestNow();
	// Audit the attempt, not just successes. No webhook URL or error text: the error can
	// echo server configuration, and the audit log must never hold secrets.
	logAudit(user.github_login, 'digest.manual-send', {
		period: result.period?.key ?? null,
		ok: result.ok,
		attempts: result.attempts,
		status: result.status,
	});
	c.header('Cache-Control', 'private, no-store');
	return c.json({ actor: user.github_login, ...result }, result.ok ? 200 : 502);
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function clampDays(raw: string | undefined): number {
	const n = parseInt(raw ?? '30', 10);
	if (!Number.isFinite(n)) return 30;
	return Math.min(Math.max(n, 1), 90);
}

/**
 * Validates the fluency score payload.
 * Returns null if the body is valid, or an error message string describing
 * the first validation failure found.
 */
function validateFluencyScore(body: unknown): string | null {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		return 'Body must be a JSON object.';
	}

	const b = body as Record<string, unknown>;

	if (!Number.isInteger(b.overallStage) || (b.overallStage as number) < 1 || (b.overallStage as number) > 4) {
		return '"overallStage" must be an integer between 1 and 4.';
	}
	if (!Array.isArray(b.categories)) {
		return '"categories" must be an array.';
	}
	if (b.categories.length > MAX_FLUENCY_CATEGORIES) {
		return `"categories" too long (max ${MAX_FLUENCY_CATEGORIES} items).`;
	}
	if (b.overallLabel !== undefined && b.overallLabel !== null) {
		if (typeof b.overallLabel !== 'string') {
			return '"overallLabel" must be a string.';
		}
		if (b.overallLabel.length > MAX_FLUENCY_LABEL_LENGTH) {
			return `"overallLabel" too long (max ${MAX_FLUENCY_LABEL_LENGTH}).`;
		}
	}
	if (b.computedAt !== undefined && b.computedAt !== null) {
		if (typeof b.computedAt !== 'string') {
			return '"computedAt" must be a string.';
		}
		if (b.computedAt.length > 64) {
			return '"computedAt" too long (max 64 chars).';
		}
	}
	for (let i = 0; i < b.categories.length; i++) {
		const catErr = validateFluencyCategory(b.categories[i], i);
		if (catErr) {
			return catErr;
		}
	}

	if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_FLUENCY_SCORE_JSON_BYTES) {
		return `Fluency score payload too large (max ${MAX_FLUENCY_SCORE_JSON_BYTES} bytes).`;
	}

	return null;
}

function validateFluencyCategory(cat: unknown, index: number): string | null {
	if (typeof cat !== 'object' || cat === null || Array.isArray(cat)) {
		return `categories[${index}] must be an object`;
	}
	const c = cat as Record<string, unknown>;
	if (typeof c.category !== 'string' || c.category.length === 0) {
		return `categories[${index}].category must be a non-empty string`;
	}
	if (c.category.length > MAX_FLUENCY_CATEGORY_NAME_LENGTH) {
		return `categories[${index}].category too long (max ${MAX_FLUENCY_CATEGORY_NAME_LENGTH})`;
	}
	if (typeof c.icon !== 'string') {
		return `categories[${index}].icon must be a string`;
	}
	if (c.icon.length > MAX_FLUENCY_ICON_LENGTH) {
		return `categories[${index}].icon too long (max ${MAX_FLUENCY_ICON_LENGTH})`;
	}
	if (!Number.isInteger(c.stage) || (c.stage as number) < 1 || (c.stage as number) > 4) {
		return `categories[${index}].stage must be an integer between 1 and 4`;
	}
	if (!Array.isArray(c.tips)) {
		return `categories[${index}].tips must be an array`;
	}
	if (c.tips.length > MAX_FLUENCY_TIPS_PER_CATEGORY) {
		return `categories[${index}].tips too long (max ${MAX_FLUENCY_TIPS_PER_CATEGORY} items)`;
	}
	for (let j = 0; j < c.tips.length; j++) {
		if (typeof c.tips[j] !== 'string') {
			return `categories[${index}].tips[${j}] must be a string`;
		}
		if ((c.tips[j] as string).length > MAX_FLUENCY_TIP_LENGTH) {
			return `categories[${index}].tips[${j}] too long (max ${MAX_FLUENCY_TIP_LENGTH})`;
		}
	}
	return null;
}
