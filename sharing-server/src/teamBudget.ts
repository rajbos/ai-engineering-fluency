/**
 * Team budget on the sharing server (issue #2804, team side — docs/specs/budgets-alerts.md §3).
 *
 * An admin sets an advisory monthly team budget (tokens or USD) through
 * `PUT /api/team/budget`; every authenticated member sees the same team-aggregate status
 * via `GET /api/team/budget` and the /team dashboard card; per-member proximity is
 * admin-only (`GET /api/admin/budget/members`, the /admin page), per the data-separation
 * contract in sharing-server/AGENTS.md. The budget is never enforced and never uploaded
 * from clients — GitHub's native Copilot spend budgets remain the enforced ceiling.
 *
 * The server package cannot import the shared ../../src modules (tsconfig rootDir is src/
 * and the published npm package ships only lib/), so the state semantics are mirrored
 * from src/budgets.ts here — keep the two in sync: thresholds default to 80/100 with
 * warning clamped to exceeded, pct = spent/limit*100 rounded to one decimal,
 * state is exceeded >= exceededPct, else warning >= warningPct, else ok; when both
 * kinds are set the higher pct wins (cost wins ties).
 */
import {
	getTeamBudgets,
	getTeamMonthSpend,
	getTeamMemberMonthSpend,
	upsertTeamBudget,
	deleteTeamBudget,
	logAudit,
	type TeamBudgetKind,
	type TeamBudgetRow,
} from './db.js';
import { PERIOD_RE, currentUtcPeriod } from './validation/aiSpendSchema.js';
import { MAX_ESTIMATED_COST_USD, MAX_TOKEN_VALUE } from './config.js';

export const DEFAULT_WARNING_THRESHOLD_PCT = 80;
export const DEFAULT_EXCEEDED_THRESHOLD_PCT = 100;

export type BudgetState = 'ok' | 'warning' | 'exceeded';

/** Member-safe status shape — mirrors the local BudgetStatus in src/budgets.ts. */
export interface TeamBudgetStatus {
	kind: 'tokens' | 'cost';
	/** Display unit: 'tokens' or 'USD'. */
	unit: 'tokens' | 'USD';
	/** The configured limit (tokens or USD), always > 0. */
	limit: number;
	/** Team spend so far this month, in the same unit as `limit`. */
	spent: number;
	/** spent / limit * 100, rounded to one decimal. */
	pct: number;
	state: BudgetState;
	warningThresholdPct: number;
	exceededThresholdPct: number;
	period: 'month';
	/** UTC month key of the budget window, YYYY-MM. */
	monthKey: string;
}

/** Admin-only per-member proximity to the active team budget. */
export interface TeamBudgetMemberProximity {
	userId: number;
	login: string;
	spent: number;
	pct: number;
}

/** Maps a spent percentage to a state — same semantics as budgetStateForPct in src/budgets.ts. */
export function budgetStateForPct(pct: number, warningThresholdPct: number, exceededThresholdPct: number): BudgetState {
	if (pct >= exceededThresholdPct) { return 'exceeded'; }
	if (pct >= warningThresholdPct) { return 'warning'; }
	return 'ok';
}

/** Resolves the effective thresholds, applying the 80/100 defaults (mirrors src/budgets.ts). */
export function resolveThresholds(warningPct?: number, exceededPct?: number): { warningThresholdPct: number; exceededThresholdPct: number } {
	const warning = Number.isFinite(warningPct) && (warningPct ?? 0) > 0 ? warningPct! : DEFAULT_WARNING_THRESHOLD_PCT;
	const exceeded = Number.isFinite(exceededPct) && (exceededPct ?? 0) > 0 ? exceededPct! : DEFAULT_EXCEEDED_THRESHOLD_PCT;
	// Keep the ordering sane even for a misconfigured pair: warning never above exceeded.
	return {
		warningThresholdPct: Math.min(warning, exceeded),
		exceededThresholdPct: exceeded,
	};
}

/** Validated PUT /api/team/budget body. */
export interface TeamBudgetPayload {
	/** UTC month the budget applies to; defaults to the current month. */
	monthKey?: string;
	kind: TeamBudgetKind;
	limit: number;
	warningPct?: number;
	exceededPct?: number;
}

/**
 * Validates a PUT /api/team/budget body against a closed allowlist
 * (monthKey, kind, limit, warningPct, exceededPct) — anything else is rejected.
 */
export function validateTeamBudgetPayload(body: unknown): { ok: true; value: TeamBudgetPayload } | { ok: false; error: string } {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		return { ok: false, error: 'Body must be a JSON object.' };
	}
	const b = body as Record<string, unknown>;
	for (const key of Object.keys(b)) {
		if (!['monthKey', 'kind', 'limit', 'warningPct', 'exceededPct'].includes(key)) {
			return { ok: false, error: `"${key}" is not an accepted field` };
		}
	}
	if (b.kind !== 'tokens' && b.kind !== 'cost_usd') {
		return { ok: false, error: '"kind" must be "tokens" or "cost_usd".' };
	}
	const kind = b.kind as TeamBudgetKind;
	if (typeof b.limit !== 'number' || !Number.isFinite(b.limit) || b.limit <= 0) {
		return { ok: false, error: '"limit" must be a positive number.' };
	}
	const maxLimit = kind === 'tokens' ? MAX_TOKEN_VALUE : MAX_ESTIMATED_COST_USD;
	if (b.limit > maxLimit) {
		return { ok: false, error: `"limit" must be at most ${maxLimit} for kind "${kind}".` };
	}
	if (b.monthKey !== undefined && (typeof b.monthKey !== 'string' || !PERIOD_RE.test(b.monthKey))) {
		return { ok: false, error: '"monthKey" must be a YYYY-MM string (UTC month, e.g. "2026-11").' };
	}
	for (const field of ['warningPct', 'exceededPct'] as const) {
		const value = b[field];
		if (value === undefined || value === null) { continue; }
		if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100) {
			return { ok: false, error: `"${field}" must be a number in (0, 100].` };
		}
	}
	const value: TeamBudgetPayload = { kind, limit: b.limit };
	if (typeof b.monthKey === 'string') { value.monthKey = b.monthKey; }
	if (typeof b.warningPct === 'number') { value.warningPct = b.warningPct; }
	if (typeof b.exceededPct === 'number') { value.exceededPct = b.exceededPct; }
	return { ok: true, value };
}

function round1(n: number): number {
	return Math.round(n * 10) / 10;
}

function statusForRow(row: TeamBudgetRow, spent: number): TeamBudgetStatus {
	const thresholds = resolveThresholds(row.warning_pct, row.exceeded_pct);
	const pct = row.limit_value > 0 ? round1((spent / row.limit_value) * 100) : 0;
	return {
		kind: row.limit_kind === 'cost_usd' ? 'cost' : 'tokens',
		unit: row.limit_kind === 'cost_usd' ? 'USD' : 'tokens',
		limit: row.limit_value,
		spent,
		pct,
		state: budgetStateForPct(pct, thresholds.warningThresholdPct, thresholds.exceededThresholdPct),
		warningThresholdPct: thresholds.warningThresholdPct,
		exceededThresholdPct: thresholds.exceededThresholdPct,
		period: 'month',
		monthKey: row.month_key,
	};
}

/**
 * The active team budget status for one UTC month (default: current), or null when no
 * budget is set. Team-aggregate only — safe for every member. When both a token and a
 * cost budget are set, the one with the higher pct is reported (cost wins ties).
 */
export function computeTeamBudgetStatus(monthKey: string = currentUtcPeriod()): { monthKey: string; budget: TeamBudgetStatus | null } {
	const rows = getTeamBudgets(monthKey);
	if (rows.length === 0) { return { monthKey, budget: null }; }
	const spend = getTeamMonthSpend(monthKey);
	const candidates = rows.map(row => statusForRow(row, row.limit_kind === 'cost_usd' ? spend.costUsd : spend.tokens));
	candidates.sort((a, b) => (b.pct - a.pct) || (a.kind === 'cost' ? -1 : 1));
	return { monthKey, budget: candidates[0] };
}

/**
 * Admin-only per-member proximity to the active team budget for one UTC month, sorted by
 * pct desc. Returns named logins — only ever called from server-side admin-guarded routes
 * and the /admin page (sharing-server/AGENTS.md: named administrator detail stays on
 * separate admin-only routes).
 */
export function computeAdminBudgetMembers(monthKey: string = currentUtcPeriod()): {
	monthKey: string;
	budget: TeamBudgetStatus | null;
	members: TeamBudgetMemberProximity[];
} {
	const { budget } = computeTeamBudgetStatus(monthKey);
	if (!budget) { return { monthKey, budget: null, members: [] }; }
	const memberSpend = getTeamMemberMonthSpend(monthKey);
	const members = memberSpend.map(m => {
		const spent = budget.kind === 'cost' ? m.costUsd : m.tokens;
		return {
			userId: m.user_id,
			login: m.github_login,
			spent,
			pct: budget.limit > 0 ? round1((spent / budget.limit) * 100) : 0,
		};
	}).sort((a, b) => b.pct - a.pct || a.login.localeCompare(b.login));
	return { monthKey, budget, members };
}

/** Admin action: upsert a budget row and write the audit-log entry. Returns the new active status. */
export function setTeamBudget(actorLogin: string, payload: TeamBudgetPayload): { monthKey: string; budget: TeamBudgetStatus | null } {
	const monthKey = payload.monthKey ?? currentUtcPeriod();
	const thresholds = resolveThresholds(payload.warningPct, payload.exceededPct);
	upsertTeamBudget(monthKey, payload.kind, payload.limit, thresholds.warningThresholdPct, thresholds.exceededThresholdPct, actorLogin);
	logAudit(actorLogin, 'team-budget.upsert', {
		monthKey, kind: payload.kind, limit: payload.limit,
		warningPct: thresholds.warningThresholdPct, exceededPct: thresholds.exceededThresholdPct,
	});
	return computeTeamBudgetStatus(monthKey);
}

/** Admin action: clear one budget row (kind) for a month and write the audit-log entry. */
export function clearTeamBudget(actorLogin: string, monthKey: string, kind: TeamBudgetKind): boolean {
	const removed = deleteTeamBudget(monthKey, kind);
	logAudit(actorLogin, 'team-budget.delete', { monthKey, kind, removed });
	return removed;
}
