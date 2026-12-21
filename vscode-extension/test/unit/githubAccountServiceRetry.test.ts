import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { authStub } from './githubAuthShimSetup';
import * as vscode from 'vscode';
import { GitHubAccountService, type GitHubAccountServiceHost } from '../../src/services/githubAccountService';

/** Only what retryFailedPlanLookup() touches; everything else would throw if reached. */
function makeService(): { service: GitHubAccountService; loads: number[] } {
	const host = { log: () => undefined } as unknown as GitHubAccountServiceHost;
	const service = new GitHubAccountService(host);
	// The binding a session obtained against github.com with no Enterprise host configured gets.
	(service as unknown as { _githubSessionBinding: string })._githubSessionBinding = 'github|';
	const loads: number[] = [];
	(service as unknown as { loadAndLogCopilotPlanInfo: () => Promise<void> }).loadAndLogCopilotPlanInfo = async () => { loads.push(Date.now()); };
	return { service, loads };
}

const SESSION = { accessToken: 't', account: { id: 'a1', label: 'octocat' }, id: 's', scopes: [] };

test('retryFailedPlanLookup: retries a failed plan lookup, at most every five minutes', () => {
	const { service, loads } = makeService();
	service.githubSession = SESSION;
	service.lookupHealth.recordFailure('plan', { error: 'No response for 20.0s' });
	service.retryFailedPlanLookup(1_000_000);
	assert.equal(loads.length, 1, 'a failure after the network recovers gets another try');
	service.retryFailedPlanLookup(1_000_000 + 60_000);
	assert.equal(loads.length, 1, 'not again within five minutes');
	service.retryFailedPlanLookup(1_000_000 + 5 * 60_000);
	assert.equal(loads.length, 2);
});

test('retryFailedPlanLookup: nothing to retry without a plan failure or a session', () => {
	const { service, loads } = makeService();
	service.githubSession = SESSION;
	service.lookupHealth.recordFailure('repos', { statusCode: 403 });
	service.retryFailedPlanLookup(1_000_000);
	assert.equal(loads.length, 0, 'a repository failure is not the plan lookup');
	service.lookupHealth.recordFailure('plan', { statusCode: 401 });
	service.githubSession = undefined;
	service.retryFailedPlanLookup(2_000_000);
	assert.equal(loads.length, 0, 'signed out: nothing to retry');
});

test('retryFailedPlanLookup: never retries with a session obtained for another GitHub host', () => {
	const { service, loads } = makeService();
	service.githubSession = SESSION;
	(service as unknown as { _githubSessionBinding: string })._githubSessionBinding = 'github-enterprise|https://old.example';
	service.lookupHealth.recordFailure('plan', { error: 'No response for 20.0s' });
	service.retryFailedPlanLookup(1_000_000);
	assert.equal(loads.length, 0, 'the old host\'s token is not sent to the newly configured host');
});

test('syncSilentGitHubSession: a session answered across a GitHub host change is neither adopted nor returned', async () => {
	const api = vscode as unknown as { __mock: { setConfig(v: Record<string, unknown>): void } };
	const auth = authStub;
	const previousGetSession = auth.getSession;
	api.__mock.setConfig({});
	let resolveLookup!: (s: unknown) => void;
	auth.getSession = () => new Promise<unknown>((resolve) => { resolveLookup = resolve; });
	try {
		const { service } = makeService();
		const pending = service.syncSilentGitHubSession();
		// The Enterprise host is configured while the lookup for github.com is still pending.
		api.__mock.setConfig({ 'github-enterprise.uri': 'https://ghe.example.com' });
		resolveLookup(SESSION);
		assert.equal(await pending, undefined, 'the previous host\'s session is not returned');
		assert.equal(service.githubSession, undefined, 'and not adopted');
	} finally {
		auth.getSession = previousGetSession;
		api.__mock.setConfig({});
	}
});
