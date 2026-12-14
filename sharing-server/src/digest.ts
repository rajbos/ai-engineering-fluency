/**
 * Weekly team digest webhook (issue #2804, docs/specs/budgets-alerts.md §4; the payload
 * schema is documented in docs/features/WEEKLY-DIGEST.md).
 *
 * The server posts a weekly team aggregate to a configured outgoing webhook
 * (DIGEST_WEBHOOK_URL). Slack incoming webhooks (hooks.slack.com) and Microsoft Teams
 * (*.webhook.office.com) receive a markdown `text` payload; any other URL gets the JSON
 * schema. The payload is aggregate team numbers only — no prompt text and no per-member
 * rows — the data-separation contract in sharing-server/AGENTS.md applies to webhook
 * payloads exactly as it applies to HTTP responses.
 *
 * Delivery is best-effort and at most once per period (digest_state.last_sent_period):
 * up to 3 attempts with exponential backoff (1s, 5s, 25s) on 5xx / timeout / network
 * errors; 4xx responses are not retried. A scheduled check runs hourly (lifecycle.ts)
 * and sends on DIGEST_DAY_OF_WEEK; admins can trigger a manual run with
 * POST /api/admin/digest/send.
 */
import {
	getTeamBreakdownRows,
	getTeamDailyTotals,
	getFluencyScoresForUsers,
	getDigestState,
	recordDigestSend,
} from './db.js';
import { currentUtcPeriod } from './validation/aiSpendSchema.js';
import { computeTeamBudgetStatus, type TeamBudgetStatus } from './teamBudget.js';
import {
	DIGEST_DEFAULT_DAY_OF_WEEK,
	DIGEST_MAX_ATTEMPTS,
	DIGEST_RETRY_BACKOFF_MS,
	DIGEST_TIMEOUT_MS,
} from './config.js';

/** The 7 complete UTC days ending yesterday. `key` identifies the period for the once-per-period check. */
export interface DigestPeriod {
	from: string;
	to: string;
	label: string;
	key: string;
}

export interface WeeklyDigestPayload {
	type: 'weekly-digest';
	version: 1;
	scope: 'team';
	period: { from: string; to: string; label: string };
	tokens: { total: number; byEditor: Record<string, number>; byModel: Record<string, number> };
	cost: { estimatedUsd: number };
	sessions: number;
	fluencyStageDelta: { from: number | null; to: number | null };
	budget: TeamBudgetStatus | null;
	anomalies: Array<{ kind: 'day-total'; date: string; ratio: number }>;
}

export interface DigestConfig {
	/** Outgoing webhook URL, or null when the digest is disabled. */
	webhookUrl: string | null;
	/** UTC day of week (0-6) the scheduled digest is sent on. */
	dayOfWeek: number;
	/** Timeout (ms) for one delivery attempt. */
	timeoutMs: number;
}

export interface DigestSendResult {
	ok: boolean;
	attempts: number;
	status: number | null;
	error: string | null;
}

interface SendOptions {
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	/** Test hook: override the backoff schedule (defaults to DIGEST_RETRY_BACKOFF_MS). */
	backoffMs?: readonly number[];
}

function utcDay(date: Date): string {
	return date.toISOString().slice(0, 10);
}

function shiftUtcDay(day: string, days: number): string {
	const d = new Date(`${day}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return utcDay(d);
}

/** The digest period for `now`: the last 7 complete UTC days (from = today-7, to = today-1). */
export function currentDigestPeriod(now: Date = new Date()): DigestPeriod {
	const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
	const from = new Date(to);
	from.setUTCDate(from.getUTCDate() - 6);
	return { from: utcDay(from), to: utcDay(to), label: 'last 7 days', key: utcDay(from) };
}

function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

/**
 * Team day-total anomalies inside the period, mirroring detectDayAnomaly from
 * src/anomalyDetection.ts (window 30 days, min 7 baseline days, flag at >= 3x the mean).
 * The package boundary keeps us from importing that module — keep the semantics in sync.
 * Aggregate team totals only: no per-member data is involved.
 */
function detectTeamDayAnomalies(period: DigestPeriod): WeeklyDigestPayload['anomalies'] {
	const daily = getTeamDailyTotals(shiftUtcDay(period.from, -30), period.to);
	const tokensByDay = new Map(daily.map(d => [d.day, d.totalTokens]));
	const anomalies: WeeklyDigestPayload['anomalies'] = [];
	for (let day = period.from; day <= period.to; day = shiftUtcDay(day, 1)) {
		const previous = daily.filter(d => d.day < day).map(d => d.totalTokens).slice(-30);
		if (previous.length < 7) { continue; }
		const baseline = previous.reduce((s, v) => s + v, 0) / previous.length;
		if (baseline <= 0) { continue; }
		const value = tokensByDay.get(day) ?? 0;
		const ratio = value / baseline;
		if (ratio >= 3) {
			anomalies.push({ kind: 'day-total', date: day, ratio: round3(ratio) });
		}
	}
	return anomalies;
}

/**
 * Team fluency stage for the period: the rounded mean of the active uploaders' stored
 * overallStage (1-4), or null when nobody has a stored score. Aggregate histogram input
 * only — the payload never carries per-member scores.
 */
function teamFluencyStage(userIds: readonly number[]): number | null {
	const stages: number[] = [];
	for (const row of getFluencyScoresForUsers(userIds)) {
		if (!row.fluency_score_json) { continue; }
		try {
			const parsed = JSON.parse(row.fluency_score_json) as { overallStage?: unknown };
			const stage = parsed.overallStage;
			if (Number.isInteger(stage) && (stage as number) >= 1 && (stage as number) <= 4) {
				stages.push(stage as number);
			}
		} catch { /* malformed stored score: skip */ }
	}
	if (stages.length === 0) { return null; }
	const mean = stages.reduce((s, v) => s + v, 0) / stages.length;
	return Math.min(4, Math.max(1, Math.round(mean)));
}

/**
 * Builds the weekly team digest payload for `now` (default: this week). Explicit
 * allowlisted object — never a spread of database rows (sharing-server/AGENTS.md).
 * Model and editor labels appear only as team totals in `tokens.byModel` / `byEditor`,
 * which the contract allows; no logins, workspace/machine identifiers or per-member rows.
 */
export function buildTeamDigest(now: Date = new Date()): WeeklyDigestPayload {
	const period = currentDigestPeriod(now);
	const rows = getTeamBreakdownRows(period.from, period.to);

	let total = 0;
	let costUsd = 0;
	let sessions = 0;
	const byModel = new Map<string, number>();
	const byEditor = new Map<string, number>();
	const userIds = new Set<number>();
	for (const row of rows) {
		const tokens = row.input_tokens + row.output_tokens;
		total += tokens;
		costUsd += row.estimated_cost_usd ?? 0;
		userIds.add(row.user_id);
		byModel.set(row.model, (byModel.get(row.model) ?? 0) + tokens);
		const editor = (row.editor ?? '').trim() || 'VS Code';
		byEditor.set(editor, (byEditor.get(editor) ?? 0) + tokens);
		if (row.activity_json) {
			try {
				const activity = JSON.parse(row.activity_json) as { sessions?: number };
				sessions += typeof activity.sessions === 'number' && Number.isFinite(activity.sessions) ? activity.sessions : 0;
			} catch { /* malformed stored activity: skip */ }
		}
	}

	const stageTo = teamFluencyStage([...userIds]);
	const state = getDigestState();
	const stageFrom = state.last_fluency_stage ?? stageTo;

	return {
		type: 'weekly-digest',
		version: 1,
		scope: 'team',
		period: { from: period.from, to: period.to, label: period.label },
		tokens: {
			total,
			byEditor: Object.fromEntries([...byEditor.entries()].sort((a, b) => b[1] - a[1])),
			byModel: Object.fromEntries([...byModel.entries()].sort((a, b) => b[1] - a[1])),
		},
		cost: { estimatedUsd: Math.round(costUsd * 100) / 100 },
		sessions,
		fluencyStageDelta: { from: stageFrom, to: stageTo },
		budget: computeTeamBudgetStatus(currentUtcPeriod(now)).budget,
		anomalies: detectTeamDayAnomalies(period),
	};
}

/** Chat target of the markdown digest: Slack mrkdwn or Microsoft Teams markdown. */
export type DigestChatTarget = 'slack' | 'teams';

/** Longest label (in characters) the chat digest renders; longer labels are cut with an ellipsis. */
export const DIGEST_LABEL_MAX_LENGTH = 80;

/**
 * Renders a member-supplied label (model, editor, workspace, tool or MCP-server name) as
 * inert chat text (S7). Labels come from uploads, so a member could otherwise post
 * `<!channel>`, a Slack `<https://evil|Team portal>` link, a Teams `[text](url)` link or
 * formatting through the team bot. Every label that reaches the markdown digest MUST go
 * through this function.
 *
 * - Control and invisible format characters (newlines, zero-width, bidi overrides) are
 *   removed and whitespace collapsed, so a label cannot start a new line or hide text.
 * - Backticks are removed and the label is wrapped in a code span: neither Slack nor Teams
 *   renders links, auto-links, mentions or emphasis inside one.
 * - Slack: `&`, `<` and `>` are entity-escaped as Slack requires, so `<!channel>`,
 *   `<!here>`, `<!everyone>`, `<@U123>` and `<url|text>` render as literal text.
 * - Teams: `<`, `>` and `&` are dropped (no HTML tags such as `<at>` or `<a>`, no entities
 *   that decode into them), and `](` is split so `[text](url)` cannot form a link.
 *
 * Ordinary model and editor names (`gpt-4o`, `claude-opus-4-1[1m]`, `VS Code Insiders`)
 * keep their text unchanged inside the code span.
 */
export function formatDigestLabel(raw: string, target: DigestChatTarget): string {
	let label = String(raw)
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
		.replace(/`/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	if ([...label].length > DIGEST_LABEL_MAX_LENGTH) {
		label = [...label].slice(0, DIGEST_LABEL_MAX_LENGTH - 1).join('').trimEnd() + '…';
	}
	if (target === 'slack') {
		label = label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
	} else {
		label = label.replace(/[<>&]/g, '').replace(/\]\(/g, '] (');
	}
	label = label.trim();
	return label ? `\`${label}\`` : '`(unnamed)`';
}

/**
 * Markdown rendering of the digest for Slack/Teams `{"text": ...}` webhooks. Aggregate
 * numbers only. Member-supplied labels go through formatDigestLabel for `target`.
 */
export function digestMarkdown(payload: WeeklyDigestPayload, target: DigestChatTarget = 'slack'): string {
	const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
	const topModels = Object.entries(payload.tokens.byModel).slice(0, 3)
		.map(([model, tokens]) => `${formatDigestLabel(model, target)} (${payload.tokens.total ? Math.round(tokens / payload.tokens.total * 100) : 0}%)`)
		.join(', ');
	const lines = [
		`*AI Engineering Fluency — weekly team digest* (${payload.period.from} → ${payload.period.to}, ${payload.period.label})`,
		`• Tokens: ${fmt(payload.tokens.total)}${topModels ? ` — top models: ${topModels}` : ''}`,
		`• Est. cost: $${payload.cost.estimatedUsd.toFixed(2)} · Sessions: ${fmt(payload.sessions)}`,
		`• Fluency stage: ${payload.fluencyStageDelta.from ?? '—'} → ${payload.fluencyStageDelta.to ?? '—'}`,
	];
	if (payload.budget) {
		const b = payload.budget;
		const amount = b.kind === 'cost'
			? `$${b.spent.toFixed(2)} / $${b.limit.toFixed(2)}`
			: `${fmt(b.spent)} / ${fmt(b.limit)} tokens`;
		lines.push(`• Team budget (${b.monthKey}): ${amount} — ${b.pct.toFixed(1)}% used, ${b.state}`);
	}
	if (payload.anomalies.length) {
		lines.push(`• Day anomalies: ${payload.anomalies.map(a => `${a.date} at ${a.ratio}x the trailing average`).join('; ')}`);
	}
	lines.push('Aggregate team numbers only — no prompt content, no per-member data.');
	return lines.join('\n');
}

/**
 * Slack/Teams incoming webhooks accept `{"text": ...}`; every other URL gets the JSON schema.
 * The JSON schema carries labels as plain JSON string data: a generic consumer that renders
 * them into a chat or HTML surface must escape them for that surface itself.
 */
export function adaptPayloadForUrl(url: string, payload: WeeklyDigestPayload): { body: string } {
	let host = '';
	try {
		host = new URL(url).hostname;
	} catch { /* invalid URL — callers validate earlier; fall through to JSON */ }
	if (host === 'hooks.slack.com') {
		return { body: JSON.stringify({ text: digestMarkdown(payload, 'slack') }) };
	}
	if (host.endsWith('.webhook.office.com')) {
		return { body: JSON.stringify({ text: digestMarkdown(payload, 'teams') }) };
	}
	return { body: JSON.stringify(payload) };
}

/**
 * The webhook URL is a credential: a Slack or Teams incoming-webhook URL carries the token
 * that lets anyone post to the channel. Error text is logged and stored in digest_state
 * (shown to admins), and Node's fetch puts the full URL in some messages
 * (`Failed to parse URL from <url>`), so strip it, and any other URL, first (SS-16).
 */
export function redactWebhookUrl(message: string, url: string): string {
	const withoutUrl = url ? message.split(url).join('<DIGEST_WEBHOOK_URL>') : message;
	return withoutUrl.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi, '<redacted URL>');
}

/**
 * POST the digest to `url`, retrying 5xx / timeout / network errors with exponential
 * backoff (DIGEST_RETRY_BACKOFF_MS). 4xx responses fail immediately (not retried).
 * Never throws: the result carries ok/attempts/status/error.
 */
export async function sendDigest(url: string, payload: WeeklyDigestPayload, options: SendOptions = {}): Promise<DigestSendResult> {
	const fetchImpl = options.fetchImpl ?? fetch;
	const timeoutMs = options.timeoutMs ?? DIGEST_TIMEOUT_MS;
	const backoff = options.backoffMs ?? DIGEST_RETRY_BACKOFF_MS;
	const { body } = adaptPayloadForUrl(url, payload);

	let lastError: string | null = null;
	let lastStatus: number | null = null;
	for (let attempt = 1; attempt <= DIGEST_MAX_ATTEMPTS; attempt++) {
		try {
			const res = await fetchImpl(url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'User-Agent': 'ai-engineering-fluency-sharing-server/1.0',
				},
				body,
				signal: AbortSignal.timeout(timeoutMs),
			});
			lastStatus = res.status;
			if (res.ok) {
				return { ok: true, attempts: attempt, status: res.status, error: null };
			}
			if (res.status < 500) {
				// 4xx: the payload or URL is wrong — retrying would not help.
				return { ok: false, attempts: attempt, status: res.status, error: `Webhook returned HTTP ${res.status} (not retried).` };
			}
			lastError = `HTTP ${res.status}`;
		} catch (err) {
			lastStatus = null;
			lastError = redactWebhookUrl(err instanceof Error ? err.message : String(err), url);
		}
		if (attempt < DIGEST_MAX_ATTEMPTS) {
			await new Promise(resolve => setTimeout(resolve, backoff[attempt - 1] ?? backoff[backoff.length - 1]));
		}
	}
	return { ok: false, attempts: DIGEST_MAX_ATTEMPTS, status: lastStatus, error: lastError };
}

/** Reads the digest webhook configuration from the environment. */
export function getDigestConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DigestConfig {
	const rawUrl = (env.DIGEST_WEBHOOK_URL ?? '').trim();
	let webhookUrl: string | null = null;
	if (rawUrl) {
		try {
			const parsed = new URL(rawUrl);
			if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
				webhookUrl = rawUrl;
			}
		} catch { /* invalid URL: treat as not configured */ }
	}
	const dowRaw = Number.parseInt(env.DIGEST_DAY_OF_WEEK ?? '', 10);
	const dayOfWeek = Number.isInteger(dowRaw) && dowRaw >= 0 && dowRaw <= 6 ? dowRaw : DIGEST_DEFAULT_DAY_OF_WEEK;
	const timeoutRaw = Number.parseInt(env.DIGEST_TIMEOUT_MS ?? '', 10);
	const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 1_000 && timeoutRaw <= 60_000 ? timeoutRaw : DIGEST_TIMEOUT_MS;
	return { webhookUrl, dayOfWeek, timeoutMs };
}

export type ScheduledDigestResult =
	| { sent: boolean; reason: 'not-configured' | 'not-scheduled-day' | 'already-sent' | 'sent' | 'failed'; period?: DigestPeriod; result?: DigestSendResult };

/**
 * Scheduled digest check: sends when a webhook is configured, today (UTC) is the
 * configured day of week, and this period was not sent yet. At most once per period.
 */
export async function maybeSendScheduledDigest(
	now: Date = new Date(),
	options: SendOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<ScheduledDigestResult> {
	const config = getDigestConfigFromEnv(options.env);
	if (!config.webhookUrl) { return { sent: false, reason: 'not-configured' }; }
	if (now.getUTCDay() !== config.dayOfWeek) { return { sent: false, reason: 'not-scheduled-day' }; }
	const period = currentDigestPeriod(now);
	if (getDigestState().last_sent_period === period.key) { return { sent: false, reason: 'already-sent', period }; }
	const payload = buildTeamDigest(now);
	const result = await sendDigest(config.webhookUrl, payload, {
		fetchImpl: options.fetchImpl,
		timeoutMs: config.timeoutMs,
		backoffMs: options.backoffMs,
	});
	recordDigestSend(period.key, result.ok ? 'ok' : 'error', result.error, payload.fluencyStageDelta.to);
	console.log(`[digest] Weekly team digest for ${period.from}..${period.to}: ${result.ok ? `sent after ${result.attempts} attempt(s)` : `failed: ${result.error}`}`);
	return { sent: result.ok, reason: result.ok ? 'sent' : 'failed', period, result };
}

/**
 * Manual digest run (POST /api/admin/digest/send): sends regardless of the configured
 * day of week, and still records the period so the scheduled check does not resend.
 */
export async function runDigestNow(
	now: Date = new Date(),
	options: SendOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<DigestSendResult & { period: DigestPeriod | null }> {
	const config = getDigestConfigFromEnv(options.env);
	if (!config.webhookUrl) {
		return { ok: false, attempts: 0, status: null, error: 'DIGEST_WEBHOOK_URL is not configured on this server.', period: null };
	}
	const period = currentDigestPeriod(now);
	const payload = buildTeamDigest(now);
	const result = await sendDigest(config.webhookUrl, payload, {
		fetchImpl: options.fetchImpl,
		timeoutMs: config.timeoutMs,
		backoffMs: options.backoffMs,
	});
	recordDigestSend(period.key, result.ok ? 'ok' : 'error', result.error, payload.fluencyStageDelta.to);
	console.log(`[digest] Manual weekly team digest for ${period.from}..${period.to}: ${result.ok ? `sent after ${result.attempts} attempt(s)` : `failed: ${result.error}`}`);
	return { ...result, period };
}
