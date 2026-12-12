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

/**
 * Reduce a comment from the API response to a checked { id, url }: the values become step
 * outputs (written to $GITHUB_OUTPUT), so nothing from the response is passed on unchecked.
 */
export function toCommentRef(comment) {
	const id = comment?.id;
	if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) { throw new Error('GitHub API returned a comment without a valid id'); }
	let url;
	try {
		url = new URL(String(comment?.html_url ?? ''));
	} catch {
		throw new Error('GitHub API returned a comment without a valid html_url');
	}
	if (url.protocol !== 'https:') { throw new Error('GitHub API returned a comment html_url that is not https'); }
	return { id, url: url.href };
}

/** Create the marker comment, or update the existing one. Returns { id, url }. */
export async function upsertPrComment(token, owner, repo, prNumber, body) {
	const existing = await findMarkerComment(token, owner, repo, prNumber);
	if (existing) {
		const existingId = toCommentRef(existing).id;
		const updated = await request(token, 'PATCH', `/repos/${owner}/${repo}/issues/comments/${existingId}`, { body });
		return toCommentRef(updated);
	}
	const created = await request(token, 'POST', `/repos/${owner}/${repo}/issues/${prNumber}/comments`, { body });
	return toCommentRef(created);
}
