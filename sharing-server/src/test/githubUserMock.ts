/**
 * Mocked GitHub `/user` endpoint for bearer-authenticated route tests: tokens minted by
 * `tokenFor()` resolve to their user, any other token gets a 401, and every other URL
 * passes through to the real fetch (e.g. a loopback webhook fixture). No live GitHub.
 */
import type { UserRow } from '../db.js';

export interface GitHubUserMock {
	/** Mints a fixture bearer token that the mock resolves to `user`. */
	tokenFor(user: UserRow): string;
	/** Replaces `globalThis.fetch` with the mock. */
	install(): void;
	/** Restores the fetch that was in place when the mock was created. */
	restore(): void;
}

/** `tokenTag` keeps tokens from different test files distinguishable in failures. */
export function createGitHubUserMock(tokenTag: string): GitHubUserMock {
	const realFetch = globalThis.fetch;
	const tokenUsers = new Map<string, { id: number; login: string }>();
	let tokenSeq = 0;

	return {
		tokenFor(user: UserRow): string {
			const token = `gho_fixture00000000000000000000000000000-tok-${tokenTag}-${user.github_login}-${tokenSeq++}`;
			tokenUsers.set(token, { id: user.github_id, login: user.github_login });
			return token;
		},
		install(): void {
			globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
				const url = String(input);
				if (url === 'https://api.github.com/user') {
					const auth = init?.headers?.['Authorization'] ?? '';
					const u = tokenUsers.get(auth.replace(/^Bearer /, ''));
					if (!u) {
						return { ok: false, status: 401, json: async () => ({ message: 'Bad credentials' }) } as unknown as Response;
					}
					return {
						ok: true, status: 200,
						json: async () => ({ id: u.id, login: u.login, name: `${u.login} name`, avatar_url: 'https://example.com/a.png' }),
					} as unknown as Response;
				}
				return realFetch(input as string, init as RequestInit);
			}) as typeof fetch;
		},
		restore(): void {
			globalThis.fetch = realFetch;
		},
	};
}
