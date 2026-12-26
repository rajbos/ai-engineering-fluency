import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	buildRepoCostReport,
	filterRepoCostReportByBucket,
	parseRepoGroupRules,
	repoCostBucketOf,
	repoCostEntries,
	repoCostReportToCsv,
	REPO_COST_CSV_HEADER,
	type RepoCostReportDeps,
	type RepoCostSessionInput,
} from '../repoCostReport';
import type { WorkspaceGroupingProbes } from '../workspaceGrouping';
import type { ModelPricing, ModelUsage } from '../types';

const pricing: { [model: string]: ModelPricing } = {
	m1: { inputCostPerMillion: 3, outputCostPerMillion: 15, cachedInputCostPerMillion: 0.3 },
	mCopilot: {
		inputCostPerMillion: 3, outputCostPerMillion: 15,
		copilotPricing: { inputCostPerMillion: 1, outputCostPerMillion: 4 },
	},
};

function probes(platform = 'linux'): WorkspaceGroupingProbes {
	return { platform, pathExists: () => false };
}

function deps(over: Partial<RepoCostReportDeps> = {}): RepoCostReportDeps {
	return { probes: probes(), modelPricing: pricing, ...over };
}

function session(workspacePath: string | undefined, modelUsage: ModelUsage, repository?: string, lastActivity?: string): RepoCostSessionInput {
	return {
		...(workspacePath ? { workspacePath } : {}),
		...(repository ? { repository } : {}),
		modelUsage,
		...(lastActivity ? { lastActivity } : {}),
	};
}

function usage(inputTokens: number, outputTokens: number, extra: Partial<ModelUsage[string]> = {}): ModelUsage {
	return { m1: { inputTokens, outputTokens, sessions: 1, ...extra } };
}

// ── Grouping reuse ────────────────────────────────────────────────────────────

test('folds two clones of one repository into a single row via remote identity', () => {
	const report = buildRepoCostReport([
		session('/home/u/proj/widget', usage(1_000_000, 100_000), 'git@github.com:acme/widget.git'),
		session('/home/u/clones/widget-copy', usage(500_000, 50_000), 'https://github.com/acme/widget'),
	], deps());

	assert.equal(report.rows.length, 1);
	const row = report.rows[0];
	assert.equal(row.repositoryId, 'github.com/acme/widget');
	assert.equal(row.displayName, 'widget');
	assert.equal(row.sessions, 2);
	assert.deepEqual([...row.memberPaths].sort(), ['/home/u/clones/widget-copy', '/home/u/proj/widget']);
	// Cost: (1M in * 3 + 0.1M out * 15) + (0.5M in * 3 + 0.05M out * 15), all per 1M
	assert.ok(Math.abs(row.costUsd - (4.5 + 2.25)) < 1e-9, `costUsd=${row.costUsd}`);
	assert.equal(row.tokens, 1_650_000);
	assert.equal(report.total.sessions, 2);
	assert.equal(report.unknownSessions, 0);
});

test('never merges folders whose remotes say they are different repositories', () => {
	const report = buildRepoCostReport([
		session('/home/u/alpha', usage(1_000_000, 0), 'acme/alpha'),
		session('/home/u/beta', usage(1_000_000, 0), 'acme/beta'),
	], deps());
	assert.equal(report.rows.length, 2);
	assert.deepEqual(report.rows.map(r => r.repositoryId).sort(), ['github.com/acme/alpha', 'github.com/acme/beta']);
});

test('case-only path variants merge on Windows', () => {
	const report = buildRepoCostReport([
		session('C:\\Work\\Widget', usage(1_000, 0)),
		session('c:\\work\\widget', usage(1_000, 0)),
	], deps({ probes: probes('win32') }));
	assert.equal(report.rows.length, 1);
	assert.equal(report.rows[0].sessions, 2);
	assert.equal(report.rows[0].memberPaths.length, 2);
});

test('sessions without a workspace land in one Unknown row and still count in the total', () => {
	const report = buildRepoCostReport([
		session(undefined, usage(1_000_000, 0)),
		session('/home/u/proj/widget', usage(1_000_000, 0), 'acme/widget'),
	], deps());
	assert.equal(report.rows.length, 2);
	const unknown = report.rows.find(r => r.displayName === 'Unknown');
	assert.ok(unknown);
	assert.equal(unknown.sessions, 1);
	assert.equal(report.unknownSessions, 1);
	assert.equal(report.total.sessions, 2);
	assert.equal(report.total.costUsd, report.rows.reduce((s, r) => s + r.costUsd, 0));
});

// ── Cost math ─────────────────────────────────────────────────────────────────

test('prices cache reads at the cached rate and sums per-model breakdown', () => {
	const report = buildRepoCostReport([
		session('/home/u/proj/alpha', {
			m1: { inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 500_000, cacheCreationTokens: 100_000, sessions: 1 },
			unpriced: { inputTokens: 10_000, outputTokens: 5_000, sessions: 1 },
		}, 'acme/alpha'),
	], deps());
	const row = report.rows[0];
	// uncached 400k * 3 + cached 500k * 0.3 + creation 100k * 3 (fallback) + output 100k * 15, per 1M
	assert.ok(Math.abs(row.costUsd - (1.2 + 0.15 + 0.3 + 1.5)) < 1e-9, `costUsd=${row.costUsd}`);
	// A model missing from the pricing table contributes $0 but keeps its tokens.
	assert.equal(row.models.unpriced.costUsd, 0);
	assert.equal(row.models.unpriced.tokens, 15_000);
	assert.equal(row.inputTokens, 1_010_000);
	assert.equal(row.cachedReadTokens, 500_000);
	assert.equal(row.cacheCreationTokens, 100_000);
});

test("pricingSource 'copilot' uses the model's copilotPricing block", () => {
	const modelUsage: ModelUsage = { mCopilot: { inputTokens: 1_000_000, outputTokens: 100_000, sessions: 1 } };
	const provider = buildRepoCostReport([session('/home/u/proj/alpha', modelUsage, 'acme/alpha')], deps());
	const copilot = buildRepoCostReport([session('/home/u/proj/alpha', modelUsage, 'acme/alpha')], deps({ pricingSource: 'copilot' }));
	assert.ok(Math.abs(provider.rows[0].costUsd - (3 + 1.5)) < 1e-9);
	assert.ok(Math.abs(copilot.rows[0].costUsd - (1 + 0.4)) < 1e-9);
	assert.equal(copilot.pricingSource, 'copilot');
});

test('rows are sorted by cost desc, then tokens desc', () => {
	const report = buildRepoCostReport([
		session('/home/u/proj/cheap', usage(1_000, 0), 'acme/cheap'),
		session('/home/u/proj/pricey', usage(1_000_000, 0), 'acme/pricey'),
	], deps());
	assert.deepEqual(report.rows.map(r => r.repositoryId), ['github.com/acme/pricey', 'github.com/acme/cheap']);
});

test('firstSeen/lastSeen track the min/max session activity', () => {
	const report = buildRepoCostReport([
		session('/home/u/proj/widget', usage(1, 0), 'acme/widget', '2026-01-10T00:00:00.000Z'),
		session('/home/u/clones/widget-copy', usage(1, 0), 'acme/widget', '2026-02-01T00:00:00.000Z'),
		session('/home/u/proj/widget', usage(1, 0), 'acme/widget', '2026-01-20T00:00:00.000Z'),
	], deps());
	assert.equal(report.rows[0].firstSeen, '2026-01-10T00:00:00.000Z');
	assert.equal(report.rows[0].lastSeen, '2026-02-01T00:00:00.000Z');
});

// ── Bucket rules ──────────────────────────────────────────────────────────────

test('bucket rules fold repositories into named groups, first match wins', () => {
	const rules = parseRepoGroupRules({
		groups: [
			{ name: 'work', remotePrefix: 'github.com/acme/' },
			{ name: 'personal', remotePrefix: 'github.com/me/' },
		],
	});
	const report = buildRepoCostReport([
		session('/home/u/proj/widget', usage(1_000_000, 0), 'acme/widget'),
		session('/home/u/proj/dotfiles', usage(1_000, 0), 'me/dotfiles'),
	], deps({ rules }));
	assert.equal(report.rows.find(r => r.repositoryId === 'github.com/acme/widget')?.bucket, 'work');
	assert.equal(report.rows.find(r => r.repositoryId === 'github.com/me/dotfiles')?.bucket, 'personal');
});

test('pathPrefix rules match the canonical path case-insensitively on Windows', () => {
	const rules = parseRepoGroupRules({ groups: [{ name: 'clients', pathPrefix: 'C:/clients/x/' }] });
	assert.equal(repoCostBucketOf({ repositoryId: undefined, displayName: 'x', canonicalPath: 'c:\\clients\\x\\repo' }, rules, 'win32'), 'clients');
	assert.equal(repoCostBucketOf({ repositoryId: undefined, displayName: 'y', canonicalPath: '/home/u/y' }, rules, 'win32'), 'y');
});

test('without rules the bucket is the repository identity, else the display name', () => {
	assert.equal(repoCostBucketOf({ repositoryId: 'acme/widget', displayName: 'widget', canonicalPath: '/a' }, [], 'linux'), 'acme/widget');
	assert.equal(repoCostBucketOf({ repositoryId: undefined, displayName: 'widget', canonicalPath: '/a' }, [], 'linux'), 'widget');
});

test('parseRepoGroupRules validates shape and lower-cases remotePrefix', () => {
	assert.throws(() => parseRepoGroupRules(null), /groups/);
	assert.throws(() => parseRepoGroupRules({}), /groups/);
	assert.throws(() => parseRepoGroupRules({ groups: [{ name: '' , remotePrefix: 'x' }] }), /name/);
	assert.throws(() => parseRepoGroupRules({ groups: [{ name: 'w' }] }), /remotePrefix or pathPrefix/);
	const rules = parseRepoGroupRules({ groups: [{ name: 'work', remotePrefix: 'GitHub.com/Acme/' }] });
	assert.deepEqual(rules, [{ name: 'work', remotePrefix: 'github.com/acme/' }]);
});

test('filterRepoCostReportByBucket keeps only that bucket and recomputes the total', () => {
	const rules = parseRepoGroupRules({ groups: [{ name: 'work', remotePrefix: 'github.com/acme/' }] });
	const report = buildRepoCostReport([
		session('/home/u/proj/widget', usage(1_000_000, 0), 'acme/widget'),
		session('/home/u/proj/dotfiles', usage(1_000, 0), 'me/dotfiles'),
	], deps({ rules }));
	const filtered = filterRepoCostReportByBucket(report, 'work');
	assert.equal(filtered.rows.length, 1);
	assert.equal(filtered.rows[0].repositoryId, 'github.com/acme/widget');
	assert.equal(filtered.total.sessions, 1);
	assert.equal(filtered.total.costUsd, filtered.rows[0].costUsd);
	assert.equal(filtered.pricingSource, report.pricingSource);
});

// ── Entries + CSV ─────────────────────────────────────────────────────────────

test('repoCostEntries skips sessions without a workspace and strips long-path prefixes', () => {
	const entries = repoCostEntries([
		session('\\\\?\\C:\\repos\\widget', usage(1, 0), 'acme/widget'),
		session(undefined, usage(1, 0)),
	]);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].path, 'C:\\repos\\widget');
	assert.equal(entries[0].repository, 'acme/widget');
	assert.equal(entries[0].sessionCount, 1);
});

test('CSV has the header, one row per group, CRLF endings, and quotes cells with commas', () => {
	const report = buildRepoCostReport([
		session('/home/u/my, repo', usage(1_000_000, 100_000, { cachedReadTokens: 500_000 }), 'acme/widget', '2026-01-10T00:00:00.000Z'),
		session(undefined, usage(1, 0)),
	], deps());
	const csv = repoCostReportToCsv(report);
	assert.ok(csv.endsWith('\r\n'));
	const lines = csv.split('\r\n');
	assert.equal(lines[0], REPO_COST_CSV_HEADER.join(','));
	assert.equal(lines.length, 1 + report.rows.length + 1); // header + rows + trailing empty
	assert.ok(csv.includes('"/home/u/my, repo"'), csv);
	// costUsd is fixed-precision, models cell is semicolon-joined
	assert.ok(/costUsd/.test(lines[0]));
	assert.ok(csv.includes('m1 tokens=1100000 costUsd=3.150000'));
});

test('CSV text cells that start like a formula stay text, and numbers stay numeric', () => {
	const report = buildRepoCostReport([
		session('/home/u/plain', usage(1_000_000, 100_000), 'acme/widget'),
	], deps());
	const row = report.rows[0];
	const csv = repoCostReportToCsv({
		...report,
		rows: [{
			...row, bucket: '@bucket', repositoryId: '+owner/repo', displayName: '=1+1', canonicalPath: '-dir', memberPaths: ['=1+1', '/b'],
			models: { '=model': Object.values(row.models)[0] }, costUsd: -1.5, sessions: -2,
		}],
	});
	const cells = csv.split('\r\n')[1].split(',');
	const cell = (name: typeof REPO_COST_CSV_HEADER[number]) => cells[REPO_COST_CSV_HEADER.indexOf(name)];
	assert.equal(cell('bucket'), `'@bucket`);
	assert.equal(cell('repository'), `'+owner/repo`);
	assert.equal(cell('displayName'), `'=1+1`);
	assert.equal(cell('canonicalPath'), `'-dir`);
	assert.equal(cell('memberPaths'), `'=1+1; /b`);
	assert.ok(cell('models').startsWith(`'=model tokens=`));
	assert.equal(cell('costUsd'), '-1.500000');
	assert.equal(cell('sessions'), '-2');
});
