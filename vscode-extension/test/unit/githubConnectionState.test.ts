import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
	buildGitHubConnectionState,
	classifyGitHubLookupFailure,
	deriveGitHubConnectionStatus,
	gitHubConnectionStateKey,
	GitHubLookupHealth,
	nextRepoLookupRetry,
	repoRetryDecision,
	repoRetryDelayMs,
	retainedDismissalKey,
	sanitizeGitHubConnectionState,
	summarizeRepoLookupOutcome,
} from '../../src/githubConnectionState';
import {
	GITHUB_AUTH_VIEW_INDEX_ENTRY,
	githubConnectionBarHtml,
	githubConnectionBarInnerHtml,
	githubConnectionBarMessage,
} from '../../src/webview/shared/githubConnectionBar';
import { billingEmptyStateKeys, billingTabBodyHtml } from '../../src/webview/usage/billingCoverage';
import { initializeWebviewLocalization } from '../../src/webview/shared/localization';

initializeWebviewLocalization({});

/** Read through a call so assertions on `failure` don't narrow it for the lines after them. */
const kindOf = (health: GitHubLookupHealth): string | undefined => health.failure?.kind;

describe('classifyGitHubLookupFailure', () => {
	test('401 and its messages are unauthorized', () => {
		assert.equal(classifyGitHubLookupFailure({ statusCode: 401 }), 'unauthorized');
		assert.equal(classifyGitHubLookupFailure({ error: 'HTTP 401' }), 'unauthorized');
		assert.equal(classifyGitHubLookupFailure({ error: 'Bad credentials' }), 'unauthorized');
	});

	test('403 is forbidden', () => {
		assert.equal(classifyGitHubLookupFailure({ statusCode: 403, error: 'Resource protected by organization SAML enforcement' }), 'forbidden');
		assert.equal(classifyGitHubLookupFailure({ error: 'HTTP 403' }), 'forbidden');
	});

	test('the request helpers\' timeout messages are timeouts', () => {
		assert.equal(classifyGitHubLookupFailure({ error: 'No response for 15.0s (socket inactivity limit 15s)' }), 'timeout');
		assert.equal(classifyGitHubLookupFailure({ error: 'Fetching PRs for a/b page 1 timed out after 20000ms' }), 'timeout');
	});

	test('connection errors are network failures', () => {
		assert.equal(classifyGitHubLookupFailure({ error: 'Connection failed after 0.1s (ENOTFOUND): getaddrinfo ENOTFOUND api.github.com' }), 'network');
		assert.equal(classifyGitHubLookupFailure({ error: 'Connection failed after 2.0s (ECONNREFUSED): connect' }), 'network');
	});

	test('a 404, a parse error or nothing at all is not a connection problem', () => {
		assert.equal(classifyGitHubLookupFailure({ statusCode: 404, error: 'Repo not found or not accessible with current token' }), undefined);
		assert.equal(classifyGitHubLookupFailure({ error: 'Unexpected response format' }), undefined);
		assert.equal(classifyGitHubLookupFailure({}), undefined);
	});
});

describe('GitHubLookupHealth', () => {
	test('a classified failure is recorded and a success from the same source clears it', () => {
		const health = new GitHubLookupHealth();
		assert.equal(health.recordFailure('plan', { error: 'No response for 15.0s' }), true);
		assert.equal(kindOf(health), 'timeout');
		assert.equal(health.recordFailure('plan', { error: 'No response for 15.0s' }), false, 'same kind again is no change');
		assert.equal(health.recordFailure('plan', { statusCode: 401 }), true, 'a different kind is a change');
		assert.equal(kindOf(health), 'unauthorized');
		assert.equal(health.recordSuccess('plan'), true);
		assert.equal(kindOf(health), undefined);
		assert.equal(health.recordSuccess('plan'), false);
	});

	test('one source recovering does not clear the other source\'s failure', () => {
		// A successful PR pass must not turn Billing's "could not load" into "no data yet" while
		// the budget call is still failing.
		const health = new GitHubLookupHealth();
		health.recordFailure('plan', { error: 'No response for 20.0s' });
		assert.equal(health.recordSuccess('repos'), false);
		assert.equal(kindOf(health), 'timeout');
		health.recordFailure('repos', { statusCode: 403 });
		assert.equal(kindOf(health), 'timeout', 'the budget call\'s failure is reported first');
		assert.equal(health.recordSuccess('plan'), true);
		assert.equal(kindOf(health), 'forbidden', 'the repository failure is still unresolved');
		assert.equal(health.recordSuccess('repos'), true);
		assert.equal(kindOf(health), undefined);
	});

	test('an unclassified failure without an HTTP status leaves the state alone', () => {
		const health = new GitHubLookupHealth();
		assert.equal(health.recordFailure('repos', { error: 'Unexpected response format' }), false);
		assert.equal(kindOf(health), undefined);
		health.recordFailure('repos', { statusCode: 403 });
		assert.equal(health.recordFailure('repos', { error: 'Unexpected response format' }), false);
		assert.equal(kindOf(health), 'forbidden');
	});

	test('a later non-connection HTTP answer (e.g. 404) clears that source\'s failure: GitHub is responding', () => {
		const health = new GitHubLookupHealth();
		assert.equal(health.recordFailure('plan', { statusCode: 404, error: 'HTTP 404' }), false, 'nothing to clear yet');
		health.recordFailure('plan', { error: 'No response for 20.0s' });
		health.recordFailure('repos', { statusCode: 401 });
		assert.equal(health.recordFailure('plan', { statusCode: 404, error: 'HTTP 404' }), true);
		assert.equal(health.hasFailure('plan'), false);
		assert.equal(kindOf(health), 'unauthorized', 'only its own source is cleared');
	});

	test('hasFailure reports per source', () => {
		const health = new GitHubLookupHealth();
		health.recordFailure('plan', { statusCode: 401 });
		assert.equal(health.hasFailure('plan'), true);
		assert.equal(health.hasFailure('repos'), false);
	});

	test('reset forgets every source\'s failure', () => {
		const health = new GitHubLookupHealth();
		health.recordFailure('plan', { statusCode: 401 });
		health.recordFailure('repos', { error: 'No response for 15.0s' });
		assert.equal(health.reset(), true);
		assert.equal(kindOf(health), undefined);
		assert.equal(health.reset(), false);
	});
});

describe('retainedDismissalKey', () => {
	test('a dismissal holds while its state lasts and is dropped once the state moves on', () => {
		assert.equal(retainedDismissalKey('lookups-failing:timeout', 'lookups-failing:timeout'), 'lookups-failing:timeout');
		assert.equal(retainedDismissalKey('lookups-failing:timeout', 'ok'), undefined, 'recovering drops it, so a later timeout shows again');
		assert.equal(retainedDismissalKey('signed-out', 'ok'), undefined, 'signing in drops it, so a later sign-out shows again');
		assert.equal(retainedDismissalKey(undefined, 'signed-out'), undefined);
	});
});

describe('deriveGitHubConnectionStatus and buildGitHubConnectionState', () => {
	test('signed out wins over any failure', () => {
		assert.deepEqual(deriveGitHubConnectionStatus(false, { kind: 'timeout', detail: 'x' }), { status: 'signed-out' });
	});

	test('signed in with a failure is lookups-failing, not a sign-in problem', () => {
		assert.deepEqual(deriveGitHubConnectionStatus(true, { kind: 'timeout', detail: 'x' }), { status: 'lookups-failing', failureKind: 'timeout' });
	});

	test('signed in without failures is ok', () => {
		assert.deepEqual(deriveGitHubConnectionStatus(true, undefined), { status: 'ok' });
	});

	test('a dismissal holds only for the state it was made in', () => {
		const timeout = { kind: 'timeout' as const, detail: 'x' };
		const dismissedKey = gitHubConnectionStateKey({ status: 'lookups-failing', failureKind: 'timeout' });
		assert.equal(buildGitHubConnectionState(true, timeout, dismissedKey).dismissed, true);
		assert.equal(buildGitHubConnectionState(true, { kind: 'unauthorized', detail: 'x' }, dismissedKey).dismissed, false, 'a new kind of failure shows again');
		assert.equal(buildGitHubConnectionState(false, undefined, dismissedKey).dismissed, false, 'signing out shows again');
		assert.equal(buildGitHubConnectionState(false, undefined, 'signed-out').dismissed, true);
		assert.equal(buildGitHubConnectionState(true, undefined, 'signed-out').dismissed, false, 'ok is never "dismissed"');
	});
});

describe('summarizeRepoLookupOutcome', () => {
	test('no repositories says nothing', () => {
		assert.equal(summarizeRepoLookupOutcome([]), undefined);
	});

	test('one repository listing cleanly means the connection works', () => {
		assert.deepEqual(summarizeRepoLookupOutcome([{ error: 'No response for 15.0s' }, {}]), { ok: true });
	});

	test('every repository failing with a connection error is a failure', () => {
		assert.deepEqual(
			summarizeRepoLookupOutcome([{ statusCode: 404, error: 'Repo not found or not accessible with current token' }, { error: 'No response for 15.0s' }]),
			{ ok: false, failure: { statusCode: undefined, error: 'No response for 15.0s' } },
		);
	});

	test('a 403 whose message does not say "403" (GitHub\'s "Forbidden", SAML enforcement) still counts, by its status', () => {
		const outcome = summarizeRepoLookupOutcome([
			{ statusCode: 403, error: 'Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.' },
			{ statusCode: 403, error: 'Forbidden' },
		]);
		assert.ok(outcome && !outcome.ok);
		const health = new GitHubLookupHealth();
		health.recordFailure('repos', outcome.failure);
		assert.equal(kindOf(health), 'forbidden');
	});

	test('only 404s never raise the warning: GitHub answered, so the pass counts as healthy', () => {
		assert.deepEqual(summarizeRepoLookupOutcome([{ statusCode: 404, error: 'Repo not found or not accessible with current token' }]), { ok: true });
	});

	test('unclassified failures with no HTTP status say nothing', () => {
		assert.equal(summarizeRepoLookupOutcome([{ error: 'Unexpected response format' }]), undefined);
	});
});

describe('sanitizeGitHubConnectionState', () => {
	test('accepts a host payload and drops anything else', () => {
		assert.deepEqual(sanitizeGitHubConnectionState({ status: 'lookups-failing', failureKind: 'forbidden', dismissed: true, extra: 1 }), { status: 'lookups-failing', failureKind: 'forbidden', dismissed: true });
		assert.deepEqual(sanitizeGitHubConnectionState({ status: 'signed-out', failureKind: '<script>' }), { status: 'signed-out', dismissed: false });
		assert.equal(sanitizeGitHubConnectionState({ status: 'nope' }), undefined);
		assert.equal(sanitizeGitHubConnectionState(null), undefined);
	});
});

describe('GitHub connection warning bar', () => {
	test('shows nothing when connected, dismissed or unknown', () => {
		assert.equal(githubConnectionBarMessage(undefined), undefined);
		assert.equal(githubConnectionBarMessage({ status: 'ok', dismissed: false }), undefined);
		assert.equal(githubConnectionBarMessage({ status: 'signed-out', dismissed: true }), undefined);
		assert.equal(githubConnectionBarInnerHtml({ status: 'ok', dismissed: false }), '');
		assert.match(githubConnectionBarHtml({ status: 'ok', dismissed: false }), /class="github-connection-bar-slot"><\/div>/, 'the empty slot stays as a mount point');
	});

	test('signed out: a sign-in message with the auth and dismiss buttons', () => {
		const html = githubConnectionBarInnerHtml({ status: 'signed-out', dismissed: false });
		assert.match(html, /Not signed in to GitHub/);
		assert.match(html, /data-github-bar-action="open-auth"/);
		assert.match(html, /data-github-bar-action="dismiss"/);
		assert.match(html, /data-status="signed-out"/);
	});

	test('failing lookups: says lookups are failing and why, never asks to sign in', () => {
		const cases: Array<[Parameters<typeof githubConnectionBarMessage>[0], RegExp]> = [
			[{ status: 'lookups-failing', failureKind: 'timeout', dismissed: false }, /timing out/],
			[{ status: 'lookups-failing', failureKind: 'network', dismissed: false }, /cannot connect/],
			[{ status: 'lookups-failing', failureKind: 'unauthorized', dismissed: false }, /HTTP 401/],
			[{ status: 'lookups-failing', failureKind: 'forbidden', dismissed: false }, /HTTP 403/],
		];
		for (const [state, reason] of cases) {
			const message = githubConnectionBarMessage(state)!;
			assert.equal(message.title, 'GitHub lookups are failing');
			assert.match(message.detail, reason);
			assert.match(message.detail, /You are signed in/);
		}
	});

	test('the auth button targets the Diagnostics › Settings › GitHub Auth View index entry', () => {
		assert.equal(GITHUB_AUTH_VIEW_INDEX_ENTRY, 'diagnostics.github');
	});
});

describe('Billing empty state', () => {
	test('the sign-in hint only when signed out', () => {
		assert.equal(billingEmptyStateKeys('signed-out').titleKey, 'usage.billing.signInRequired');
		const html = billingTabBodyHtml('', 'signed-out');
		assert.match(html, /GitHub authentication required/);
		assert.match(html, /data-empty-state="signed-out"/);
	});

	test('signed in with failing lookups: "could not load", no sign-in hint', () => {
		const html = billingTabBodyHtml('', 'lookups-failing');
		assert.match(html, /Could not load billing data from GitHub/);
		assert.doesNotMatch(html, /GitHub authentication required/);
	});

	test('signed in and working, or state not known yet: "no data yet", no sign-in hint', () => {
		for (const status of ['ok', undefined] as const) {
			const html = billingTabBodyHtml('', status);
			assert.match(html, /No billing data from GitHub yet/);
			assert.doesNotMatch(html, /GitHub authentication required/);
		}
	});
});

describe('repository lookup retry schedule', () => {
	const MIN = 60 * 1000;

	test('backs off 5, 10, 20, 40 minutes, then hourly', () => {
		assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => repoRetryDelayMs(n) / MIN), [5, 10, 20, 40, 60, 60]);
	});

	test('a failed pass waits for its retry, which then overrides the snapshot\'s freshness', () => {
		const retry = nextRepoLookupRetry(undefined, 'octocat', true, 0);
		assert.equal(repoRetryDecision(retry, 'octocat', 4 * MIN), 'wait', 'no back-to-back failing passes');
		assert.equal(repoRetryDecision(retry, 'octocat', 5 * MIN), 'due');
		const second = nextRepoLookupRetry(retry, 'octocat', true, 5 * MIN);
		assert.equal(second?.attempts, 2);
		assert.equal(second?.nextAt, 15 * MIN);
	});

	test('a healthy pass clears the schedule, and it never applies to another scope', () => {
		const retry = nextRepoLookupRetry(undefined, 'octocat', true, 0);
		assert.equal(nextRepoLookupRetry(retry, 'octocat', false, MIN), undefined);
		assert.equal(repoRetryDecision(retry, 'other-account', MIN), 'none');
		assert.equal(nextRepoLookupRetry(retry, 'other-account', true, 0)?.attempts, 1, 'attempts restart for a new scope');
	});
});
