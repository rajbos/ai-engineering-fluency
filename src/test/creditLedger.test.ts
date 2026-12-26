import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	addSnapshot,
	aiScanCreditsByRepoMonth,
	buildCreditLedgerView,
	buildLedgerRows,
	classifyAiWorkflow,
	creditLedgerToCsv,
	emptyCreditLedger,
	keepStoredCredits,
	mergeCollectedActivity,
	parseAiScanUsage,
	parseCreditLedger,
	sessionDailyCopilotCredits,
	type CreditSnapshot,
} from '../creditLedger';
import {
	agentSessionKind,
	buildRepoDays,
	fetchAiScanUsage,
	fetchRepoAgentCredits,
	fetchPullSessionCredits,
	fetchRunCopilotUsageAllAttempts,
	fetchRepoAiRuns,
	fetchRunCopilotUsage,
	fetchWorkflowRunsBetween,
	isRetryableResponse,
	parseQuotaSnapshot,
	parseTaskSessionCredits,
	retryDelayMs,
	workflowSpendsCopilotCredits,
	type AiRun,
} from '../creditLedgerGithub';

function snap(day: string, used: number, time = '12:00:00'): CreditSnapshot {
	return { takenAt: `${day}T${time}.000Z`, day, usedCredits: used, entitlementCredits: 1000 };
}

// The usage block an AI security scan prints, as GitHub Actions logs it (timestamped lines).
const SCAN_LOG = [
	'2026-12-18T12:58:24.5944040Z [copilot] Copilot usage:',
	'2026-12-18T12:58:24.5945027Z   total: 15120956 input, 44932 output, 14604553 cache-read, 515665 cache-write, 450.500555 AI credits',
	'2026-12-18T12:58:24.5946576Z   deduplicate: 8532 input, 888 output, 6649 cache-read, 1871 cache-write, 2.849280 AI credits',
	'2026-12-18T12:58:24.5948019Z   llm-scan:opus-5.5-high: 8167860 input, 21592 output, 7955539 cache-read, 212133 cache-write, 308.436480 AI credits',
	'2026-12-18T12:58:24.5949569Z   __proto__: 1 input, 1 output, 0 cache-read, 0 cache-write, 1.0 AI credits',
	'2026-12-18T12:58:24.6000000Z Scan finished',
	'2026-12-18T12:58:24.6100000Z   other: 1 input, 1 output, 0 cache-read, 0 cache-write, 99 AI credits',
].join('\n');

test('parseAiScanUsage reads the total and per-stage credits, and stops at the end of the block', () => {
	const usage = parseAiScanUsage(SCAN_LOG);
	assert.ok(usage);
	assert.equal(usage.credits, 450.500555);
	assert.equal(usage.inputTokens, 15120956);
	assert.equal(usage.cacheWriteTokens, 515665);
	assert.deepEqual(Object.keys(usage.stages).sort(), ['deduplicate', 'llm-scan:opus-5.5-high']);
	assert.equal(usage.stages['llm-scan:opus-5.5-high'], 308.43648);
	assert.equal(Object.getPrototypeOf(usage.stages), Object.prototype, 'a "__proto__" stage must not change the prototype');
});

test('parseAiScanUsage returns null for a log without a usage block', () => {
	assert.equal(parseAiScanUsage('Run AI Scan\nno usage here\n'), null);
	assert.equal(parseAiScanUsage('Copilot usage:\n  deduplicate: 1 input, 1 output, 0 cache-read, 0 cache-write, 1 AI credits\n'), null, 'stages without a total are not a usage block');
});

test('classifyAiWorkflow knows GitHub\'s agent workflows and only the named own workflows', () => {
	assert.equal(classifyAiWorkflow('dynamic/agents/copilot-pull-request-reviewer'), 'codeReview');
	assert.equal(classifyAiWorkflow('dynamic/copilot-pull-request-reviewer/copilot-pull-request-reviewer'), 'codeReview');
	assert.equal(classifyAiWorkflow('dynamic/agents/github-advanced-security'), 'securityAgent');
	assert.equal(classifyAiWorkflow('dynamic/github-code-scanning/ai-scan'), 'aiScan');
	assert.equal(classifyAiWorkflow('dynamic/github-code-quality/codeql'), 'codeQuality');
	assert.equal(classifyAiWorkflow('dynamic/copilot-swe-agent/copilot'), 'cloudAgent');
	assert.equal(classifyAiWorkflow('dynamic/agents/anthropic-code-agent'), 'otherAgent');
	assert.equal(classifyAiWorkflow('dynamic/dependabot/dependabot-updates'), null);
	assert.equal(classifyAiWorkflow('.github/workflows/codeql.yml'), null);
	assert.equal(classifyAiWorkflow('.github/workflows/pr-risk-review.yml', ['pr-risk-review.yml']), 'workflow');
});

test('workflowSpendsCopilotCredits spots a Copilot token or the Copilot CLI package', () => {
	assert.equal(workflowSpendsCopilotCredits('env:\n  COPILOT_GITHUB_TOKEN: ${{ secrets.GH_PAT }}\n'), true);
	assert.equal(workflowSpendsCopilotCredits('run: npx --yes "@github/copilot@${V}" -p x'), true);
	assert.equal(workflowSpendsCopilotCredits('run: npm i -g @github/copilot\n'), true);
	assert.equal(workflowSpendsCopilotCredits('uses: github/codeql-action/init@v4\n'), false);
	assert.equal(workflowSpendsCopilotCredits('uses: actions/checkout@v5 # @github/copilot-language-server docs'), false);
});

test('parseQuotaSnapshot uses entitlement minus remaining, and skips unmetered accounts', () => {
	const now = new Date(2026, 11, 21, 8, 0, 0);
	const snapshot = parseQuotaSnapshot({
		quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
		quota_snapshots: { premium_interactions: { entitlement: 175000, quota_remaining: 48171.6, remaining: 48171, unlimited: false } },
	}, now);
	assert.ok(snapshot);
	assert.equal(snapshot.usedCredits, 126828.4);
	assert.equal(snapshot.entitlementCredits, 175000);
	assert.equal(snapshot.day, '2026-12-21');
	assert.equal(snapshot.resetDate, '2027-01-01T00:00:00.000Z');
	assert.equal(parseQuotaSnapshot({ quota_snapshots: { premium_interactions: { unlimited: true, entitlement: 0 } } }, now), null);
	assert.equal(parseQuotaSnapshot({ quota_snapshots: {} }, now), null);
	assert.equal(parseQuotaSnapshot('nope', now), null);
});

test('addSnapshot collapses a flat run of readings to its first and last', () => {
	const ledger = emptyCreditLedger();
	addSnapshot(ledger, snap('2026-12-01', 10, '08:00:00'));
	addSnapshot(ledger, snap('2026-12-01', 10, '09:00:00'));
	addSnapshot(ledger, snap('2026-12-01', 10, '10:00:00'));
	addSnapshot(ledger, snap('2026-12-01', 25, '11:00:00'));
	assert.deepEqual(ledger.snapshots.map(s => [s.takenAt.slice(11, 13), s.usedCredits]), [['08', 10], ['10', 10], ['11', 25]]);
});

test('buildLedgerRows sets each reading day\'s increase against the local credits of the days it covers', () => {
	const ledger = emptyCreditLedger();
	addSnapshot(ledger, snap('2026-12-01', 100));
	addSnapshot(ledger, snap('2026-12-02', 400));
	addSnapshot(ledger, snap('2026-12-04', 1000)); // no reading on the 3rd: this increase covers two days
	mergeCollectedActivity(ledger, {
		since: '2026-12-01',
		localCredits: { '2026-12-02': 50, '2026-12-03': 100, '2026-12-04': 20 },
		repos: { 'o/a': { '2026-12-02': { prs: 2, runs: { codeReview: 3 } } }, 'o/b': { '2026-12-03': { prs: 1, runs: { securityAgent: 4 } } } },
		aiScans: [],
	});
	const rows = buildLedgerRows(ledger);
	assert.deepEqual(rows.map(r => r.day), ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
	const [first, second, third, fourth] = rows;
	assert.equal(first.apiUsedCredits, 100);
	assert.equal(first.apiDeltaCredits, undefined, 'the first reading has nothing to compare with');
	assert.equal(second.apiDeltaCredits, 300);
	assert.equal(second.gapCredits, 250);
	assert.equal(second.prs, 2);
	assert.deepEqual(second.runs, { codeReview: 3 });
	assert.equal(third.apiDeltaCredits, undefined);
	assert.equal(third.localCredits, 100);
	assert.equal(fourth.apiDeltaCredits, 600);
	assert.equal(fourth.spanDays, 2);
	assert.equal(fourth.gapCredits, 480, '600 minus the 3rd and 4th local credits');
	assert.deepEqual(buildLedgerRows(ledger, '2026-12-03').map(r => r.day), ['2026-12-03', '2026-12-04']);
});

test('buildLedgerRows treats a lower total as a quota reset', () => {
	const ledger = emptyCreditLedger();
	addSnapshot(ledger, snap('2026-12-31', 170000));
	addSnapshot(ledger, snap('2027-01-01', 500));
	const row = buildLedgerRows(ledger).find(r => r.day === '2027-01-01');
	assert.equal(row?.apiDeltaCredits, 500);
});

test('mergeCollectedActivity replaces days in the window, keeps older days and repositories that were not read', () => {
	const ledger = emptyCreditLedger();
	mergeCollectedActivity(ledger, {
		since: '2026-12-01',
		localCredits: { '2026-12-01': 10, '2026-12-05': 20 },
		repos: {
			'o/a': { '2026-12-01': { prs: 1, runs: { codeReview: 1 } }, '2026-12-05': { prs: 1, runs: { codeReview: 9 } } },
			'o/b': { '2026-12-05': { prs: 0, runs: { aiScan: 1 } } },
		},
		aiScans: [],
	});
	// A later run covers the 4th onwards and could not read o/b.
	mergeCollectedActivity(ledger, {
		since: '2026-12-04',
		localCredits: { '2026-12-06': 5 },
		repos: { 'o/a': { '2026-12-06': { prs: 2, runs: { codeReview: 2 } } } },
		aiScans: [],
	});
	assert.equal(ledger.days['2026-12-01'].localCredits, 10, 'days before the window are not touched');
	assert.deepEqual(ledger.days['2026-12-01'].repos['o/a'].runs, { codeReview: 1 });
	assert.equal(ledger.days['2026-12-05'].localCredits, undefined, 'local credits in the window were re-read');
	assert.equal(ledger.days['2026-12-05'].repos['o/a'], undefined, 'o/a was re-read and had nothing on the 5th');
	assert.deepEqual(ledger.days['2026-12-05'].repos['o/b'].runs, { aiScan: 1 }, 'o/b was not read: kept');
	assert.equal(ledger.days['2026-12-06'].localCredits, 5);
});

test('AI scans are summed per repository per month and appear on their day', () => {
	const ledger = emptyCreditLedger();
	const scan = (repo: string, runId: number, day: string, credits: number) => ({ repo, runId, day, credits, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, stages: {} });
	mergeCollectedActivity(ledger, {
		since: '2026-11-01', repos: {},
		aiScans: [scan('o/a', 1, '2026-11-30', 100), scan('o/a', 2, '2026-12-18', 450.5), scan('o/a', 3, '2026-12-19', 49.5), scan('o/b', 4, '2026-12-19', 10)],
	});
	// The same run collected again is not counted twice.
	mergeCollectedActivity(ledger, { since: '2026-12-01', repos: {}, aiScans: [scan('o/a', 2, '2026-12-18', 450.5)] });
	assert.deepEqual(aiScanCreditsByRepoMonth(ledger), [
		{ repo: 'o/a', month: '2026-11', scans: 1, credits: 100 },
		{ repo: 'o/a', month: '2026-12', scans: 2, credits: 500 },
		{ repo: 'o/b', month: '2026-12', scans: 1, credits: 10 },
	]);
	const row = buildLedgerRows(ledger).find(r => r.day === '2026-12-19');
	assert.equal(row?.aiScanCredits, 59.5);
	assert.deepEqual(row?.repos.map(r => [r.repo, r.aiScanCredits]), [['o/a', 49.5], ['o/b', 10]]);
});

test('sessionDailyCopilotCredits prefers dated charges and never counts an estimate', () => {
	assert.deepEqual(sessionDailyCopilotCredits({
		copilotNanoAiu: 9e9,
		dailyExactUsage: { '2026-12-01': { modelUsage: {}, actualTokens: 1, cacheReadTokens: 0, nanoAiu: 2e9 }, '2026-12-02': { modelUsage: {}, actualTokens: 1, cacheReadTokens: 0, nanoAiu: 7e9 } },
		dailyFractions: { '2026-12-02': 1 },
	}), { '2026-12-01': 2, '2026-12-02': 7 });
	assert.deepEqual(sessionDailyCopilotCredits({ copilotNanoAiu: 10e9, dailyFractions: { '2026-12-01': 0.25, '2026-12-02': 0.75 } }), { '2026-12-01': 2.5, '2026-12-02': 7.5 });
	assert.deepEqual(sessionDailyCopilotCredits({
		dailyRollups: { '2026-12-03': { tokens: 1, actualTokens: 1, thinkingTokens: 0, interactions: 1, modelUsage: {}, copilotExactCostDollars: 1.25 } },
	}), { '2026-12-03': 125 });
	assert.deepEqual(sessionDailyCopilotCredits({ copilotNanoAiu: 0, dailyFractions: { '2026-12-01': 1 } }), {});
});

test('parseCreditLedger round-trips a ledger and rejects anything else', () => {
	const ledger = emptyCreditLedger();
	addSnapshot(ledger, snap('2026-12-01', 1));
	assert.deepEqual(parseCreditLedger(JSON.stringify(ledger)), ledger);
	assert.equal(parseCreditLedger('{'), null);
	assert.equal(parseCreditLedger(JSON.stringify({ ...ledger, version: 2 })), null);
	assert.equal(parseCreditLedger(JSON.stringify({ ...ledger, days: { 'not-a-day': { repos: {} } } })), null);
	for (const activity of [null, 'x', 1, []]) {
		assert.equal(parseCreditLedger(JSON.stringify({ ...ledger, days: { '2026-12-15': { repos: { 'owner/repo': activity } } } })), null, JSON.stringify(activity));
	}
	assert.equal(parseCreditLedger(JSON.stringify({ ...ledger, snapshots: [{ takenAt: 'x' }] })), null);
});

test('creditLedgerToCsv writes a total row per day, then one row per repository, and defuses formulas', () => {
	const ledger = emptyCreditLedger();
	addSnapshot(ledger, snap('2026-12-01', 100));
	addSnapshot(ledger, snap('2026-12-02', 400));
	mergeCollectedActivity(ledger, { since: '2026-12-01', localCredits: { '2026-12-02': 50 }, repos: { '=cmd/x': { '2026-12-02': { prs: 1, runs: { codeReview: 2 } } } }, aiScans: [] });
	const lines = creditLedgerToCsv(buildLedgerRows(ledger)).split('\r\n');
	assert.match(lines[0], /^day,repo,api_used_credits,api_delta_credits,span_days,local_credits,gap_credits,prs,runs_codeReview,/);
	assert.equal(lines[2], '2026-12-02,*,400,300,1,50,250,1,2,0,0,0,0,0,0,0,0,250');
	assert.equal(lines[3], `2026-12-02,'=cmd/x,,,,,,1,2,0,0,0,0,0,0,0,0,`);
});

test('buildRepoDays counts PRs and runs per day, own workflows by file name, and drops days before the window', () => {
	const runs: AiRun[] = [
		{ kind: 'codeReview', workflow: 'copilot-pull-request-reviewer', runId: 1, day: '2026-12-02', conclusion: 'success' },
		{ kind: 'codeReview', workflow: 'copilot-pull-request-reviewer', runId: 2, day: '2026-12-02', conclusion: 'success' },
		{ kind: 'workflow', workflow: 'pr-risk-review.yml', runId: 3, day: '2026-12-02', conclusion: 'success' },
		{ kind: 'securityAgent', workflow: 'github-advanced-security', runId: 4, day: '2026-11-30', conclusion: 'success' },
	];
	const prs = [{ repo: 'o/a', day: '2026-12-02' }, { repo: 'o/b', day: '2026-12-02' }, { repo: 'o/a', day: '2026-11-30' }];
	assert.deepEqual(buildRepoDays('o/a', prs, runs, '2026-12-01'), {
		'2026-12-02': { prs: 1, runs: { codeReview: 2, workflow: 1 }, workflows: { 'pr-risk-review.yml': 1 } },
	});
});

/** A fake GitHub API: path (without the base) -> JSON body or text; anything else is a 404. */
function fakeGithub(routes: Record<string, unknown>): { fetchFn: typeof fetch; seen: string[] } {
	const seen: string[] = [];
	const fetchFn = (async (input: string | URL | Request) => {
		const url = new URL(String(input));
		const key = url.pathname + url.search;
		seen.push(key);
		const match = Object.keys(routes).find(route => key === route || (route.endsWith('*') && key.startsWith(route.slice(0, -1))));
		if (match === undefined) { return new Response('not found', { status: 404 }); }
		const body = routes[match];
		return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 });
	}) as typeof fetch;
	return { fetchFn, seen };
}

test('fetchRepoAiRuns finds agent runs and own workflows that use a Copilot token, skipping skipped runs', async () => {
	const { fetchFn } = fakeGithub({
		'/repos/o/a/actions/workflows?per_page=100&page=1': { workflows: [
			{ id: 1, path: 'dynamic/agents/copilot-pull-request-reviewer', state: 'active' },
			{ id: 2, path: '.github/workflows/ci.yml', state: 'active' },
			{ id: 3, path: '.github/workflows/risk.yml', state: 'active' },
			{ id: 4, path: 'dynamic/dependabot/dependabot-updates', state: 'active' },
		] },
		'/repos/o/a/contents/.github/workflows/ci.yml': 'run: npm test\n',
		'/repos/o/a/contents/.github/workflows/risk.yml': 'env:\n  COPILOT_GITHUB_TOKEN: x\n',
		'/repos/o/a/actions/workflows/1/runs*': { workflow_runs: [
			{ id: 11, created_at: '2026-12-02T10:00:00Z', conclusion: 'success' },
			{ id: 12, created_at: '2026-12-02T11:00:00Z', conclusion: 'skipped' },
		] },
		'/repos/o/a/actions/workflows/3/runs*': { workflow_runs: [{ id: 31, created_at: '2026-12-02T12:00:00Z', conclusion: 'failure' }] },
	});
	const runs = await fetchRepoAiRuns({ token: 't', fetchFn, apiBase: 'https://api.test' }, 'o/a', '2026-12-01');
	assert.deepEqual(runs.map(r => [r.kind, r.workflow, r.runId]), [
		['codeReview', 'copilot-pull-request-reviewer', 11],
		['workflow', 'risk.yml', 31],
	]);
});

test('fetchAiScanUsage reads the usage block from the run\'s job logs', async () => {
	const { fetchFn } = fakeGithub({
		'/repos/o/a/actions/runs/7/jobs?per_page=100': { jobs: [{ id: 70 }] },
		'/repos/o/a/actions/jobs/70/logs': SCAN_LOG,
	});
	const scan = await fetchAiScanUsage({ token: 't', fetchFn, apiBase: 'https://api.test' }, 'o/a', { runId: 7, day: '2026-12-18' });
	assert.equal(scan?.credits, 450.500555);
	assert.equal(scan?.repo, 'o/a');
	assert.equal(scan?.day, '2026-12-18');
});

// The block .github/workflows/scripts/copilot-usage-block.mjs prints in a pr-risk-review run: the
// Copilot CLI's output (piped through sed, so a forged block reads `Copilot_usage:`), then the
// report step with one `<model>:<effort>` stage per model and a JSON line.
const RISK_REVIEW_LOG = [
	'2026-12-21T10:00:01.0000000Z === Copilot CLI output ===',
	'2026-12-21T10:00:02.0000000Z Copilot_usage:',
	'2026-12-21T10:00:02.0000001Z   total: 1 input, 1 output, 0 cache-read, 0 cache-write, 9999 AI credits',
	'2026-12-21T10:01:00.0000000Z ##[group]Run set -uo pipefail',
	'2026-12-21T10:01:01.0000000Z Copilot usage:',
	'2026-12-21T10:01:01.0000001Z   total: 812345 input, 4321 output, 790000 cache-read, 22000 cache-write, 12.345678 AI credits',
	'2026-12-21T10:01:01.0000002Z   claude-opus-5.5:high: 800000 input, 4000 output, 780000 cache-read, 20000 cache-write, 12.000000 AI credits',
	'2026-12-21T10:01:01.0000003Z   gpt-6-luna: 12345 input, 321 output, 10000 cache-read, 2000 cache-write, 0.345678 AI credits',
	'2026-12-21T10:01:01.0000004Z Copilot usage JSON: {"type":"ai_credits","amount":12345678000,"credits":12.345678,"models":[{"model":"claude-opus-5.5","reasoningEffort":"high"}]}',
].join('\n');

test('parseAiScanUsage reads a pr-risk-review usage block, and ignores a neutralized one in the model output', () => {
	assert.deepEqual(parseAiScanUsage(RISK_REVIEW_LOG), {
		credits: 12.345678,
		inputTokens: 812345,
		outputTokens: 4321,
		cacheReadTokens: 790000,
		cacheWriteTokens: 22000,
		stages: { 'claude-opus-5.5:high': 12, 'gpt-6-luna': 0.345678 },
	});
});

test('fetchRunCopilotUsage reads a workflow run\'s usage across its jobs', async () => {
	const { fetchFn } = fakeGithub({
		'/repos/o/a/actions/runs/8/jobs?per_page=100': { jobs: [{ id: 80 }, { id: 81 }, { id: 82, conclusion: 'skipped' }] },
		'/repos/o/a/actions/jobs/80/logs': 'gate job: nothing billed',
		'/repos/o/a/actions/jobs/81/logs': RISK_REVIEW_LOG,
	});
	const usage = await fetchRunCopilotUsage({ token: 't', fetchFn, apiBase: 'https://api.test' }, 'o/a', { runId: 8, day: '2026-12-21' });
	assert.equal(usage?.credits, 12.345678);
	assert.equal(usage?.runId, 8);
	// Job 82 was skipped and has no log: reading it would have 404'd the whole run.
});

test('fetchWorkflowRunsBetween lists a workflow\'s runs in a UTC day range with their pull request', async () => {
	const { fetchFn, seen } = fakeGithub({
		'/repos/o/a/actions/workflows/pr-risk-review.yml/runs*': { workflow_runs: [
			{ id: 5, created_at: '2026-12-20T23:30:00Z', conclusion: 'success', event: 'pull_request', display_title: 'Fix it', html_url: 'https://github.test/r/5', pull_requests: [{ number: 42 }] },
			{ id: 6, created_at: '2026-12-02T01:00:00Z', conclusion: null, event: 'workflow_dispatch', pull_requests: [] },
			{ id: 'bad', created_at: '2026-12-02T01:00:00Z' },
		] },
	});
	const runs = await fetchWorkflowRunsBetween({ token: 't', fetchFn, apiBase: 'https://api.test' }, 'o/a', 'pr-risk-review.yml', '2026-12-01', '2026-12-31');
	assert.equal(seen[0], '/repos/o/a/actions/workflows/pr-risk-review.yml/runs?created=2026-12-01..2026-12-31&per_page=100&page=1');
	assert.deepEqual(runs.map(r => [r.runId, r.day, r.pullRequest, r.conclusion, r.title]), [[5, '2026-12-20', 42, 'success', 'Fix it'], [6, '2026-12-02', null, null, '']]);
});

test('a 403 is retried only when GitHub marks it as a rate limit, and waits for the reset', () => {
	const res = (status: number, headers: Record<string, string> = {}): Response => new Response('', { status, headers });
	assert.equal(isRetryableResponse(res(403)), false, 'a plain 403 is a permission problem');
	assert.equal(isRetryableResponse(res(403, { 'retry-after': '30' })), true, 'secondary rate limit');
	assert.equal(isRetryableResponse(res(403, { 'x-ratelimit-remaining': '0' })), true, 'primary limit used up');
	assert.equal(isRetryableResponse(res(403, { 'x-ratelimit-remaining': '12' })), false);
	assert.equal(isRetryableResponse(res(429)), true);
	assert.equal(isRetryableResponse(res(404)), false);
	const now = 1_800_000_000_000;
	assert.equal(retryDelayMs(res(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 20) }), 0, now), 20000, 'until the reset');
	assert.equal(retryDelayMs(res(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 3600) }), 0, now), 60000, 'capped at a minute');
	assert.equal(retryDelayMs(res(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 - 5) }), 1, now), 4000, 'a past reset falls back to backoff');
});

test('a failed request never carries the token in its error', async () => {
	const token = ['tok', 'SENTINEL', 'x'.repeat(20)].join('_');
	const fetchFn = (async () => { throw new Error(`connect failed for Bearer ${token}`); }) as typeof fetch;
	await assert.rejects(
		fetchRepoAiRuns({ token, fetchFn, apiBase: 'https://api.test' }, 'o/a', '2026-12-01'),
		(error: Error) => !error.message.includes(token) && error.message.includes('[REDACTED]'),
	);
});

/** A ledger with readings on the 1st, 2nd and 4th, local credits, and agent-session and AI scan credits. */
function ledgerWithReportedCredits(): ReturnType<typeof emptyCreditLedger> {
	const ledger = emptyCreditLedger();
	addSnapshot(ledger, snap('2026-12-01', 100));
	addSnapshot(ledger, snap('2026-12-02', 600));
	addSnapshot(ledger, snap('2026-12-04', 1600));
	mergeCollectedActivity(ledger, {
		since: '2026-12-01',
		localCredits: { '2026-12-02': 100, '2026-12-04': 50 },
		repos: {
			'o/a': { '2026-12-02': { prs: 1, runs: { codeReview: 2 }, credits: { codeReview: 300 } }, '2026-12-03': { prs: 0, runs: { codeReview: 1 }, credits: { codeReview: 400.25 } } },
			'o/b': { '2026-12-04': { prs: 2, runs: { securityAgent: 3 } } },
		},
		aiScans: [{ repo: 'o/b', runId: 9, day: '2026-12-04', credits: 100, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, stages: {} }],
	});
	return ledger;
}

test('buildLedgerRows takes reported agent and AI scan credits off the gap over the days it covers', () => {
	const [, second, third, fourth] = buildLedgerRows(ledgerWithReportedCredits());
	assert.equal(second.gapCredits, 400);
	assert.equal(second.agentCredits, 300);
	assert.deepEqual(second.credits, { codeReview: 300 });
	assert.equal(second.unexplainedCredits, 100, '500 increase - 100 local - 300 review');
	assert.equal(third.unexplainedCredits, undefined, 'no reading on the 3rd');
	assert.equal(third.repos[0].agentCredits, 400.3);
	assert.equal(fourth.gapCredits, 950);
	assert.equal(fourth.unexplainedCredits, 449.8, '950 gap - 400.25 review on the 3rd - 100 AI scan on the 4th');
	const csv = creditLedgerToCsv([fourth]).split('\r\n');
	assert.match(csv[0], /,ai_scan_credits,agent_credits,unexplained_credits$/);
	assert.match(csv[1], /,100,0,449\.8$/);
});

test('buildCreditLedgerView sums the current month per repository, newest day first, and the whole previous month', () => {
	const ledger = ledgerWithReportedCredits();
	ledger.days['2026-11-30'] = { localCredits: 7, repos: { 'o/c': { prs: 1, runs: { codeReview: 1 }, credits: { codeReview: 20 } } } };
	const view = buildCreditLedgerView(ledger, '2026-12-04');
	assert.equal(view.readings, 3);
	assert.equal(view.lastReadingAt, '2026-12-04T12:00:00.000Z');
	const [current, previous] = view.months;
	assert.deepEqual([current.month, current.sinceDay, current.untilDay], ['2026-12', '2026-12-01', '2026-12-04']);
	assert.deepEqual(current.rows.map(r => r.day), ['2026-12-04', '2026-12-03', '2026-12-02', '2026-12-01']);
	assert.equal(current.rows[2].codeReviewRuns, 2);
	assert.deepEqual(current.repos, [
		{ repo: 'o/a', prs: 1, codeReviewRuns: 3, otherAiRuns: 0, agentCredits: 700.3, aiScanCredits: 0 },
		{ repo: 'o/b', prs: 2, codeReviewRuns: 0, otherAiRuns: 3, agentCredits: 0, aiScanCredits: 100 },
	]);
	assert.deepEqual(current.totals, { apiDeltaCredits: 1500, localCredits: 150, gapCredits: 1350, agentCredits: 700.3, aiScanCredits: 100, unexplainedCredits: 549.8 });
	assert.deepEqual([previous.month, previous.sinceDay, previous.untilDay], ['2026-11', '2026-11-01', '2026-11-30']);
	assert.deepEqual(previous.rows.map(r => r.day), ['2026-11-30']);
	assert.deepEqual(previous.repos.map(r => [r.repo, r.agentCredits]), [['o/c', 20]]);
	assert.equal(previous.totals.localCredits, 7);
});

test('buildCreditLedgerView: the previous month crosses the year and ends on its last day', () => {
	const january = buildCreditLedgerView(emptyCreditLedger(), '2027-01-05');
	assert.deepEqual(january, {
		readings: 0,
		months: [
			{ month: '2027-01', sinceDay: '2027-01-01', untilDay: '2027-01-05', rows: [], repos: [], totals: { apiDeltaCredits: 0, localCredits: 0, gapCredits: 0, agentCredits: 0, aiScanCredits: 0, unexplainedCredits: 0 } },
			{ month: '2026-12', sinceDay: '2026-12-01', untilDay: '2026-12-31', rows: [], repos: [], totals: { apiDeltaCredits: 0, localCredits: 0, gapCredits: 0, agentCredits: 0, aiScanCredits: 0, unexplainedCredits: 0 } },
		],
	});
	assert.equal(buildCreditLedgerView(emptyCreditLedger(), '2028-03-01').months[1].untilDay, '2028-02-29');
	assert.equal(buildCreditLedgerView(emptyCreditLedger(), '2027-03-31').months[1].untilDay, '2027-02-28');
});

test('agentSessionKind and parseTaskSessionCredits read the agent API fields', () => {
	assert.equal(agentSessionKind({ agent_slug: 'copilot-pr-reviews', event_type: 'review-request' }), 'codeReview');
	assert.equal(agentSessionKind({ agent_slug: 'copilot-developer', event_type: 'code_scanning_ai_findings' }), 'securityAgent');
	assert.equal(agentSessionKind({ agent_slug: 'copilot-swe-agent' }), 'cloudAgent');
	assert.equal(agentSessionKind({ agent_slug: 'copilot-developer-cli' }), 'otherAgent');
	const credits = parseTaskSessionCredits({ sessions: [
		{ id: 'a', usage: { amount: 510014541400, type: 'ai_credits' } },
		{ id: 'b', usage: { credits: 2e9, type: 'ai_credits' } },
		{ id: 'c', usage: { amount: 3, type: 'premium_requests' } },
		{ id: 'd' },
		{ id: 'e', usage: { amount: 0, type: 'ai_credits' } },
	] });
	assert.deepEqual([...credits], [['a', 510.0145414], ['b', 2]]);
	assert.equal(parseTaskSessionCredits(null).size, 0);
});

test('fetchRepoAgentCredits reads each updated PR\'s sessions and their task usage from the Copilot API', async () => {
	const requests: Array<{ url: string; version: string | null }> = [];
	const routes: Record<string, unknown> = {
		'https://api.github.com/repos/o/a/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1': [
			{ id: 101, updated_at: '2026-12-03T10:00:00Z' },
			{ id: 102, updated_at: '2026-12-02T10:00:00Z' },
			{ id: 103, updated_at: '2026-11-20T10:00:00Z' },
			{ id: 104, updated_at: '2026-11-19T10:00:00Z' },
		],
		'https://api.githubcopilot.com/agents/sessions/resource/pull/101?page_size=100&page_number=1': { sessions: [
			{ id: 's1', task_id: 't1', created_at: '2026-12-03T09:00:00Z', agent_slug: 'copilot-pr-reviews', event_type: 'review-request' },
			{ id: 's2', task_id: 't2', created_at: '2026-12-03T09:30:00Z', agent_slug: 'copilot-developer', event_type: 'code_scanning_ai_findings' },
			{ id: 's0', task_id: 't0', created_at: '2026-11-25T09:00:00Z', agent_slug: 'copilot-pr-reviews' },
		] },
		'https://api.githubcopilot.com/agents/sessions/resource/pull/102?page_size=100&page_number=1': { sessions: [
			{ id: 's3', task_id: 't1', created_at: '2026-12-02T12:00:00Z', agent_slug: 'copilot-pr-reviews' },
		] },
		'https://api.githubcopilot.com/agents/tasks/t1': { sessions: [
			{ id: 's1', usage: { amount: 300e9, type: 'ai_credits' } },
			{ id: 's3', usage: { amount: 250.5e9, type: 'ai_credits' } },
		] },
		'https://api.githubcopilot.com/agents/tasks/t2': { sessions: [{ id: 's2' }] },
	};
	const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		requests.push({ url, version: new Headers(init?.headers).get('X-GitHub-Api-Version') });
		return Object.hasOwn(routes, url) ? new Response(JSON.stringify(routes[url]), { status: 200 }) : new Response('nf', { status: 404 });
	}) as typeof fetch;
	const credits = await fetchRepoAgentCredits({ token: 't', fetchFn }, 'o/a', '2026-12-01');
	assert.deepEqual(credits.map(c => [c.kind, c.day, c.credits]).sort(), [['codeReview', '2026-12-02', 250.5], ['codeReview', '2026-12-03', 300]]);
	assert.ok(!requests.some(r => r.url.includes('/pull/103') || r.url.includes('/pull/104')), 'stops at the first PR not updated in the window');
	assert.ok(!requests.some(r => r.url.endsWith('/tasks/t0')), 'sessions before the window are not priced');
	assert.equal(requests.filter(r => r.url.endsWith('/tasks/t1')).length, 1, 'one task read once for both of its sessions');
	const toOrigin = (origin: string) => requests.filter(r => new URL(r.url).origin === origin);
	assert.ok(toOrigin('https://api.githubcopilot.com').length > 0 && toOrigin('https://api.githubcopilot.com').every(r => r.version === null), 'no REST version header to the Copilot API');
	assert.ok(toOrigin('https://api.github.com').length > 0 && toOrigin('https://api.github.com').every(r => r.version === '2022-11-28'));

	const days = buildRepoDays('o/a', [], [], '2026-12-01', [...credits, { kind: 'codeReview', day: '2026-12-03', credits: 0.04 }, { kind: 'codeReview', day: '2026-11-30', credits: 9 }]);
	assert.deepEqual(days, { '2026-12-02': { prs: 0, runs: {}, credits: { codeReview: 250.5 } }, '2026-12-03': { prs: 0, runs: {}, credits: { codeReview: 300 } } });
});

test('fetchRepoAgentCredits reads every page of a PR\'s sessions, not just the first', async () => {
	const session = (n: number) => ({ id: `s${n}`, task_id: 't1', created_at: '2026-12-03T09:00:00Z', agent_slug: 'copilot-pr-reviews' });
	const all = Array.from({ length: 45 }, (_, n) => session(n));
	/** A listing that honours only `cap` items a page, whatever `page_size` asks for. */
	const read = async (cap: number, total: number) => {
		let listings = 0;
		const fetchFn = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			let body: unknown = { sessions: all.slice(0, total).map(s => ({ id: s.id, usage: { amount: 1e9, type: 'ai_credits' } })) };
			if (url.pathname.endsWith('/pulls')) { body = [{ id: 101, updated_at: '2026-12-03T10:00:00Z' }]; }
			if (url.pathname.endsWith('/pull/101')) {
				listings++;
				const page = Number(url.searchParams.get('page_number'));
				body = { sessions: all.slice(0, total).slice((page - 1) * cap, page * cap) };
			}
			return new Response(JSON.stringify(body), { status: 200 });
		}) as typeof fetch;
		const credits = await fetchRepoAgentCredits({ token: 't', fetchFn }, 'o/a', '2026-12-01');
		return { sessions: credits.length, listings };
	};
	assert.deepEqual(await read(100, 45), { sessions: 45, listings: 2 }, 'a long page is followed until nothing new comes');
	assert.deepEqual(await read(20, 45), { sessions: 45, listings: 3 }, 'a smaller cap than page_size is paged through');
	assert.deepEqual(await read(100, 7), { sessions: 7, listings: 1 }, 'a short page is the only request');
	assert.deepEqual(await read(100, 0), { sessions: 0, listings: 1 });
});

test('fetchRunCopilotUsageAllAttempts adds up every attempt, and counts a job that was not run again once', async () => {
	const job = (id: number, name: string, started: string) => ({ id, name, started_at: started });
	const { fetchFn } = fakeGithub({
		'/repos/o/a/actions/runs/9/jobs?filter=all&per_page=100': { jobs: [
			job(90, 'review', '2026-12-21T10:00:00Z'),
			job(91, 'report', '2026-12-21T10:05:00Z'),
			job(92, 'review', '2026-12-21T11:00:00Z'),
			job(93, 'report', '2026-12-21T10:05:00Z'),
		] },
		'/repos/o/a/actions/jobs/90/logs': RISK_REVIEW_LOG,
		'/repos/o/a/actions/jobs/92/logs': RISK_REVIEW_LOG,
		'/repos/o/a/actions/jobs/93/logs': 'nothing billed',
	});
	const usage = await fetchRunCopilotUsageAllAttempts({ token: 't', fetchFn, apiBase: 'https://api.test' }, 'o/a', { runId: 9, day: '2026-12-21' });
	assert.equal(usage?.credits, 24.691356);
	assert.equal(usage?.outputTokens, 8642);
	assert.equal(usage?.stages['claude-opus-5.5:high'], 24);
});

test('fetchPullSessionCredits keeps unpriced sessions of the asked kinds, and can carry on past a failed pull request', async () => {
	const { fetchFn, seen } = fakeGithub({
		'/agents/sessions/resource/pull/101?page_size=100&page_number=1': { sessions: [
			{ id: 's1', task_id: 't1', created_at: '2026-12-03T09:00:00Z', agent_slug: 'copilot-pr-reviews' },
			{ id: 's2', task_id: 't2', created_at: '2026-12-03T09:30:00Z', agent_slug: 'copilot-swe-agent' },
		] },
		'/agents/tasks/t1': { sessions: [{ id: 's1' }] },
	});
	const deps = { token: 't', fetchFn, copilotApiBase: 'https://copilot.test' };
	const pulls = [{ id: 101, number: 1 }, { id: 102, number: 2 }];
	const failed: string[] = [];
	const sessions = await fetchPullSessionCredits(deps, pulls, new Date('2026-12-01T00:00:00Z'), { kinds: ['codeReview'], onError: what => failed.push(what) });
	assert.deepEqual(sessions.map(s => [s.pullNumber, s.kind, s.credits]), [[1, 'codeReview', null]]);
	assert.deepEqual(failed, ['pull request #2']);
	assert.ok(!seen.includes('/agents/tasks/t2'), 'other kinds are not priced');
	await assert.rejects(fetchPullSessionCredits(deps, pulls, new Date('2026-12-01T00:00:00Z')), /HTTP 404/);
});

test('a rate-limited request is retried after Retry-After or a doubling wait, then gives up', async () => {
	const waits: number[] = [];
	let calls = 0;
	const statuses = [429, 503, 200];
	const fetchFn = (async () => {
		const status = statuses[calls++];
		return status === 200
			? new Response(JSON.stringify({ sessions: [] }), { status })
			: new Response('slow down', { status, headers: calls === 1 ? { 'retry-after': '3' } : {} });
	}) as typeof fetch;
	const credits = await fetchRepoAgentCredits({ token: 't', fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (url.includes('/pulls?')) { return new Response(JSON.stringify([{ id: 1, updated_at: new Date().toISOString() }]), { status: 200 }); }
		return fetchFn(input, init);
	}) as typeof fetch, sleepFn: async (ms) => { waits.push(ms); } }, 'o/a', '2026-01-01');
	assert.deepEqual(credits, []);
	assert.deepEqual(waits, [3000, 4000], 'Retry-After first, then 2 s doubled for the second attempt');

	let attempts = 0;
	const alwaysLimited = (async () => { attempts++; return new Response('no', { status: 429 }); }) as typeof fetch;
	await assert.rejects(fetchRepoAgentCredits({ token: 't', fetchFn: alwaysLimited, sleepFn: async () => {} }, 'o/a', '2026-01-01'), /HTTP 429/);
	assert.equal(attempts, 5, 'the first try and four retries');
	assert.equal(retryDelayMs(new Response('', { headers: { 'retry-after': '600' } }), 0), 60000, 'a long Retry-After is capped');
	let notFound = 0;
	await assert.rejects(fetchRepoAgentCredits({ token: 't', fetchFn: (async () => { notFound++; return new Response('', { status: 404 }); }) as typeof fetch, sleepFn: async () => {} }, 'o/a', '2026-01-01'), /HTTP 404/);
	assert.equal(notFound, 1, 'other errors are not retried');
});

test('keepStoredCredits carries stored agent credits into a re-collection that could not read them', () => {
	const ledger = ledgerWithReportedCredits();
	const days: Record<string, import('../creditLedger').RepoDayActivity> = { '2026-12-02': { prs: 3, runs: { codeReview: 4 } } };
	keepStoredCredits(ledger, 'o/a', '2026-12-02', days);
	assert.deepEqual(days, {
		'2026-12-02': { prs: 3, runs: { codeReview: 4 }, credits: { codeReview: 300 } },
		'2026-12-03': { prs: 0, runs: {}, credits: { codeReview: 400.25 } },
	});
	const none: Record<string, import('../creditLedger').RepoDayActivity> = {};
	keepStoredCredits(ledger, 'o/b', '2026-12-01', none);
	assert.deepEqual(none, {}, 'a repository with no stored credits gets none');
});

test('parseCreditLedger reads a ledger from before agent credits, and drops credit values that are not numbers', () => {
	const old = { version: 1, snapshots: [snap('2026-12-20', 100)], days: { '2026-12-20': { localCredits: 5, repos: { 'o/a': { prs: 1, runs: { codeReview: 2 } } } } }, aiScans: {} };
	const parsedOld = parseCreditLedger(JSON.stringify(old));
	assert.ok(parsedOld);
	assert.equal(buildLedgerRows(parsedOld)[0].agentCredits, 0);

	const edited = structuredClone(old) as Record<string, any>;
	edited.days['2026-12-20'].repos['o/a'].credits = { codeReview: 'lots', cloudAgent: 12.5, securityAgent: -1, bogus: 3, otherAgent: Infinity };
	edited.days['2026-12-20'].repos['o/b'] = { prs: 0, runs: {}, credits: 'x' };
	const parsed = parseCreditLedger(JSON.stringify(edited));
	assert.ok(parsed);
	assert.deepEqual(parsed.days['2026-12-20'].repos['o/a'].credits, { cloudAgent: 12.5 });
	assert.equal(Object.hasOwn(parsed.days['2026-12-20'].repos['o/b'], 'credits'), false);
	assert.equal(buildLedgerRows(parsed)[0].agentCredits, 12.5);
});
