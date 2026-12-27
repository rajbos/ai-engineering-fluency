/**
 * Status bar tooltips are Markdown. Text from session logs, local files, sign-in accounts or the
 * network must show up in them literally, and none of them may be trusted (CWE-94).
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { anomalyTooltipLines } from '../../src/budgetStatus';
import { formatAccountBudgetLines, type AccountBudget, type AccountBudgetLabels } from '../../src/githubAccountBudgets';
import { StatusBarPresenter, type StatusBarPresenterHost } from '../../src/services/statusBarPresenter';
import { formatProviderCostTable } from '../../src/statusBarFormat';
import type { DetailedStats, PeriodStats, TodaySessionSummary } from '../../../src/types';

const CRAFTED = [
	'[open](command:workbench.action.example)',
	'![pic](https://example.com/p.png)',
	'<a href="https://example.com">x</a>',
	'`code` **bold** | cell',
	'https://example.com',
	'one\n\n# two\n- three',
];

/** What a Markdown renderer shows for backslash-escaped text. */
const rendered = (markdown: string) => markdown.replace(/\\([!-/:-@[-`{-~])/g, '$1');
const oneLine = (text: string) => text.replace(/\s+/g, ' ');

/** Fails when Markdown syntax is left after removing the escaped characters. */
function assertNoActiveSyntax(markdown: string): void {
	const active = markdown.replace(/\\[!-/:-@[-`{-~]/g, '');
	assert.doesNotMatch(active, /\]\(|<|`|https?:|command:|\n#|\n- three/, markdown);
}

const session = (title: string | null, totalTokens: number, filePath = '/logs/a.jsonl') =>
	({ title, filePath, totalTokens, lastActivity: '2026-12-01T10:00:00Z' }) as unknown as TodaySessionSummary;

/** One session far above the median of the others, so it is reported as an anomaly. */
const withAnomaly = (title: string | null, filePath?: string) =>
	[session(title, 1_000_000, filePath), ...Array.from({ length: 8 }, (_, i) => session(`s${i}`, 1000))];

const anomalyLine = (title: string | null, filePath?: string) => {
	const lines = anomalyTooltipLines(undefined, withAnomaly(title, filePath), true, (key, ...args) => `${key}: ${args[0] ?? ''}`, String);
	assert.equal(lines.length, 1);
	return lines[0];
};

test('anomalyTooltipLines: crafted session titles are shown as text', () => {
	for (const title of CRAFTED) {
		const line = anomalyLine(title);
		assertNoActiveSyntax(line);
		assert.ok(!line.includes('\n'));
		assert.equal(rendered(line), `tooltip.anomalySession: ${oneLine(title)}`);
	}
});

test('anomalyTooltipLines: a session without a title shows its escaped path', () => {
	const file = 'C:\\logs\\.x\\[a](command:b).jsonl';
	const line = anomalyLine(null, file);
	assertNoActiveSyntax(line);
	assert.equal(rendered(line), `tooltip.anomalySession: ${file}`);
});

test('anomalyTooltipLines: an ordinary title reads the same', () => {
	assert.equal(anomalyLine('Fix the login page'), 'tooltip.anomalySession: Fix the login page');
	assert.equal(rendered(anomalyLine('Fix #12: retry (v2) in user_service.ts')), 'tooltip.anomalySession: Fix #12: retry (v2) in user_service.ts');
});

test('formatAccountBudgetLines: account, plan and error text are escaped', () => {
	const labels: AccountBudgetLabels = {
		usedLeft: () => 'used', noQuota: 'none', unavailable: 'unavailable', noSession: 'sign in',
		lookupFailed: (detail) => `failed (${detail})`,
	};
	for (const text of CRAFTED) {
		const budgets: AccountBudget[] = [
			{ accountId: '1', label: text, status: 'no-quota', planName: text },
			{ accountId: '2', label: 'b', status: 'unavailable', reason: 'lookup-failed', detail: text },
			{ accountId: '3', label: 'c', status: 'unavailable', reason: 'error', detail: text },
		];
		const lines = formatAccountBudgetLines(budgets, labels);
		assertNoActiveSyntax(lines.join('\n'));
		assert.deepEqual(lines.map(rendered), [
			`- **${oneLine(text)}** (${oneLine(text)}): none`, `- **b**: failed (${oneLine(text)})`, `- **c**: ${oneLine(text)}`,
		]);
	}
});

test('formatProviderCostTable: a provider name cannot add cells, rows or links', () => {
	for (const provider of CRAFTED) {
		const row = formatProviderCostTable({ [provider]: 1 }, 1, null, () => 'bar').trimEnd().split('\n').at(-1) ?? '';
		assertNoActiveSyntax(row);
		assert.equal(row.replace(/\\\|/g, '').split('|').length, 5, 'three cells');
		assert.ok(rendered(row).includes(oneLine(provider)));
	}
});

type Tooltip = { value: string; isTrusted?: unknown };

function makePresenter(title: string, detailed?: DetailedStats): StatusBarPresenter {
	const host = {
		stats: { detailed, daily: undefined, fullDaily: undefined, usage: { recentSessions: { currentMonth: withAnomaly(title), last30: [] } } },
		detailsPanel: { _detailsPanelIsLoading: false },
		_devBranch: undefined,
		_loadingEditors: [{ icon: '🤖', name: 'Example' }],
		refresher: { _prevLoadingPercentage: undefined },
		github: { _accountBudgets: [], _copilotPlanResolved: undefined, _copilotQuotaEntitlements: {} },
		insights: { _newInsightCount: 0, _topInsightId: null, _topInsightTitle: null },
		log: () => undefined,
		formatCompact: String,
		usageAnalysisPanel: { _buildCopilotApiBalance: () => null },
	} as unknown as StatusBarPresenterHost;
	const presenter = new StatusBarPresenter(host);
	const item = () => ({ show: () => undefined, hide: () => undefined });
	Object.assign(presenter, { statusBarItem: item(), insightsStatusBarItem: item() });
	return presenter;
}

const period = { tokens: 1, co2: 0, waterUsage: 0, modelUsage: {}, estimatedCost: 0, billingGroupCosts: { Anthropic: 1 } } as unknown as PeriodStats;
const detailedStats = { today: period, month: period, lastMonth: period, last30Days: period, lastUpdated: new Date() } as DetailedStats;

test('the usage tooltip is not trusted and shows a crafted session title as text', () => {
	for (const title of CRAFTED) {
		const tooltip = makePresenter(title).buildTooltipMarkdown(detailedStats) as unknown as Tooltip;
		assert.equal(tooltip.isTrusted, false);
		const line = tooltip.value.split('\n').find(l => l.includes('Session anomaly')) ?? '';
		assertNoActiveSyntax(line);
		assert.ok(rendered(line).includes(oneLine(title)), line);
		// The cost bars are the extension's own inline images and stay.
		assert.match(tooltip.value, /!\[\]\(data:image\/svg\+xml/);
	}
});

test('the loading tooltip is not trusted', () => {
	const presenter = makePresenter('x');
	presenter.showLoadingTooltipForStep('parsing', false);
	const tooltip = presenter.statusBarItem.tooltip as unknown as Tooltip;
	assert.equal(tooltip.isTrusted, false);
	assert.match(tooltip.value, /^!\[Loading\]\(data:image\/svg\+xml/);
});

test('the insights tooltip shows an automation name as text and keeps the paragraphs', () => {
	const presenter = makePresenter('x');
	presenter.refreshStatusBarInsightBadge(1, { id: 'i', title: 'It keeps failing\n\n"[a](command:b)" failed 4 of its last 5 runs' });
	const tooltip = presenter.insightsStatusBarItem.tooltip as unknown as Tooltip;
	assert.equal(tooltip.isTrusted, false);
	assertNoActiveSyntax(tooltip.value);
	assert.ok(rendered(tooltip.value).includes('It keeps failing\n\n"[a](command:b)" failed 4 of its last 5 runs\n\n'));
});
