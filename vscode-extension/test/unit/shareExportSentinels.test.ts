/// <reference path="../../src/types/jsdom.d.ts" />
// DA-02 (docs/SECURITY-TESTING.md): every share card, export image/report and copy-to-clipboard
// text built for sharing is generated from fixture data seeded with sentinel values in the fields
// that must never leave the machine through a share: prompt text, file paths, workspace and
// repository names, machine and user names, tokens, and the MCP server and skill names people name
// after their projects. Each test first proves the sentinel reached the data the share is built
// from (so the check means something), then asserts the share payload carries none of it.
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { JSDOM } from 'jsdom';
import { calculateMaturityScores } from '../../../src/maturityScoring';
import { buildWrappedData } from '../../../src/wrappedBuilder';
import type { DetailedStats, ModelPricing, PeriodStats, UsageAnalysisPeriod, UsageAnalysisStats, WorkspaceCustomizationMatrix } from '../../../src/types';
import modelPricingData from '../../../src/modelPricing.json';
import type { WrappedPeriodData, WrappedRankedItem } from '../../../src/wrappedData';
import { buildFluencyFeedbackIssueBody, buildFluencyFeedbackIssueUrl } from '../../src/fluencyFeedbackIssue';
import { buildShareCardData } from '../../src/shareCardData';
import { buildToolboxCardHtml, buildToolboxSummaryText } from '../../src/webview/maturity/toolboxCard';
import { buildScoreSummaryText } from '../../src/webview/maturity/shareSection';
import { renderShareCard } from '../../src/webview/wrapped/shareCard';
import { summaryText, buildSlides } from '../../src/webview/wrapped/slides';
import { videoPeriod, videoSlides } from '../../src/webview/wrapped/videoPlan';

const SENTINELS = {
	prompt: 'SENTINEL-PROMPT-refactor the payroll module',
	filePath: 'C:\\Users\\sentinel-user\\src\\SENTINEL-PATH\\secret.ts',
	posixPath: '/home/sentinel-user/SENTINEL-PATH/secret.ts',
	workspace: 'SENTINEL-WORKSPACE',
	repo: 'sentinel-org/SENTINEL-REPO',
	machine: 'SENTINEL-MACHINE',
	user: 'sentinel-user',
	token: 'ghp_SENTINELTOKEN0000000000000000000000',
	mcpServer: 'SENTINEL-MCP',
	skill: 'SENTINEL-SKILL',
	model: 'SENTINEL-DEPLOYMENT',
} as const;

/** Case-insensitive, and also against the URL-encoded form, so a value cannot slip through as %XX. */
function assertNoSentinels(label: string, payload: string): void {
	const haystacks = [payload, safeDecode(payload)].map((text) => text.toLowerCase());
	for (const [kind, value] of Object.entries(SENTINELS)) {
		const needles = [value, value.replace(/\\/g, '/'), value.replace(/\\/g, '\\\\'), encodeURIComponent(value)].map((n) => n.toLowerCase());
		for (const needle of needles) {
			assert.ok(!haystacks.some((h) => h.includes(needle)), `${label} must not contain the ${kind} sentinel (${value})`);
		}
	}
	assert.ok(!/sentinel/i.test(safeDecode(payload)), `${label} must not contain any SENTINEL marker`);
}

function safeDecode(text: string): string {
	try { return decodeURIComponent(text); } catch { return text; }
}

// ── Fluency Score: shared scoring over a sentinel-seeded usage period ──────────────────

function sentinelPeriod(): UsageAnalysisPeriod {
	const repos = ['SENTINEL-REPO-1', 'SENTINEL-REPO-2', 'SENTINEL-REPO-3', SENTINELS.repo];
	return {
		sessions: 40,
		toolCalls: {
			total: 60,
			byTool: {
				run_in_terminal: 10, editFiles: 10, explain: 3,
				[`mcp__${SENTINELS.mcpServer}__search`]: 20,
				[`SENTINEL-TOOL-${SENTINELS.machine}`]: 5,
				[`__slash__${SENTINELS.skill}`]: 2,
			},
		},
		modeUsage: { ask: 30, agent: 40, plan: 2, customAgent: 1, cli: 5 },
		contextReferences: {
			file: 20, selection: 5, implicitSelection: 3, symbol: 4, codebase: 6, workspace: 2, terminal: 1, vscode: 1,
			terminalLastCommand: 0, terminalSelection: 0, clipboard: 1, changes: 1, outputPanel: 0, problemsPanel: 1, pullRequest: 0,
			byKind: { [`SENTINEL-KIND-${SENTINELS.user}`]: 3 },
			byPath: { [SENTINELS.filePath]: 7, [SENTINELS.posixPath]: 2 },
			copilotInstructions: 3, agentsMd: 1,
		},
		mcpTools: { total: 20, byServer: { [SENTINELS.mcpServer]: 20 }, byTool: { [`mcp__${SENTINELS.mcpServer}__search`]: 20 } },
		modelSwitching: {
			modelsPerSession: [1, 2, 3], totalSessions: 40, averageModelsPerSession: 2, maxModelsPerSession: 3, minModelsPerSession: 1,
			switchingFrequency: 40,
			standardModels: ['gpt-4.1'], premiumModels: ['claude-sonnet-4', SENTINELS.model], unknownModels: [SENTINELS.model],
			mixedTierSessions: 5, standardRequests: 10, premiumRequests: 20, unknownRequests: 2, totalRequests: 32,
			lowCostModels: ['gpt-4.1'], mediumCostModels: ['claude-sonnet-4'], highCostModels: [SENTINELS.model], mixedCostSessions: 3,
			lowCostRequests: 10, mediumCostRequests: 20, highCostRequests: 2,
			autoSessions: 2, foundryWindowsSessions: 1, unknownProviderSessions: 1,
			selectedModelExtensions: [`SENTINEL-EXT-${SENTINELS.machine}`], unknownProviderModels: [SENTINELS.model],
		},
		repositories: repos,
		repositoriesWithCustomization: repos.slice(0, 3),
		editScope: { singleFileEdits: 5, multiFileEdits: 10, totalEditedFiles: 40, avgFilesPerSession: 3 },
		applyUsage: { totalApplies: 5, totalCodeBlocks: 10, applyRate: 50 },
		sessionDuration: { totalDurationMs: 3_600_000, avgDurationMs: 600_000, avgFirstProgressMs: 1000, avgTotalElapsedMs: 5000, avgWaitTimeMs: 1000, activeDurationMs: 1_800_000 },
		conversationPatterns: { multiTurnSessions: 30, singleTurnSessions: 10, avgTurnsPerSession: 4, maxTurnsInSession: 20 },
		agentTypes: { defaultAgent: 30, workspaceAgent: 5, other: 1 },
	} as unknown as UsageAnalysisPeriod;
}

/** The uncustomized repository the Customization tip will name, by workspace name and path. */
function sentinelMatrix(): WorkspaceCustomizationMatrix {
	return {
		customizationTypes: [{ id: 'instructions', icon: '📝', label: 'Instructions' }],
		workspaces: [{
			workspacePath: SENTINELS.filePath,
			workspaceName: SENTINELS.workspace,
			sessionCount: 12,
			interactionCount: 99,
			typeStatuses: { instructions: '❌' },
		}],
		totalWorkspaces: 4,
		workspacesWithIssues: 1,
	};
}

async function sentinelScores() {
	const p = sentinelPeriod();
	const stats: UsageAnalysisStats = { today: p, last30Days: p, month: p, lastMonth: p, lastUpdated: new Date('2026-12-01T10:00:00Z') } as UsageAnalysisStats;
	return calculateMaturityScores(sentinelMatrix(), async () => stats, false, true);
}

describe('DA-02 Fluency Score feedback issue', () => {
	test('the scorer does see the sentinels: a tip names the uncustomized workspace', async () => {
		const scores = await sentinelScores();
		const tips = scores.categories.flatMap((c) => c.tips).join('\n');
		assert.ok(tips.includes(SENTINELS.workspace), 'precondition: the Customization tip lists the workspace, so the checks below mean something');
	});

	test('the issue body and URL sent to github.com carry no sentinel', async () => {
		const scores = await sentinelScores();
		const body = buildFluencyFeedbackIssueBody('Fluency Score Feedback', scores.overallLabel, scores.categories);
		assert.ok(scores.categories.some((c) => c.evidence.length > 0), 'precondition: evidence lines are present');
		for (const c of scores.categories) { assert.ok(body.includes(c.category), `the body covers ${c.category}`); }
		assertNoSentinels('feedback issue body', body);
		const url = buildFluencyFeedbackIssueUrl('Fluency Score Feedback', scores.overallLabel, scores.categories);
		assert.ok(url.startsWith('https://github.com/rajbos/ai-engineering-fluency/issues/new?'));
		assertNoSentinels('feedback issue URL', url);
	});

	test('the score summary copied to the clipboard carries no sentinel', async () => {
		const scores = await sentinelScores();
		assertNoSentinels('score summary text', buildScoreSummaryText({ stage: scores.overallStage, label: scores.overallLabel, description: 'desc' }));
	});
});

// ── Toolbox share card: aggregated stats → card payload, HTML and copy text ───────────

function sentinelPeriodStats(): PeriodStats {
	return {
		tokens: 12_345, sessions: 6, thinkingTokens: 0, estimatedTokens: 0, actualTokens: 0,
		avgInteractionsPerSession: 3, avgTokensPerSession: 2000, co2: 0, treesEquivalent: 0, waterUsage: 0, estimatedCost: 1,
		modelUsage: { [SENTINELS.model]: { inputTokens: 100, outputTokens: 100 } },
		editorUsage: { 'VS Code': { tokens: 9000, sessions: 4, interactions: 30 }, 'Claude Code': { tokens: 2000, sessions: 2, interactions: 10 } },
		billingGroupCosts: { [SENTINELS.mcpServer]: 1 },
		editorModelUsage: { 'VS Code': { [SENTINELS.model]: { inputTokens: 1, outputTokens: 1 } } },
		repositoryUsage: { [SENTINELS.repo]: { tokens: 9000, sessions: 4 } },
		workspaceUsage: { [SENTINELS.filePath]: { tokens: 1, sessions: 1 }, [SENTINELS.workspace]: { tokens: 1, sessions: 1 } },
		machine: SENTINELS.machine, user: SENTINELS.user, token: SENTINELS.token, lastPrompt: SENTINELS.prompt,
	} as unknown as PeriodStats;
}

describe('DA-02 toolbox share card', () => {
	const stats = { today: sentinelPeriodStats(), month: sentinelPeriodStats(), lastMonth: sentinelPeriodStats(), last30Days: sentinelPeriodStats() } as unknown as DetailedStats;

	test('the payload sent to the webview keeps only period, counts and editor names', () => {
		const data = buildShareCardData(stats)!;
		assertNoSentinels('share card payload', JSON.stringify(data));
		for (const period of data) {
			assert.deepEqual(Object.keys(period).sort(), ['editors', 'interactions', 'period', 'sessions', 'tokens']);
			for (const editor of period.editors) { assert.deepEqual(Object.keys(editor).sort(), ['name', 'sessions']); }
		}
	});

	test('the card HTML and the copied summary carry no sentinel', () => {
		for (const period of buildShareCardData(stats)!) {
			assertNoSentinels(`toolbox card ${period.period}`, buildToolboxCardHtml(period));
			assertNoSentinels(`toolbox summary ${period.period}`, buildToolboxSummaryText(period));
		}
	});
});

// ── Fluency Score webview exports (PNG, PDF, PowerPoint, social, copy) in jsdom ────────

const EXT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
let bundlePromise: Promise<string> | undefined;
function bundleMaturityWebview(): Promise<string> {
	bundlePromise ??= esbuild.build({
		entryPoints: [path.join(EXT_ROOT, 'src', 'webview', 'maturity', 'main.ts')],
		bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2020',
		nodePaths: [path.join(EXT_ROOT, 'node_modules')],
		loader: { '.css': 'text', '.svg': 'dataurl', '.png': 'dataurl' },
		alias: { html2canvas: path.join(EXT_ROOT, 'test', 'stubs', 'html2canvas-stub.ts') },
		logLevel: 'silent',
	}).then((result) => result.outputFiles[0].text);
	return bundlePromise;
}

async function settle(): Promise<void> {
	for (let i = 0; i < 30; i++) { await new Promise((resolve) => setImmediate(resolve)); }
}

describe('DA-02 Fluency Score webview exports', () => {
	test('PNG, PDF, PowerPoint, social and copy outputs carry no sentinel, though the screen shows the repo tip', async () => {
		const bundle = await bundleMaturityWebview();
		const scores = await sentinelScores();
		const shareCard = buildShareCardData({ today: sentinelPeriodStats(), month: sentinelPeriodStats(), lastMonth: sentinelPeriodStats(), last30Days: sentinelPeriodStats() } as unknown as DetailedStats);
		const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.org/' });
		const window = dom.window as any;
		const posted: any[] = [];
		const captures: string[] = [];
		window.acquireVsCodeApi = () => ({ postMessage: (m: unknown) => { posted.push(m); }, getState: () => undefined, setState: () => undefined });
		window.HTMLElement.prototype.attachInternals = () => ({ setFormValue() { /* no-op */ }, setValidity() { /* no-op */ }, form: null, states: new Set(), role: null });
		window.__HTML2CANVAS_CAPTURES__ = captures;
		window.__INITIAL_MATURITY__ = JSON.parse(JSON.stringify({ ...scores, shareCard, dismissedTips: [], isDebugMode: false }));
		window.eval(bundle);
		await settle();

		const doc = window.document;
		assert.ok(doc.querySelectorAll('.category-card').length > 0, 'category cards render');
		assert.ok(doc.body.innerHTML.includes(SENTINELS.workspace), 'precondition: the screen itself shows the workspace tip');

		const click = (selector: string) => {
			const el = doc.querySelector(selector) as HTMLElement | null;
			assert.ok(el, `${selector} is rendered`);
			el.click();
		};
		for (const type of ['png', 'pdf', 'pptx']) {
			click(`.export-menu-item[data-export-type="${type}"]`);
			await settle();
		}
		click('#btn-share-copy');
		click('#btn-share-linkedin');
		await settle();
		click('#share-kind-toolbox');
		click('#btn-share-copy');
		click('.export-menu-item[data-export-type="png"]');
		await settle();
		click('#btn-share-bluesky');
		await settle();

		const commands = posted.map((m) => m.command);
		for (const expected of ['saveChartImage', 'exportPdf', 'exportPptx', 'copyText', 'shareToSocial']) {
			assert.ok(commands.includes(expected), `the ${expected} path ran (got ${commands.join(', ')})`);
		}
		assert.ok(captures.some((html) => html.includes('category-card')), 'the PDF/PowerPoint pages were rendered from the category cards');
		captures.forEach((html, index) => { assertNoSentinels(`export image #${index}`, html); });
		const outbound = posted.filter((m) => ['saveChartImage', 'exportPdf', 'exportPptx', 'copyText', 'shareToSocial'].includes(m.command));
		assertNoSentinels('export and copy messages', JSON.stringify(outbound));
	});
});

// ── Wrapped: summary card (PNG), copy text and video data ────────────────────────────

function ranked(...names: string[]): WrappedRankedItem[] {
	return names.map((name, index) => ({ name, value: 100 - index, share: 0.25 }));
}

function sentinelWrappedPeriod(): WrappedPeriodData {
	const now = new Date(2026, 11, 9, 12, 0, 0);
	const usage = { 'claude-sonnet-4': { inputTokens: 500, outputTokens: 500, sessions: 1 } };
	const session = { tokens: 1000, interactions: 2, modelUsage: usage, mtime: now.getTime(), dailyRollups: { '2026-12-01': { tokens: 1000, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: usage } } };
	const period = buildWrappedData([{ editor: 'VS Code', session, sessionFile: SENTINELS.filePath }], { now, modelPricing: {}, toolNameMap: {} }).periods.year;
	return {
		...period,
		repositories: ranked(SENTINELS.repo, SENTINELS.workspace),
		repositoryCount: 2,
		languages: ranked('ts'),
		habits: {
			...period.habits,
			analyzedSessions: 1,
			toolCalls: 40,
			tools: ranked('Bash', `mcp__${SENTINELS.mcpServer}__search`, `mcp_${SENTINELS.mcpServer}_lookup`, 'Read File'),
			skills: ranked(SENTINELS.skill),
			mcpServers: ranked(SENTINELS.mcpServer),
		},
		// The closing advice names the repository most corrections happened in and the tool that failed most.
		takeaways: [
			{ id: 'corrections', score: 0.9, corrections: 12, sessions: 8, escalated: 1, topRepository: { name: SENTINELS.repo, share: 0.6 } },
			{ id: 'toolFailures', score: 0.5, tool: `mcp__${SENTINELS.mcpServer}__search`, calls: 100, failed: 40, failureShare: 0.4 },
		],
	};
}

/** A 2D context that records every string drawn on it. */
function recordingCanvas(): { canvas: HTMLCanvasElement; drawn: string[] } {
	const drawn: string[] = [];
	const gradient = { addColorStop() { /* no-op */ } };
	const ctx = {
		fillStyle: '', font: '', textBaseline: '',
		fillRect() { /* no-op */ },
		createRadialGradient: () => gradient,
		createLinearGradient: () => gradient,
		measureText: (text: string) => ({ width: text.length * 10 }),
		fillText: (text: string) => { drawn.push(text); },
	};
	const canvas = { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
	return { canvas, drawn };
}

describe('DA-02 Wrapped share outputs', () => {
	test('precondition: the panel itself shows the private names', () => {
		const html = buildSlides(sentinelWrappedPeriod()).map((slide) => slide.html).join('');
		for (const name of [SENTINELS.repo, SENTINELS.skill, SENTINELS.mcpServer]) { assert.ok(html.includes(name), `panel shows ${name}`); }
	});

	test('the summary card PNG is drawn without a repository, skill, MCP server or raw MCP tool id', () => {
		const { canvas, drawn } = recordingCanvas();
		renderShareCard(canvas, videoPeriod(sentinelWrappedPeriod()));
		assert.ok(drawn.some((text) => text.includes('Bash')), 'the tools ranking is still drawn');
		assertNoSentinels('Wrapped summary card', drawn.join('\n'));
	});

	test('the scrubbed period drops raw MCP tool ids but keeps known tool names and counts', () => {
		const scrubbed = videoPeriod(sentinelWrappedPeriod());
		assert.deepEqual(scrubbed.habits.tools.map((tool) => tool.name), ['Bash', 'Read File']);
		assert.equal(scrubbed.habits.toolCalls, 40);
		assert.equal(scrubbed.repositoryCount, 2);
	});

	test('the "What to do differently" slides are in the panel and in nothing that is shared', () => {
		const period = sentinelWrappedPeriod();
		assert.equal(buildSlides(period).filter((slide) => slide.id === 'takeaway').length, 2);
		assert.deepEqual(videoPeriod(period).takeaways, []);
		assert.equal(videoSlides(period).some((slide) => slide.id === 'takeaway'), false);
	});

	test('the copied summary text and the video slides carry no sentinel', () => {
		const period = sentinelWrappedPeriod();
		assertNoSentinels('Wrapped summary text', summaryText(period));
		assertNoSentinels('Wrapped video slides', JSON.stringify(videoSlides(period)));
		assertNoSentinels('Wrapped video data', JSON.stringify(videoPeriod(period)));
	});
});

// ── Wrapped: custom model deployments (no pricing entry) stay out of the shareable outputs ──

describe('DA-02 Wrapped custom model names', () => {
	const now = new Date(2026, 11, 9, 12, 0, 0);
	const custom = `customendpoint/Contoso/${SENTINELS.model}-prod`;
	const usage = {
		[SENTINELS.model]: { inputTokens: 40_000, outputTokens: 40_000, sessions: 1 },
		[custom]: { inputTokens: 5_000, outputTokens: 5_000, sessions: 1 },
		'claude-sonnet-4': { inputTokens: 500, outputTokens: 500, sessions: 1 },
	};
	const session = { tokens: 91_000, interactions: 4, modelUsage: usage, mtime: now.getTime(), dailyRollups: { '2026-12-01': { tokens: 91_000, actualTokens: 0, thinkingTokens: 0, interactions: 4, modelUsage: usage } } };
	const period = (): WrappedPeriodData => buildWrappedData([{ editor: 'VS Code', session, sessionFile: '/a' }], {
		now, modelPricing: modelPricingData.pricing as unknown as Record<string, ModelPricing>, toolNameMap: {},
	}).periods.year;

	test('the builder lists the names only unlisted models produce', () => {
		const names = period().unlistedModelNames ?? [];
		assert.ok(names.some((name) => /sentinel/i.test(name)), `precondition: the unlisted names include the deployment (${names.join(', ')})`);
		assert.ok(!names.includes('claude-sonnet-4') && !names.some((name) => /sonnet/i.test(name)), 'a priced model is not unlisted');
		assert.ok(/sentinel/i.test(JSON.stringify(period().models)), 'precondition: the panel ranking shows the deployment');
	});

	test('the card, copied text and video keep the priced model and drop the deployment names', () => {
		const shared = videoPeriod(period());
		assert.ok(shared.models.length > 0 && shared.models.every((model) => !/sentinel/i.test(model.name)), 'a priced model remains in the ranking');
		assert.equal(shared.modelCount, period().modelCount, 'the model count stays');
		const { canvas, drawn } = recordingCanvas();
		renderShareCard(canvas, shared);
		assertNoSentinels('Wrapped card with a custom deployment', drawn.join('\n'));
		assertNoSentinels('Wrapped copy text with a custom deployment', summaryText(shared));
		assertNoSentinels('Wrapped video with a custom deployment', JSON.stringify(videoSlides(period())));
		assertNoSentinels('Wrapped video data with a custom deployment', JSON.stringify(videoPeriod(period())));
	});
});
