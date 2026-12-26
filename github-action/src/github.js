/**
 * Minimal GitHub REST helpers over Node's global fetch — no @actions/* dependencies, so the
 * bundled dist/index.js is self-contained and runs on a stock node20 runner.
 */
import { COMMENT_MARKER } from './commentTemplate.js';
import { errorDetail, parseJsonBody } from './redact.js';
import { toLogLine } from './sanitize.js';

const API_BASE = process.env.GITHUB_API_URL || 'https://api.github.com';
const COMMENTS_PER_PAGE = 100;
const MAX_COMMENT_PAGES = 100;

async function request(token, method, path, body, url = `${API_BASE}${path}`) {
	const response = await fetch(url, {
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
		const detail = await errorDetail(response, token, 300);
		throw new Error(`GitHub API ${method} ${path} failed: ${response.status} ${toLogLine(detail, 300)}`);
	}
	return response.status === 204 ? null : await parseJsonBody(response, `GitHub API ${method} ${path}`);
}

/**
 * The account the token posts as, or null when GitHub does not say. GraphQL `viewer` is used
 * because REST `GET /user` rejects GITHUB_TOKEN and other app installation tokens.
 */
async function getTokenIdentity(token) {
	try {
		// The runner sets GITHUB_GRAPHQL_URL; on GitHub Enterprise Server REST is /api/v3, GraphQL /api/graphql.
		const url = process.env.GITHUB_GRAPHQL_URL || `${API_BASE.replace(/\/v3\/?$/, '')}/graphql`;
		const result = await request(token, 'POST', '/graphql', { query: '{ viewer { login databaseId } }' }, url);
		const viewer = result?.data?.viewer;
		return typeof viewer?.login === 'string' && viewer.login ? { login: viewer.login, id: viewer.databaseId } : null;
	} catch (err) {
		console.warn(`[pr-ai-cost] could not look up the account of github-token (${toLogLine(err.message)})`);
		return null;
	}
}

/** Whether `identity` wrote the comment. Both the numeric id and the exact login are unique per account. */
function isAuthoredBy(comment, identity) {
	const { id, login } = comment.user ?? {};
	return (typeof id === 'number' && id === identity.id) || login === identity.login;
}

/**
 * Find the action's own comment carrying the marker, so re-runs update it instead of posting a
 * new one (idempotency). Anyone can write the marker in a comment, so one by another account is
 * ignored. Returns null when there is none yet, or when the token's account is unknown.
 */
export async function findMarkerComment(token, owner, repo, prNumber) {
	let identity;
	for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
		const comments = await request(
			token, 'GET',
			`/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=${COMMENTS_PER_PAGE}&page=${page}`,
		);
		if (!Array.isArray(comments)) { return null; }
		const marked = comments.filter((c) => typeof c?.body === 'string' && c.body.includes(COMMENT_MARKER));
		if (marked.length > 0 && !identity) {
			identity = await getTokenIdentity(token);
			if (!identity) {
				console.warn('[pr-ai-cost] cannot tell which marker comment is ours; posting a new comment');
				return null;
			}
		}
		const own = marked.find((c) => isAuthoredBy(c, identity));
		if (own) { return own; }
		if (comments.length < COMMENTS_PER_PAGE) { return null; }
	}
	return null;
}

/**
 * Reduce a comment from the API response to { id, url }. Both become step outputs (written to
 * $GITHUB_OUTPUT), so only the id is taken from the response, and only when it is a positive
 * integer. The URL is built from the runner's own values: a PR comment's html_url is always
 * <server>/<owner>/<repo>/pull/<number>#issuecomment-<id>.
 */
export function toCommentRef(comment, { owner, repo, prNumber, serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com' }) {
	const id = comment?.id;
	if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) { throw new Error('GitHub API returned a comment without a valid id'); }
	return { id, url: `${serverUrl.replace(/\/+$/, '')}/${owner}/${repo}/pull/${prNumber}#issuecomment-${id}` };
}

/** Create the marker comment, or update the existing one. Returns { id, url }. */
export async function upsertPrComment(token, owner, repo, prNumber, body) {
	const where = { owner, repo, prNumber };
	const existing = await findMarkerComment(token, owner, repo, prNumber);
	if (existing) {
		const existingId = toCommentRef(existing, where).id;
		const updated = await request(token, 'PATCH', `/repos/${owner}/${repo}/issues/comments/${existingId}`, { body });
		return toCommentRef(updated, where);
	}
	const created = await request(token, 'POST', `/repos/${owner}/${repo}/issues/${prNumber}/comments`, { body });
	return toCommentRef(created, where);
}
