import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	addSnapshot,
	aiScanCreditsByRepoMonth,
	buildLedgerRows,
	classifyAiWorkflow,
	creditLedgerToCsv,
	emptyCreditLedger,
	mergeCollectedActivity,
	parseAiScanUsage,
	parseCreditLedger,
	sessionDailyCopilotCredits,
	type CreditSnapshot,
} from '../creditLedger';
import {
	buildRepoDays,
	fetchAiScanUsage,
	fetchRepoAiRuns,
	parseQuotaSnapshot,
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
	assert.equal(parseCreditLedger(JSON.stringify({ ...ledger, snapshots: [{ takenAt: 'x' }] })), null);
});

test('creditLedgerToCsv writes a total row per day, then one row per repository, and defuses formulas', () => {
	const ledger = emptyCreditLedger();
	addSnapshot(ledger, snap('2026-12-01', 100));
	addSnapshot(ledger, snap('2026-12-02', 400));
	mergeCollectedActivity(ledger, { since: '2026-12-01', localCredits: { '2026-12-02': 50 }, repos: { '=cmd/x': { '2026-12-02': { prs: 1, runs: { codeReview: 2 } } } }, aiScans: [] });
	const lines = creditLedgerToCsv(buildLedgerRows(ledger)).split('\r\n');
	assert.match(lines[0], /^day,repo,api_used_credits,api_delta_credits,span_days,local_credits,gap_credits,prs,runs_codeReview,/);
	assert.equal(lines[2], '2026-12-02,*,400,300,1,50,250,1,2,0,0,0,0,0,0,0');
	assert.equal(lines[3], `2026-12-02,'=cmd/x,,,,,,1,2,0,0,0,0,0,0,0`);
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

test('a failed request never carries the token in its error', async () => {
	const token = ['tok', 'SENTINEL', 'x'.repeat(20)].join('_');
	const fetchFn = (async () => { throw new Error(`connect failed for Bearer ${token}`); }) as typeof fetch;
	await assert.rejects(
		fetchRepoAiRuns({ token, fetchFn, apiBase: 'https://api.test' }, 'o/a', '2026-12-01'),
		(error: Error) => !error.message.includes(token) && error.message.includes('[REDACTED]'),
	);
});
