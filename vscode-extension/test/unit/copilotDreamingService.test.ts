import './vscode-shim-register';
import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	CopilotDreamingService,
	DREAMING_STORAGE_KEY,
	type CopilotDreamingDeps,
	type CopilotDreamingServiceHost,
	type DreamingSession,
	type DreamingViewState,
} from '../../src/services/copilotDreamingService';
import type { DreamingInsights } from '../../../src/copilotDreams';

const TOKEN = 'gho_dreaming_service_read_user';
const REPO_TOKEN = 'gho_dreaming_service_repo';

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status });
}

class MemoryMemento {
	readonly data = new Map<string, unknown>();
	keys(): readonly string[] { return [...this.data.keys()]; }
	get<T>(key: string, fallback?: T): T | undefined { return (this.data.has(key) ? this.data.get(key) : fallback) as T | undefined; }
	async update(key: string, value: unknown): Promise<void> { this.data.set(key, value); }
}

interface HarnessOptions {
	signedOut?: boolean;
	session?: DreamingSession | undefined;
	repoSession?: DreamingSession | undefined;
	repoSlug?: string;
	discovered?: Array<{ owner: string; repo: string }>;
	/** Called on every request, before it is answered. */
	onRequest?: (url: string, harness: Harness) => void;
	/** Answer a sessions-changed event during the repo sign-in, and whether the read:user session is still current then. */
	changeDuringRepoSignIn?: { stillCurrent: boolean };
}

type Harness = ReturnType<typeof createHarness>;

function createHarness(options: HarnessOptions = {}) {
	const logs: string[] = [];
	const posted: DreamingViewState[] = [];
	const requests: Array<{ url: string; auth: string }> = [];
	const globalState = new MemoryMemento();
	const github = { _githubSignedOutByUser: options.signedOut ?? false, signOutCount: 0 };
	const calls = { repoSession: 0 };
	let onChanged: (() => void) | undefined;
	let current = true;
	const host: CopilotDreamingServiceHost = {
		panels: {},
		github,
		serverMemories: { resolveWorkspaceRepoSlug: () => (options.repoSlug === undefined ? { repo: 'octo/repo' } : (options.repoSlug ? { repo: options.repoSlug } : undefined)) },
		githubActivity: { _buildWorkspacePaths: () => ['C:/code/a', 'C:/code/b'] },
		context: { globalState: globalState as unknown as import('vscode').Memento },
		log: message => { logs.push(message); },
	};
	const session = 'session' in options ? options.session : { id: 's1', accessToken: TOKEN, account: { label: 'Octocat' } };
	const harness = {
		host, github, logs, posted, requests, globalState, calls,
		fireSessionsChanged: () => onChanged?.(),
		setCurrent: (value: boolean) => { current = value; },
		service: undefined as unknown as CopilotDreamingService,
	};
	const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		requests.push({ url, auth: String((init?.headers as Record<string, string>)?.Authorization ?? '') });
		options.onRequest?.(url, harness);
		if (url.endsWith('/memory/v0/enabled')) { return json(200, { enabled: true, user_enabled: true }); }
		if (url.includes('is_user_included=true')) { return json(200, { summaries: [], next_page_token: null }); }
		const repo = /\/repos\/([^/]+\/[^/?]+)$/.exec(url);
		if (repo) {
			if (repo[1] === 'sso-org/repo') { return json(403, { message: 'Resource protected by organization SAML enforcement.' }); }
			return json(200, { id: repo[1].length, full_name: repo[1] });
		}
		if (url.includes('repository_ids=')) {
			return json(200, {
				summaries: [{ run_id: 'r1', scope: { type: 'repository', repository: { id: 9, full_name: 'octo/repo' } }, created_at: '2026-12-01T00:00:00Z', execution_status: 'failed', task_outcome: { status: 'failed', failure_reason: 'Model not available.' } }],
				next_page_token: null,
			});
		}
		return json(404, { message: 'Not Found' });
	}) as typeof fetch;
	const deps: CopilotDreamingDeps = {
		getSession: async () => session,
		getRepoSession: async () => {
			calls.repoSession++;
			if (options.changeDuringRepoSignIn) {
				onChanged?.();
				current = options.changeDuringRepoSignIn.stillCurrent;
			}
			return 'repoSession' in options ? options.repoSession : { id: 'r1', accessToken: REPO_TOKEN, account: { label: 'octocat' } };
		},
		watchSessions: listener => {
			onChanged = listener;
			return { dispose: () => { onChanged = undefined; } };
		},
		isCurrentSession: async () => current,
		createFetch: () => fetchFn,
		discoverRepos: async () => options.discovered ?? [{ owner: 'octo', repo: 'repo' }, { owner: 'sso-org', repo: 'repo' }],
		now: () => new Date('2026-12-21T09:00:00Z'),
		post: message => { posted.push(message.state); },
	};
	harness.service = new CopilotDreamingService(host, deps);
	return harness;
}

const lastState = (h: Harness) => h.posted[h.posted.length - 1];
const stored = (h: Harness) => h.globalState.get<Record<string, DreamingInsights>>(DREAMING_STORAGE_KEY);

test('copilotDreaming: "Check my Dreaming" uses the read:user session only and never asks for repo', async () => {
	const h = createHarness();
	await h.service.check('personal');
	assert.equal(h.calls.repoSession, 0);
	assert.deepEqual(h.posted[0].running, 'personal', 'the webview is told the check is running first');
	const result = lastState(h).result;
	assert.equal(result?.repoPermission, 'not-needed');
	assert.equal(result?.personal.status, 'no-runs');
	assert.deepEqual(result?.memory, { enabled: true, userEnabled: true, httpStatus: 200 });
	assert.ok(h.requests.every(r => r.auth === `Bearer ${TOKEN}`));
	assert.ok(h.requests.every(r => !r.url.includes('/repos/') && !r.url.includes('repository_ids')));
});

test('copilotDreaming: "Check this repository" uses the repo sign-in for the repository requests', async () => {
	const h = createHarness();
	await h.service.check('workspace');
	const result = lastState(h).result;
	assert.equal(result?.repoPermission, 'granted');
	assert.deepEqual(result?.repositories.map(r => [r.slug, r.status, r.failureReason]), [['octo/repo', 'all-failed', 'Model not available.']]);
	const repoRequests = h.requests.filter(r => r.url.includes('/repos/') || r.url.includes('repository_ids'));
	assert.ok(repoRequests.length >= 2);
	assert.ok(repoRequests.every(r => r.auth === `Bearer ${REPO_TOKEN}`));
});

test('copilotDreaming: "Check all my repositories" checks every discovered repository and keeps SSO as an action', async () => {
	const h = createHarness();
	await h.service.check('all');
	const result = lastState(h).result;
	assert.deepEqual(result?.repositories.map(r => r.slug), ['octo/repo', 'sso-org/repo']);
	assert.equal(result?.repositories[1].ssoOrg, 'sso-org');
	assert.deepEqual(result?.organizations, ['octo', 'sso-org']);
});

test('copilotDreaming: declining the repo permission still shows the personal part', async () => {
	const h = createHarness({ repoSession: undefined });
	await h.service.check('all');
	const result = lastState(h).result;
	assert.equal(result?.repoPermission, 'declined');
	assert.deepEqual(result?.repositories, []);
	assert.equal(result?.personal.status, 'no-runs');
});

test('copilotDreaming: a repo sign-in for another account is not used', async () => {
	const h = createHarness({ repoSession: { id: 'r2', accessToken: REPO_TOKEN, account: { label: 'someone-else' } } });
	await h.service.check('workspace');
	assert.equal(lastState(h).result?.repoPermission, 'different-account');
	assert.ok(h.requests.every(r => r.auth !== `Bearer ${REPO_TOKEN}`));
});

test('copilotDreaming: no open repository says so', async () => {
	const h = createHarness({ repoSlug: '' });
	await h.service.check('workspace');
	assert.equal(lastState(h).result?.noRepositories, true);
});

test('copilotDreaming: a disconnected user gets a notice and no request', async () => {
	const h = createHarness({ signedOut: true });
	await h.service.check('personal');
	assert.equal(h.requests.length, 0);
	assert.equal(lastState(h).notice, 'signed-out');
	assert.equal(lastState(h).result, null);
});

test('copilotDreaming: no sign-in means no prompt and a notice', async () => {
	const h = createHarness({ session: undefined });
	await h.service.check('personal');
	assert.equal(h.requests.length, 0);
	assert.equal(lastState(h).notice, 'no-session');
});

test('copilotDreaming: a disconnect mid-check stops the remaining requests and drops the result', async () => {
	const h = createHarness({ onRequest: (url, harness) => { if (url.endsWith('/memory/v0/enabled')) { harness.github._githubSignedOutByUser = true; } } });
	await h.service.check('personal');
	assert.equal(h.requests.length, 1, 'nothing is sent after the disconnect');
	assert.equal(lastState(h).notice, 'signed-out');
	assert.equal(stored(h), undefined, 'nothing is stored');
});

test('copilotDreaming: a disconnect and a new sign-in mid-check still drop the result', async () => {
	const h = createHarness({ onRequest: (url, harness) => { if (url.endsWith('/memory/v0/enabled')) { harness.github.signOutCount++; } } });
	await h.service.check('personal');
	assert.equal(lastState(h).notice, 'signed-out');
});

test('copilotDreaming: a sign-out from the Accounts menu mid-check drops the result', async () => {
	const h = createHarness({ onRequest: (url, harness) => { if (url.includes('is_user_included')) { harness.fireSessionsChanged(); } } });
	await h.service.check('personal');
	assert.equal(lastState(h).notice, 'signed-out');
	assert.equal(stored(h), undefined);
});

test('copilotDreaming: the consent sign-in changing the sessions is fine while the read:user session stays current', async () => {
	const ok = createHarness({ changeDuringRepoSignIn: { stillCurrent: true } });
	await ok.service.check('workspace');
	assert.equal(lastState(ok).result?.repoPermission, 'granted');

	const removed = createHarness({ changeDuringRepoSignIn: { stillCurrent: false } });
	await removed.service.check('workspace');
	assert.equal(lastState(removed).notice, 'signed-out');
	assert.ok(removed.requests.every(r => !r.url.includes('/repos/')));
});

test('copilotDreaming: the result is stored per account without the token, and loaded for the current account', async () => {
	const h = createHarness();
	await h.service.check('workspace');
	const saved = stored(h);
	assert.deepEqual(Object.keys(saved ?? {}), ['octocat']);
	const serialized = JSON.stringify(saved);
	assert.ok(!serialized.includes(TOKEN) && !serialized.includes(REPO_TOKEN));

	h.posted.length = 0;
	await h.service.loadLast();
	assert.equal(lastState(h).result?.account, 'Octocat');

	// After a disconnect nothing is shown, though it stays stored.
	h.github._githubSignedOutByUser = true;
	await h.service.loadLast();
	assert.equal(lastState(h).result, null);
});

test('copilotDreaming: loadLast sends no network request', async () => {
	const h = createHarness();
	await h.service.loadLast();
	assert.equal(h.requests.length, 0);
	assert.equal(lastState(h).result, null);
});

test('copilotDreaming: a second click while a check runs is ignored, and an unknown scope does nothing', async () => {
	const h = createHarness();
	// check() marks itself running before its first await, so this click lands mid-check.
	const first = h.service.check('personal');
	await h.service.check('all');
	await first;
	await h.service.check('nope' as never);
	assert.equal(h.calls.repoSession, 0, 'the second click never ran');
	assert.ok(h.logs.some(line => /already running/.test(line)));
});
