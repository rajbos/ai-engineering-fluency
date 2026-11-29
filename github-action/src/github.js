/**
 * Minimal GitHub REST helpers over Node's global fetch — no @actions/* dependencies, so the
 * bundled dist/index.js is self-contained and runs on a stock node20 runner.
 */
import { COMMENT_MARKER } from './commentTemplate.js';

const API_BASE = process.env.GITHUB_API_URL || 'https://api.github.com';

async function request(token, method, path, body) {
	const response = await fetch(`${API_BASE}${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: 'application/vnd.github+json',
			'User-Agent': 'ai-engineering-fluency-pr-ai-cost-action',
			'X-GitHub-Api-Version': '2022-11-28',
			...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	if (!response.ok) {
		const detail = await response.text().catch(() => '');
		throw new Error(`GitHub API ${method} ${path} failed: ${response.status} ${detail.slice(0, 300)}`);
	}
	return response.status === 204 ? null : await response.json();
}

/**
 * Find the existing bot comment carrying the marker, so re-runs update it instead of posting a
 * new one (idempotency). Returns null when there is none yet.
 */
export async function findMarkerComment(token, owner, repo, prNumber) {
	const comments = await request(
		token, 'GET',
		`/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100`,
	);
	if (!Array.isArray(comments)) { return null; }
	return comments.find((c) => typeof c.body === 'string' && c.body.includes(COMMENT_MARKER)) ?? null;
}

/** Create the marker comment, or update the existing one. Returns { id, html_url }. */
export async function upsertPrComment(token, owner, repo, prNumber, body) {
	const existing = await findMarkerComment(token, owner, repo, prNumber);
	if (existing) {
		const updated = await request(token, 'PATCH', `/repos/${owner}/${repo}/issues/comments/${existing.id}`, { body });
		return { id: updated.id, url: updated.html_url };
	}
	const created = await request(token, 'POST', `/repos/${owner}/${repo}/issues/${prNumber}/comments`, { body });
	return { id: created.id, url: created.html_url };
}
