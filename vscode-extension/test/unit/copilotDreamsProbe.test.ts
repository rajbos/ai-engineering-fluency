import './vscode-shim-register';
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import * as vscode from 'vscode';

import {
	DREAMS_PROBE_SCHEME,
	createRequestFetch,
	openProbeReport,
	runControlRequest,
	ProbeReportProvider,
	runCopilotDreamsProbe,
	type CopilotDreamsProbeDeps,
	type CopilotDreamsProbeHost,
} from '../../src/commands/copilotDreamsProbe';
import { probeCopilotDreams, type DreamsProbeOptions, type DreamsProbeResult } from '../../../src/copilotDreams';

const TOKEN = 'gho_probe_command_test_token';

const RESULT: DreamsProbeResult = {
	memoryEnabled: { url: 'https://example.test/memory', status: 200, data: { enabled: true, user_enabled: true } },
	userDreams: {
		url: 'https://example.test/dreams',
		status: 200,
		data: {
			summaries: [{ run_id: 'run-1', dream_type: 'user_memory_curation', summary: 'No user memories changed.' }],
			nextPageToken: null,
			unavailableRepositoryIds: [],
			isUserUnavailable: false,
		},
	},
};

function createHarness(options: {
	signedOut?: boolean;
	disconnectDuring?: 'session' | 'probe' | 'probe-then-sign-in' | 'accounts-menu';
	/** A sessions change while getSession() is pending: an interactive sign-in, or a removal. */
	changeDuringLookup?: 'signed-in' | 'removed';
} = {}) {
	const logs: string[] = [];
	const host = {
		log: (message: string) => { logs.push(message); },
		serverMemories: { resolveWorkspaceRepoSlug: () => ({ repo: 'octo/repo' }) },
		github: { _githubSignedOutByUser: options.signedOut ?? false, signOutCount: 0 },
	} satisfies CopilotDreamsProbeHost;
	let cancelledAfterSignIn: boolean | undefined;
	let onSessionsChanged: (() => void) | undefined;
	const watch = { started: 0, disposed: 0 };
	const calls = { session: 0, probe: 0, probeOptions: [] as DreamsProbeOptions[], shown: [] as vscode.Uri[] };
	const deps: CopilotDreamsProbeDeps = {
		getSession: async () => {
			calls.session++;
			if (options.disconnectDuring === 'session') { host.github._githubSignedOutByUser = true; }
			if (options.changeDuringLookup) { onSessionsChanged?.(); }
			return { id: 'session-1', accessToken: TOKEN, account: { label: 'octocat' } };
		},
		probe: async probeOptions => {
			calls.probe++;
			calls.probeOptions.push(probeOptions);
			if (options.disconnectDuring === 'probe') { host.github._githubSignedOutByUser = true; }
			if (options.disconnectDuring === 'accounts-menu') {
				// Signed out from VS Code's Accounts menu: this extension's own state is untouched.
				onSessionsChanged?.();
				cancelledAfterSignIn = probeOptions.isCancelled?.();
			}
			if (options.disconnectDuring === 'probe-then-sign-in') {
				// Disconnect, then sign in again, both while the request is pending: the flag ends clear.
				host.github.signOutCount++;
				cancelledAfterSignIn = probeOptions.isCancelled?.();
			}
			return RESULT;
		},
		showReport: async (uri, isCancelled) => { if (!isCancelled()) { calls.shown.push(uri); } },
		isCurrentSession: async () => options.changeDuringLookup !== 'removed',
		watchSessions: onChanged => {
			watch.started++;
			onSessionsChanged = onChanged;
			return { dispose: () => { watch.disposed++; } };
		},
	};
	return { host, deps, calls, logs, provider: new ProbeReportProvider(), cancelledAfterSignIn: () => cancelledAfterSignIn, watch };
}

function warnings(): string[] {
	return (vscode as any).__mock.state.lastWarningMessages;
}

describe('copilotDreamsProbe command', { concurrency: false }, () => {
	test('a session removed while the lookup is pending stops the probe before any request', async () => {
		const h = createHarness({ changeDuringLookup: 'removed' });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.probe, 0);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(h.logs.some(l => l.includes('stopped before any request')));
	});

	test('an interactive sign-in during the lookup is expected: the probe still runs', async () => {
		const h = createHarness({ changeDuringLookup: 'signed-in' });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.probe, 1);
		assert.equal(h.calls.shown.length, 1);
	});

	test('the report is not shown when the probe is cancelled while the document opens', async () => {
		let cancelled = false;
		const shown: vscode.TextDocument[] = [];
		const doc = {} as vscode.TextDocument;
		const uri = vscode.Uri.parse(`${DREAMS_PROBE_SCHEME}:/r.md`);
		const open = async () => { cancelled = true; return doc; }; // signed out while opening
		const result = await openProbeReport(uri, () => cancelled, open, async (d: vscode.TextDocument) => { shown.push(d); });
		assert.equal(result, false);
		assert.equal(shown.length, 0);
		cancelled = false;
		assert.equal(await openProbeReport(uri, () => cancelled, async () => doc, async (d: vscode.TextDocument) => { shown.push(d); }), true);
		assert.deepEqual(shown, [doc]);
	});

	test('a sign-out from VS Code\'s Accounts menu during a pending request cancels the probe and publishes nothing', async () => {
		const h = createHarness({ disconnectDuring: 'accounts-menu' });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.host.github._githubSignedOutByUser, false, 'the extension\'s own state never changed');
		assert.equal(h.host.github.signOutCount, 0);
		assert.equal(h.cancelledAfterSignIn(), true, 'no further request is sent with the removed session\'s token');
		assert.equal(h.calls.shown.length, 0, 'the removed account\'s report is not published');
		assert.deepEqual(h.watch, { started: 1, disposed: 1 }, 'the watch starts after the session lookup and is always disposed');
	});

	test('a disconnect then a new sign-in during a pending request cancels the probe and publishes nothing', async () => {
		const h = createHarness({ disconnectDuring: 'probe-then-sign-in' });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.host.github._githubSignedOutByUser, false, 'signed in again, so the flag alone would miss it');
		assert.equal(h.cancelledAfterSignIn(), true, 'no further request is sent with the old token');
		assert.equal(h.calls.shown.length, 0, 'the previous account\'s report is not published');
		assert.ok(h.logs.some(l => l.includes('stopped and discarded the result')));
	});

	test('disconnecting GitHub during the control request stops before any Dreams request', async () => {
		const h = createHarness();
		h.deps.control = async () => { h.host.github._githubSignedOutByUser = true; return { statusCode: 200 }; };
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.probe, 0, 'no Dreams request starts');
		assert.equal(h.calls.shown.length, 0);
		assert.ok(h.logs.some(l => l.includes('stopped after the control request')));
	});

	test('a control request that never settles times out, and the Dreams probe still runs', async () => {
		const stalled = await runControlRequest(TOKEN, 'api.github.com', () => new Promise(() => { /* truncated response: never settles */ }), 20);
		assert.equal(stalled.statusCode, undefined);
		assert.match(stalled.error ?? '', /^No response within \d+ s\.$/);
		const h = createHarness();
		h.deps.control = token => runControlRequest(token, 'api.github.com', () => new Promise(() => { /* never settles */ }), 20);
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.probe, 1, 'the probe is not blocked by the control request');
		assert.equal(h.calls.shown.length, 1);
	});

	test('a control error that echoes the token is redacted before it reaches the log', async () => {
		const echoed = await runControlRequest(TOKEN, 'api.github.com', async () => ({ error: `socket hang up (Authorization: Bearer ${TOKEN})` }));
		assert.equal(echoed.error, 'socket hang up (Authorization: Bearer [REDACTED])');
		const h = createHarness();
		h.deps.control = token => runControlRequest(token, 'api.github.com', async () => ({ statusCode: 500, error: `Unexpected token ${TOKEN} in JSON` }));
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.ok(h.logs.some(l => l.includes('control GET copilot_internal/user (the budget call) → 500 (Unexpected token [REDACTED] in JSON)')));
		assert.ok(!h.logs.some(l => l.includes(TOKEN)), 'the log never contains the token');
	});

	test('the control request is skipped for a GitHub Enterprise host, so the public token never goes there', async () => {
		const sent: string[] = [];
		const fetchPlan = async (token: string) => { sent.push(token); return { statusCode: 200 }; };
		const enterprise = await runControlRequest(TOKEN, 'api.octo.ghe.com', fetchPlan);
		assert.deepEqual(sent, []);
		assert.equal(enterprise.statusCode, undefined);
		assert.match(enterprise.error ?? '', /^skipped: a GitHub Enterprise host is configured/);
		const publicHost = await runControlRequest(TOKEN, 'api.github.com', fetchPlan);
		assert.deepEqual(sent, [TOKEN]);
		assert.equal(publicHost.statusCode, 200);
	});

	test('the budget call runs first as a control request and both are logged, without the token', async () => {
		const h = createHarness();
		const order: string[] = [];
		h.deps.control = async token => { order.push(`control:${token === TOKEN}`); return { statusCode: 200 }; };
		const probe = h.deps.probe;
		h.deps.probe = async o => { order.push('probe'); return probe(o); };
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.deepEqual(order, ['control:true', 'probe']);
		assert.ok(h.logs.some(l => /^Copilot Dreaming probe: control GET copilot_internal\/user \(the budget call\) → 200 in \d+ ms$/.test(l)));
		assert.ok(h.logs.some(l => /^Copilot Dreaming probe: http\.proxy set=(yes|no), http\.proxySupport=\S+, proxy env var set=(yes|no)$/.test(l)));
		assert.ok(!h.logs.some(l => l.includes(TOKEN)));
	});

	test('an already-disconnected user gets a warning, no session lookup, no request and no report', async () => {
		(vscode as any).__mock.reset();
		const h = createHarness({ signedOut: true });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.session, 0);
		assert.equal(h.calls.probe, 0);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(warnings().some(m => m.includes('Authenticate with GitHub')));
	});

	test('a disconnect while the session lookup waits stops before any request', async () => {
		(vscode as any).__mock.reset();
		const h = createHarness({ disconnectDuring: 'session' });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.session, 1);
		assert.equal(h.calls.probe, 0);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(warnings().some(m => m.includes('disconnected GitHub')));
	});

	test('a disconnect during a pending probe discards the result and opens no report', async () => {
		(vscode as any).__mock.reset();
		const h = createHarness({ disconnectDuring: 'probe' });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.probe, 1);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(h.logs.some(l => l.includes('discarded the result')));
	});

	test('a successful probe publishes the report through the read-only virtual document provider', async () => {
		(vscode as any).__mock.reset();
		const h = createHarness();
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);

		const [{ log, ...options }] = h.calls.probeOptions;
		const { isCancelled, ...rest } = options;
		assert.deepEqual(rest, { token: TOKEN, repoSlug: 'octo/repo' });
		// The probe stops sending requests as soon as GitHub is disconnected.
		assert.equal(isCancelled?.(), false);
		h.host.github._githubSignedOutByUser = true;
		assert.equal(isCancelled?.(), true);
		h.host.github._githubSignedOutByUser = false;
		// Each request's progress goes to the output channel, under the probe's prefix.
		log?.('GET https://example.test → 200 in 5 ms');
		assert.ok(h.logs.includes('Copilot Dreaming probe: GET https://example.test → 200 in 5 ms'));
		assert.equal(h.calls.shown.length, 1);
		const uri = h.calls.shown[0];
		assert.ok(uri.toString().startsWith(`${DREAMS_PROBE_SCHEME}:/copilot-dreaming-probe-`), 'served from the in-memory scheme, not a file');
		assert.ok(uri.toString().endsWith('.md'));

		const content = h.provider.provideTextDocumentContent(uri);
		assert.match(content, /# Copilot Dreaming probe/);
		assert.match(content, /VS Code's GitHub session \(account: octocat\)/);
		assert.match(content, /user_memory_curation/);
		assert.ok(!content.includes(TOKEN), 'the report never contains the token');
		assert.ok(h.logs.some(l => l.includes('userDreams=200 (1 runs)')));
		assert.ok(!h.logs.some(l => l.includes(TOKEN)), 'the log never contains the token');
	});

	test('a failing probe reports an error and opens no report', async () => {
		(vscode as any).__mock.reset();
		const h = createHarness();
		h.deps.probe = async () => { throw new Error('boom'); };
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(h.logs.some(l => l.includes('Copilot Dreaming probe failed: boom')));
	});

	test('report URIs are unique and only the latest five stay available', () => {
		const provider = new ProbeReportProvider();
		const uris = Array.from({ length: 6 }, (_, i) => provider.add(`report ${i}`));
		assert.equal(new Set(uris.map(u => u.toString())).size, 6);
		assert.match(provider.provideTextDocumentContent(uris[0]), /no longer available/);
		assert.equal(provider.provideTextDocumentContent(uris[5]), 'report 5');
	});
});

describe('createRequestFetch (the probe\'s transport inside VS Code)', () => {
	test('sends the headers, returns status and body, and handles a 204', async () => {
		const seen: http.IncomingHttpHeaders[] = [];
		const server = http.createServer((req, res) => {
			seen.push(req.headers);
			if (req.url === '/empty') { res.writeHead(204); res.end(); return; }
			res.writeHead(404, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ message: 'Not Found' }));
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			const fetchFn = createRequestFetch(http.request as unknown as Parameters<typeof createRequestFetch>[0]);
			const notFound = await fetchFn(`${base}/missing`, { headers: { 'User-Agent': 'probe-test', Authorization: 'Bearer x' } });
			assert.equal(notFound.status, 404);
			assert.deepEqual(await notFound.json(), { message: 'Not Found' });
			assert.equal(seen[0]['user-agent'], 'probe-test');
			assert.equal(seen[0].authorization, 'Bearer x');
			const empty = await fetchFn(`${base}/empty`);
			assert.equal(empty.status, 204);
			assert.equal(await empty.text(), '');
		} finally {
			await new Promise(resolve => server.close(resolve));
		}
	});

	test('follows a same-origin redirect (a renamed repository), never one to another host', async () => {
		const seen: { url?: string; auth?: string }[] = [];
		const server = http.createServer((req, res) => {
			seen.push({ url: req.url, auth: req.headers.authorization });
			if (req.url === '/repos/old/name') { res.writeHead(301, { Location: '/repositories/42' }); res.end(); return; }
			if (req.url === '/away') { res.writeHead(302, { Location: 'http://example.invalid/steal' }); res.end(); return; }
			if (req.url === '/loop') { res.writeHead(301, { Location: '/loop' }); res.end(); return; }
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ id: 42 }));
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			const fetchFn = createRequestFetch(http.request as unknown as Parameters<typeof createRequestFetch>[0]);
			const headers = { Authorization: 'Bearer x' };
			const moved = await fetchFn(`${base}/repos/old/name`, { headers });
			assert.equal(moved.status, 200);
			assert.deepEqual(await moved.json(), { id: 42 });
			assert.deepEqual(seen.map(s => s.url), ['/repos/old/name', '/repositories/42']);
			assert.equal(seen[1].auth, 'Bearer x');
			const away = await fetchFn(`${base}/away`, { headers });
			assert.equal(away.status, 302, 'a cross-origin redirect is returned, not followed');
			seen.length = 0;
			const loop = await fetchFn(`${base}/loop`, { headers });
			assert.equal(loop.status, 301, 'redirects stop after a few hops');
			assert.equal(seen.length, 4);
		} finally {
			server.closeAllConnections();
			await new Promise(resolve => server.close(resolve));
		}
	});

	test('a redirect whose body never ends does not keep its connection open', async () => {
		let redirectSocketClosed = false;
		const server = http.createServer((req, res) => {
			if (req.url === '/repos/old/name') {
				req.socket.on('close', () => { redirectSocketClosed = true; });
				res.writeHead(301, { Location: '/repositories/42' });
				res.write('partial body that never ends');
				return;
			}
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end('{"id":42}');
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			const fetchFn = createRequestFetch(http.request as unknown as Parameters<typeof createRequestFetch>[0]);
			const response = await fetchFn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/repos/old/name`);
			assert.equal(response.status, 200);
			await new Promise(resolve => setTimeout(resolve, 50));
			assert.equal(redirectSocketClosed, true, 'the unfinished redirect response was closed');
		} finally {
			server.closeAllConnections();
			await new Promise(resolve => server.close(resolve));
		}
	});

	test('no redirect is followed once the probe is cancelled', async () => {
		const urls: (string | undefined)[] = [];
		let cancelled = false;
		const server = http.createServer((req, res) => {
			urls.push(req.url);
			cancelled = true; // e.g. the user signs out while the first request is pending
			res.writeHead(301, { Location: '/repositories/42' });
			res.end();
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			const fetchFn = createRequestFetch(http.request as unknown as Parameters<typeof createRequestFetch>[0], () => cancelled);
			const response = await fetchFn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/repos/old/name`, { headers: { Authorization: 'Bearer x' } });
			assert.equal(response.status, 301, 'the redirect is returned, not followed');
			assert.deepEqual(urls, ['/repos/old/name'], 'no authenticated request after the cancel');
		} finally {
			server.closeAllConnections();
			await new Promise(resolve => server.close(resolve));
		}
	});

	test('a malformed redirect Location is returned unfollowed, not thrown', async () => {
		const server = http.createServer((_req, res) => { res.writeHead(301, { Location: 'http://[' }); res.end(); });
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			const fetchFn = createRequestFetch(http.request as unknown as Parameters<typeof createRequestFetch>[0]);
			const response = await fetchFn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/repos/a/b`);
			assert.equal(response.status, 301);
		} finally {
			server.closeAllConnections();
			await new Promise(resolve => server.close(resolve));
		}
	});

	test('a 200 whose body drops or stalls keeps its status in the probe result', async () => {
		// The Response must resolve on headers: waiting for the body would report "no response".
		const server = http.createServer((req, res) => {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.flushHeaders();
			res.write('{"summaries": [');
			if (req.url?.includes('memory')) { setTimeout(() => res.socket?.destroy(), 50); } // dropped mid-body
			// otherwise: the body stalls and never ends
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			const transport = createRequestFetch(http.request as unknown as Parameters<typeof createRequestFetch>[0]);
			// Send the probe's two fixed URLs to the local server instead.
			const fetchFn = ((url: string, init?: RequestInit) => transport(url.includes('memory') ? `${base}/memory` : `${base}/dreams`, init)) as typeof fetch;
			const result = await probeCopilotDreams({ token: TOKEN, fetchFn, timeoutMs: 500 });
			assert.equal(result.memoryEnabled.status, 200);
			assert.match(result.memoryEnabled.error ?? '', /^Response body could not be read: /);
			assert.equal(result.userDreams.status, 200);
			assert.match(result.userDreams.error ?? '', /^Response body could not be read: No response within \d+ s\.$/);
		} finally {
			server.closeAllConnections();
			await new Promise(resolve => server.close(resolve));
		}
	});

	test('probe requests carry a User-Agent, which GitHub requires', async () => {
		const agents: (string | null)[] = [];
		const fetchFn = (async (_url: string, init?: RequestInit) => {
			agents.push(new Headers(init?.headers).get('user-agent'));
			return new Response('{}', { status: 404 });
		}) as typeof fetch;
		await probeCopilotDreams({ token: TOKEN, fetchFn });
		assert.equal(agents.length, 2);
		assert.ok(agents.every(agent => agent === 'ai-engineering-fluency'));
	});
});

const REPO_TOKEN = 'gho_repo_scope_test_token';
const RESULT_422: DreamsProbeResult = {
	...RESULT,
	repository: { slug: 'octo/repo', lookup: { url: 'https://example.test/repos/octo/repo', status: 200, data: { id: 42 } } },
	repositoryDreams: { url: 'https://example.test/dreams?repository_ids=42', status: 422, error: '{"message":"repository_ids includes repositories that do not exist or that you cannot access."}' },
};
const REPO_RUNS = {
	url: 'https://example.test/dreams?repository_ids=42',
	status: 200,
	data: { summaries: [{ run_id: 'run-repo', dream_type: 'repository_memory_curation', summary: 'Two memories added.' }], nextPageToken: null, unavailableRepositoryIds: [], isUserUnavailable: false },
};

function retryHarness(options: { confirm?: boolean; account?: string; sessionRemoved?: boolean; disconnectDuringRetry?: boolean; result?: DreamsProbeResult } = {}) {
	(vscode as any).__mock.reset();
	const h = createHarness();
	const retry = { confirmed: 0, reasons: [] as string[], sessions: 0, requests: [] as Array<{ token: string; repositoryId?: number; repoSlug?: string }> };
	let onChanged: (() => void) | undefined;
	h.deps.probe = async () => options.result ?? RESULT_422;
	h.deps.watchSessions = cb => { onChanged = cb; return { dispose: () => { /* nothing */ } }; };
	h.deps.isCurrentSession = async () => !options.sessionRemoved;
	h.deps.confirmRepoScopeRetry = async (_slug, reason) => { retry.confirmed++; retry.reasons.push(reason); return options.confirm ?? true; };
	h.deps.getRepoScopedSession = async () => {
		retry.sessions++;
		// Adding the repo sign-in is itself a change to the sign-ins.
		onChanged?.();
		return { id: 'session-repo', accessToken: REPO_TOKEN, account: { label: options.account ?? 'octocat' } };
	};
	h.deps.probeRepository = async opts => {
		retry.requests.push({ token: opts.token, ...(opts.repositoryId !== undefined ? { repositoryId: opts.repositoryId } : { repoSlug: opts.repoSlug }) });
		if (options.disconnectDuringRetry) { h.host.github._githubSignedOutByUser = true; }
		return opts.repoSlug !== undefined
			? { lookup: { url: 'https://example.test/repos/octo/private', status: 200, data: { id: 7 } }, call: REPO_RUNS }
			: { call: REPO_RUNS };
	};
	const report = () => h.calls.shown.length ? h.provider.provideTextDocumentContent(h.calls.shown[0]) : undefined;
	return { h, retry, report };
}

describe('copilotDreamsProbe command: retry with the repo permission after a 422', { concurrency: false }, () => {
	test('a confirmed retry sends only the repository request with the repo sign-in and reports it', async () => {
		const { h, retry, report } = retryHarness();
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(retry.confirmed, 1);
		assert.deepEqual(retry.requests, [{ token: REPO_TOKEN, repositoryId: 42 }]);
		assert.deepEqual(retry.reasons, ['runs-422']);
		const content = report();
		assert.ok(content, 'the report is shown: adding the repo sign-in is not read as a sign-out');
		assert.match(content, /### Retried with the `repo` permission/);
		assert.match(content, /Two memories added\./);
		assert.ok(h.logs.some(l => l.endsWith('repoDreamsWithRepoPermission=200')));
		assert.ok(![...h.logs, content].some(text => text.includes(TOKEN) || text.includes(REPO_TOKEN)));
	});

	test('declining the retry asks for no sign-in and sends nothing more', async () => {
		const { h, retry, report } = retryHarness({ confirm: false });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(retry.sessions, 0);
		assert.equal(retry.requests.length, 0);
		assert.match(report() ?? '', /Not retried: you did not choose to retry/);
	});

	test('no 422 means no retry is offered', async () => {
		const { h, retry, report } = retryHarness({ result: { ...RESULT_422, repositoryDreams: { ...REPO_RUNS } } });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(retry.confirmed, 0);
		assert.doesNotMatch(report() ?? '', /Retried with the `repo` permission/);
	});

	test('a repo sign-in for another account is not used', async () => {
		const { h, retry, report } = retryHarness({ account: 'someone-else' });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(retry.requests.length, 0);
		assert.match(report() ?? '', /different GitHub account/);
	});

	test('the probe\'s own session removed during the repo sign-in stops the probe and shows nothing', async () => {
		const { h, retry } = retryHarness({ sessionRemoved: true });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(retry.requests.length, 0);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(h.logs.some(l => l.includes('stopped after the repo-permission sign-in')));
	});

	test('a disconnect during the retried request discards the result and shows nothing', async () => {
		const { h, retry } = retryHarness({ disconnectDuringRetry: true });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(retry.requests.length, 1);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(h.logs.some(l => l.includes('discarded the repo-permission result')));
	});

	test('a repository the read:user sign-in cannot see (404 lookup) is looked up again with the repo sign-in', async () => {
		const RESULT_404: DreamsProbeResult = {
			...RESULT,
			repository: { slug: 'octo/private', lookup: { url: 'https://example.test/repos/octo/private', status: 404, error: '{"message":"Not Found"}' } },
		};
		const { h, retry, report } = retryHarness({ result: RESULT_404 });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.deepEqual(retry.reasons, ['lookup-404']);
		assert.deepEqual(retry.requests, [{ token: REPO_TOKEN, repoSlug: 'octo/private' }]);
		const content = report() ?? '';
		assert.match(content, /### Retried with the `repo` permission\n\nRepository id lookup: `GET https:\/\/example\.test\/repos\/octo\/private` → \*\*HTTP 200\*\*/);
		assert.match(content, /Two memories added\./);
		assert.ok(h.logs.some(l => l.endsWith('lookupWithRepoPermission=200, repoDreamsWithRepoPermission=200')));
	});

	test('a lookup that failed for another reason (no response, 403) is not retried', async () => {
		for (const status of [undefined, 403]) {
			const { h, retry } = retryHarness({ result: { ...RESULT, repository: { slug: 'octo/repo', lookup: { url: 'u', status, error: 'x' } } } });
			await runCopilotDreamsProbe(h.host, h.provider, h.deps);
			assert.equal(retry.confirmed, 0, `status ${status}`);
		}
	});
});
