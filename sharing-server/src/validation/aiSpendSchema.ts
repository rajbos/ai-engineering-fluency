/**
 * Validation for POST /api/repos/:owner/:repo/ai-spend (the GitHub Action's repo AI-spend
 * report — see docs/specs/pr-ai-cost-action.md).
 *
 * The contract is a closed allowlist of repo-level aggregate fields only: numbers, a UTC month
 * period, an optional PR number and short strings. No per-user rows, no session detail, no
 * paths, no prompt text — anything outside the allowlist is rejected, mirroring how
 * uploadSchema.ts rejects unknown `activity` fields.
 */
import { MAX_ESTIMATED_COST_USD, MAX_TOKEN_VALUE } from '../config.js';

/** The validated shape of one ai-spend report. */
export interface AiSpendReport {
	/** UTC calendar month the report covers, `YYYY-MM`. */
	period: string;
	/** Pull request the report is attributed to; absent/0 means the repo-level rollup. */
	prNumber?: number;
	windowDays: number;
	sessions: number;
	interactions: number;
	tokens: number;
	estimatedCostUsd?: number;
	copilotCredits?: number;
	corrections?: number;
	workItems?: number;
	cloudAgentCredits?: number;
	generatedAt?: string;
	clientVersion?: string;
}

/** Maximum accepted value for the count fields (sessions, interactions, corrections, workItems). */
export const MAX_AI_SPEND_COUNT = 10_000_000;

/** Maximum accepted PR number. */
export const MAX_PR_NUMBER = 100_000_000;

/** A UTC calendar month period, `YYYY-MM` with a real month. Shared by the API route and the dashboard page. */
export const PERIOD_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/;

/** The current UTC calendar month as a `YYYY-MM` period. */
export function currentUtcPeriod(now: Date = new Date()): string {
	return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** The `YYYY-MM` period `months` away from `period` (negative = earlier). */
export function shiftPeriod(period: string, months: number): string {
	const [year, month] = period.split('-').map(Number);
	const date = new Date(Date.UTC(year, month - 1 + months, 1));
	return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** The closed set of accepted top-level fields. */
const ACCEPTED_FIELDS = [
	'period', 'prNumber', 'windowDays', 'sessions', 'interactions', 'tokens',
	'estimatedCostUsd', 'copilotCredits', 'corrections', 'workItems', 'cloudAgentCredits',
	'generatedAt', 'clientVersion',
] as const;

/**
 * Validates an ai-spend report body.
 * Returns null when valid, or an error message describing the first failure.
 */
export function validateAiSpendReport(body: unknown): string | null {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		return 'Body must be a JSON object.';
	}
	const b = body as Record<string, unknown>;

	for (const key of Object.keys(b)) {
		if (!(ACCEPTED_FIELDS as readonly string[]).includes(key)) {
			return `"${key}" is not an accepted field`;
		}
	}

	if (typeof b.period !== 'string' || !PERIOD_RE.test(b.period)) {
		return '"period" must be a YYYY-MM string (UTC month, e.g. "2026-11")';
	}
	if (b.prNumber !== undefined && b.prNumber !== null) {
		if (!Number.isInteger(b.prNumber) || (b.prNumber as number) < 1 || (b.prNumber as number) > MAX_PR_NUMBER) {
			return `"prNumber" must be an integer between 1 and ${MAX_PR_NUMBER}`;
		}
	}
	if (!Number.isInteger(b.windowDays) || (b.windowDays as number) < 1 || (b.windowDays as number) > 365) {
		return '"windowDays" must be an integer between 1 and 365';
	}
	// sessions / interactions / tokens are required; corrections / workItems optional counters.
	for (const [field, max] of [['sessions', MAX_AI_SPEND_COUNT], ['interactions', MAX_AI_SPEND_COUNT], ['tokens', MAX_TOKEN_VALUE]] as const) {
		if (!Number.isInteger(b[field]) || (b[field] as number) < 0 || (b[field] as number) > max) {
			return `"${field}" must be an integer between 0 and ${max}`;
		}
	}
	for (const field of ['corrections', 'workItems'] as const) {
		if (b[field] === undefined || b[field] === null) { continue; }
		if (!Number.isInteger(b[field]) || (b[field] as number) < 0 || (b[field] as number) > MAX_AI_SPEND_COUNT) {
			return `"${field}" must be an integer between 0 and ${MAX_AI_SPEND_COUNT}`;
		}
	}
	for (const field of ['estimatedCostUsd', 'copilotCredits', 'cloudAgentCredits'] as const) {
		if (b[field] === undefined || b[field] === null) { continue; }
		if (typeof b[field] !== 'number' || !Number.isFinite(b[field]) || (b[field] as number) < 0 || (b[field] as number) > MAX_ESTIMATED_COST_USD) {
			return `"${field}" must be a number between 0 and ${MAX_ESTIMATED_COST_USD}`;
		}
	}
	for (const [field, max] of [['generatedAt', 64], ['clientVersion', 64]] as const) {
		if (b[field] === undefined || b[field] === null) { continue; }
		if (typeof b[field] !== 'string' || (b[field] as string).length > max) {
			return `"${field}" must be a string of at most ${max} characters`;
		}
	}

	return null;
}
