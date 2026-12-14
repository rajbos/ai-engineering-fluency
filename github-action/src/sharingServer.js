/**
 * Sharing-server client: reads the team's reported per-PR / per-repo AI-spend aggregates and
 * posts this run's report. Repo-level aggregates only — the contract in
 * docs/specs/pr-ai-cost-action.md and sharing-server/AGENTS.md (no per-user rows, no session
 * detail, no paths or prompt text ever leave this action).
 */
import { errorDetail, parseJsonBody } from './redact.js';
import { toLogLine } from './sanitize.js';

async function request(baseUrl, token, method, path, body) {
	const response = await fetch(`${baseUrl}${path}`, {
		method,
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
			Accept: 'application/json',
			'User-Agent': 'ai-engineering-fluency-pr-ai-cost-action',
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
		signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok) {
		const detail = await errorDetail(response, token, 200);
		throw new Error(`sharing server ${method} ${path} failed: ${response.status} ${toLogLine(detail, 200)}`);
	}
	return parseJsonBody(response, `sharing server ${method} ${path}`);
}

/** GET /api/repos/:owner/:repo/ai-spend?pr=N — the team aggregate reported for one PR. */
export async function getPrAiSpend(baseUrl, token, owner, repo, prNumber) {
	try {
		const data = await request(baseUrl, token, 'GET', `/api/repos/${owner}/${repo}/ai-spend?pr=${prNumber}`);
		return data?.aggregate ?? emptyAggregate();
	} catch (err) {
		console.warn(`[pr-ai-cost] sharing-server PR aggregate unavailable (${err.message}); continuing without it`);
		return emptyAggregate();
	}
}

/** GET /api/repos/:owner/:repo/ai-spend?period=YYYY-MM — the repo's monthly team rollup. */
export async function getRepoMonthAiSpend(baseUrl, token, owner, repo, period) {
	try {
		const data = await request(baseUrl, token, 'GET', `/api/repos/${owner}/${repo}/ai-spend?period=${encodeURIComponent(period)}`);
		return data?.aggregate ?? emptyAggregate();
	} catch (err) {
		console.warn(`[pr-ai-cost] sharing-server repo rollup unavailable (${err.message}); continuing without it`);
		return emptyAggregate();
	}
}

function emptyAggregate() {
	return { sessions: 0, tokens: 0, interactions: 0, estimatedCostUsd: 0, copilotCredits: 0, corrections: 0, uploaders: 0 };
}

/**
 * POST /api/repos/:owner/:repo/ai-spend — report this run's aggregates. `payload` must contain
 * only the allowlisted numeric/string fields (see validation/aiSpendSchema.ts server-side).
 * Returns true on acceptance.
 */
export async function postAiSpend(baseUrl, token, owner, repo, payload) {
	try {
		await request(baseUrl, token, 'POST', `/api/repos/${owner}/${repo}/ai-spend`, payload);
		return true;
	} catch (err) {
		console.warn(`[pr-ai-cost] sharing-server report failed (${err.message})`);
		return false;
	}
}

/** The report body for one run: repo-level aggregates only, keyed to the PR when there is one. */
export function buildAiSpendReport({ period, prNumber, windowDays, totals, cloudCredits, cliVersion, generatedAt }) {
	return {
		period,
		...(prNumber ? { prNumber } : {}),
		windowDays,
		sessions: totals.sessions ?? 0,
		interactions: totals.interactions ?? 0,
		tokens: totals.tokens ?? 0,
		estimatedCostUsd: round4(totals.costUsd ?? 0),
		copilotCredits: round4((totals.copilotCredits ?? 0) + (cloudCredits ?? 0)),
		corrections: totals.corrections ?? 0,
		workItems: totals.workItems ?? 0,
		...(cloudCredits ? { cloudAgentCredits: round4(cloudCredits) } : {}),
		generatedAt,
		clientVersion: cliVersion,
	};
}

function round4(n) {
	return Math.round(n * 10_000) / 10_000;
}
