/**
 * The "Run local view regression" command: opens every view over the bundled sample data, has each
 * report what it rendered, and evaluates that against `viewRegression.ts`'s expectations.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { EfficiencySessionInput } from '../../../src/efficiencyAnalysis';
import type { SessionDiscovery } from '../../../src/sessionDiscovery';
import type {
	AgenticTrendPoint,
	DailyTokenStats,
	DetailedStats,
	UsageAnalysisPeriod,
	UsageAnalysisStats,
} from '../../../src/types';
import { normalizePathForDedup as _normalizePathForDedup } from '../../../src/workspaceHelpers';
import type { CacheManager } from '../cacheManager';
import type { PanelSlots } from '../panels/panelSlots';
import type { SessionFilePreload } from '../refreshPolicy';
import {
	createViewRegressionProbeScript,
	evaluateViewRegressionProbe,
	formatLocalViewRegressionReport,
	type LocalViewRegressionMetric,
	type LocalViewRegressionResult,
	type ViewRegressionExpectation,
	type ViewRegressionProbeConfig,
	type ViewRegressionProbeSnapshot,
} from '../viewRegression';
import type { EnvironmentalPanel } from '../panels/environmentalPanel';
import type { DetailsPanel } from '../panels/detailsPanel';
import type { ChartPanel } from '../panels/chartPanel';
import type { MaturityPanel } from '../panels/maturityPanel';
import type { FluencyLevelViewerPanel } from '../panels/fluencyLevelViewerPanel';
import type { EfficiencyPanel } from '../panels/efficiencyPanel';
import type { DashboardPanel } from '../panels/dashboardPanel';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';
import type { DiagnosticReportBuilder } from './diagnosticReportBuilder';
import type { DiagnosticsPanel } from '../panels/diagnosticsPanel';

type LocalViewRegressionProbeResult = {
  pass: boolean;
  summary: string;
  timedOut?: boolean;
  metrics?: ViewRegressionProbeSnapshot;
};

type LocalViewRegressionCase = {
  id: string;
  title: string;
  timeoutMs: number;
  expectations: ViewRegressionExpectation;
  dataPoints: LocalViewRegressionMetric[];
  reset: () => void;
  open: () => Promise<void>;
};

/** What {@link LocalViewRegressionRunner} needs from the extension; `CopilotTokenTracker` provides it. */
export interface LocalViewRegressionRunnerHost {
	/** The open panel of each view. */
	readonly panels: Pick<PanelSlots, 'analysis' | 'chart' | 'details' | 'diagnostics' | 'environmental' | 'fluencyLevelViewer' | 'maturity'>;
	readonly cacheManager: CacheManager;
	readonly sessionDiscovery: SessionDiscovery;
	readonly extensionUri: vscode.Uri;
	readonly context: vscode.ExtensionContext;
	/** Memoized per-session efficiency inputs; cleared wherever the daily/usage stat caches are. */
	lastEfficiencySessionInputs: EfficiencySessionInput[] | undefined;
	readonly efficiencyPanel: Pick<EfficiencyPanel, '_lastEfficiencyViewData'>;
	/** Bumped whenever the computed stat caches are invalidated; see recordEfficiencyPayload(). */
	_cacheGeneration: number;
	readonly currentDailyStats: DailyTokenStats[] | undefined;
	readonly outputChannel: vscode.OutputChannel;
	lastDetailedStats: DetailedStats | undefined;
	lastDailyStats: DailyTokenStats[] | undefined;
	/** Full-year daily stats (up to 365 days) for the chart Week/Month period views. */
	lastFullDailyStats: DailyTokenStats[] | undefined;
	lastUsageAnalysisStats: UsageAnalysisStats | undefined;
	readonly dashboardPanel: Pick<DashboardPanel, 'lastDashboardData'>;
	trackFullYearBackfill<T>(backfill: Promise<T>): Promise<T>;
	log(message: string): void;
	/** One-time migration: remove old per-session cache keys that were created by earlier versions of the extension (keys containing sessionId or timestamp). */
	trySaveCacheToStorage(): Promise<boolean>;
	isSampleDataModeActive(): boolean;
	updateTokenStats(silent?: boolean, skipIfBusy?: boolean): Promise<DetailedStats | undefined>;
	calculateDailyStats(daysBack?: number, knownSessionFiles?: string[], onProgress?: (completed: number, total: number, editors: ReadonlySet<string>) => void): Promise<DailyTokenStats[]>;
	/** Runs are serialized. */
	calculateUsageAnalysisStats(useCache?: boolean, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<UsageAnalysisStats>;
	readonly detailsPanel: Pick<DetailsPanel, 'showDetails'>;
	readonly environmentalPanel: Pick<EnvironmentalPanel, 'showEnvironmental'>;
	readonly chartPanel: Pick<ChartPanel, 'buildChartData' | 'showChart'>;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'showUsageAnalysis'>;
	/** Calculate maturity scores across 6 categories using last 30 days of usage data. */
	calculateMaturityScores(useCache?: boolean, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<{
		overallStage: number;
		overallLabel: string;
		categories: { category: string; icon: string; stage: number; evidence: string[]; tips: string[] }[];
		period: UsageAnalysisPeriod;
		lastUpdated: string;
		agenticTrend?: AgenticTrendPoint[];
	}>;
	readonly maturityPanel: Pick<MaturityPanel, 'showMaturity'>;
	readonly fluencyLevelViewerPanel: Pick<FluencyLevelViewerPanel, 'getFluencyLevelData' | 'showFluencyLevelViewer'>;
	readonly diagnosticReport: Pick<DiagnosticReportBuilder, 'generateDiagnosticReport'>;
	readonly diagnosticsPanel: Pick<DiagnosticsPanel, 'showDiagnosticReport'>;
}

export class LocalViewRegressionRunner {
	localRegressionSampleDataDir?: string;
	private pendingLocalViewRegressionProbe?: ViewRegressionProbeConfig;
	private readonly localViewRegressionResolvers = new Map<string, (result: LocalViewRegressionProbeResult) => void>();

	constructor(private readonly host: LocalViewRegressionRunnerHost) {}

	private consumeLocalViewRegressionProbe(viewId: string): ViewRegressionProbeConfig | undefined {
		const probe = this.pendingLocalViewRegressionProbe;
		if (probe?.viewId !== viewId) {
			return undefined;
		}
		this.pendingLocalViewRegressionProbe = undefined;
		return probe;
	}

	getLocalViewRegressionProbeScript(viewId: string, nonce: string): string {
		return createViewRegressionProbeScript(nonce, this.consumeLocalViewRegressionProbe(viewId));
	}

	handleLocalViewRegressionMessage(message: any): boolean {
		if (message?.command !== 'localViewRegressionReport' || typeof message.runId !== 'string') {
			return false;
		}

		const resolve = this.localViewRegressionResolvers.get(message.runId);
		if (!resolve) {
			return true;
		}

		this.localViewRegressionResolvers.delete(message.runId);
		resolve({
			pass: Boolean(message.pass),
			summary: typeof message.summary === 'string' ? message.summary : 'Local view regression probe finished.',
			timedOut: Boolean(message.timedOut),
			metrics: typeof message.metrics === 'object' && message.metrics
				? message.metrics as ViewRegressionProbeSnapshot
				: undefined,
		});
		return true;
	}

	private getBundledLocalViewRegressionSampleDir(): string {
		return path.join(this.host.extensionUri.fsPath, 'test', 'fixtures', 'sample-session-data', 'chatSessions');
	}

	private async ensureLocalViewRegressionSampleDir(): Promise<string> {
		const sampleDir = this.getBundledLocalViewRegressionSampleDir();
		await fs.promises.access(sampleDir);
		return sampleDir;
	}

	private async runLocalViewRegressionCase(viewCase: LocalViewRegressionCase): Promise<LocalViewRegressionResult> {
		viewCase.reset();
		const runId = `${viewCase.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

		const probePromise = new Promise<LocalViewRegressionProbeResult>((resolve) => {
			let settled = false;
			const finish = (result: LocalViewRegressionProbeResult) => {
				if (settled) {
					return;
				}
				settled = true;
				this.localViewRegressionResolvers.delete(runId);
				resolve(result);
			};

			this.localViewRegressionResolvers.set(runId, finish);
			setTimeout(() => {
				finish({
					pass: false,
					summary: `No regression probe response received within ${Math.round(viewCase.timeoutMs / 1000)}s.`,
					timedOut: true,
				});
			}, viewCase.timeoutMs + 750).unref();
		});

		try {
			this.pendingLocalViewRegressionProbe = {
				runId,
				viewId: viewCase.id,
				title: viewCase.title,
				timeoutMs: viewCase.timeoutMs,
				expectations: viewCase.expectations,
			};
			await viewCase.open();
		} catch (error) {
			this.pendingLocalViewRegressionProbe = undefined;
			this.localViewRegressionResolvers.delete(runId);
			return {
				id: viewCase.id,
				title: viewCase.title,
				status: 'fail',
				detail: error instanceof Error ? error.message : String(error),
				dataPoints: viewCase.dataPoints,
			};
		}

		const probeResult = await probePromise;
		const evaluated = probeResult.metrics
			? evaluateViewRegressionProbe(viewCase.expectations, probeResult.metrics)
			: { pass: probeResult.pass, summary: probeResult.summary };

		return {
			id: viewCase.id,
			title: viewCase.title,
			status: evaluated.pass ? 'pass' : 'fail',
			detail: probeResult.summary || evaluated.summary,
			dataPoints: viewCase.dataPoints,
			probe: probeResult.metrics,
		};
	}

	public async runLocalViewRegression(): Promise<void> {
		if (this.host.context.extensionMode !== vscode.ExtensionMode.Development) {
			await vscode.window.showWarningMessage('Local view regression is only available in the Extension Development Host.');
			return;
		}
		this.host.outputChannel.show(true);
		const previousSampleDir = this.localRegressionSampleDataDir;
		this.localRegressionSampleDataDir = '';
		this.host.sessionDiscovery.clearCache();
		this.host.lastDetailedStats = this.host.lastDailyStats = this.host.lastFullDailyStats = this.host.lastUsageAnalysisStats = undefined;
		this.host.lastEfficiencySessionInputs = undefined;
		this.host.efficiencyPanel._lastEfficiencyViewData = undefined;
		this.host._cacheGeneration++;
		const results: LocalViewRegressionResult[] = [];
		let dataSourceLabel = 'local session data';
		// Populated once setupRegressionSessionFiles() resolves, so the finally block can evict
		// exactly these entries from cacheManager.cache — see the finally block's comment for why.
		let regressionSessionFiles: string[] = [];
		let usedBundledFixtures = false;
		try {
			const setup = await this.setupRegressionSessionFiles(dataSourceLabel);
			dataSourceLabel = setup.dataSourceLabel;
			regressionSessionFiles = setup.sessionFiles;
			usedBundledFixtures = setup.usedBundledFixtures;
			this.host.log(`🧪 Starting local view regression using ${dataSourceLabel}. Found ${setup.sessionFiles.length} session file(s).`);
			const stats = await this.computeRegressionStats(dataSourceLabel, setup.sessionFiles);
			const cases = this.buildLocalViewRegressionCases(stats, setup.sessionFiles);
			for (const viewCase of cases) { results.push(await this.runLocalViewRegressionCase(viewCase)); }
			results.push({ id: 'dashboard', title: 'Team Dashboard', status: 'skip', detail: 'Skipped because this view requires a configured backend.' });
		} catch (error) {
			results.push({ id: 'regression-runner', title: 'Local regression runner', status: 'fail', detail: error instanceof Error ? error.message : String(error) });
		} finally {
			this.pendingLocalViewRegressionProbe = undefined;
			this.localRegressionSampleDataDir = previousSampleDir;
			this.host.sessionDiscovery.clearCache();
			// setupRegressionSessionFiles() falls back to the bundled fixture directory only when
			// this machine has zero real session files (the common case in a clean CI runner —
			// exactly where the visual-view-diff/screenshot harness runs); computeRegressionStats()
			// then parses those fixture files through the normal pipeline, which unconditionally
			// populates cacheManager.cache (getSessionFileDataCached() -> setCachedSessionData()).
			// persistRefreshResult()/maybeCheckpointCache() being skipped in sample-data mode only
			// stops that from reaching disk — it does nothing about the in-memory cache, which
			// getDeduplicatedCacheEntries() (the cache-only instant paint, the cache-seeded preload
			// queue) reads directly. Without evicting here, the very next normal refresh in this
			// same session — no restart needed — would seed/paint from these fixture entries
			// alongside or instead of real ones.
			//
			// Only run this eviction when fixtures were actually used (usedBundledFixtures). When a
			// developer runs this locally on a machine WITH real session data, regressionSessionFiles
			// is that real, entire discovered set — tombstoning it isn't merely "one avoidable
			// reparse" (deleteCachedSessionData() persists past this run): buildMergedSnapshotEntries()
			// excludes tombstoned paths from every subsequent save, so a normal refresh's checkpoint
			// or snapshot publish landing before the next full re-parse completes would wipe those
			// real sessions from the shared on-disk snapshot too, not just this window's memory.
			if (usedBundledFixtures) {
				await this.evictRegressionSessionFilesFromCache(regressionSessionFiles);
			}
			this.host.lastDetailedStats = this.host.lastDailyStats = this.host.lastFullDailyStats = this.host.lastUsageAnalysisStats = this.host.dashboardPanel.lastDashboardData = undefined;
			this.host.lastEfficiencySessionInputs = undefined;
			this.host.efficiencyPanel._lastEfficiencyViewData = undefined;
			this.host._cacheGeneration++;
		}
		await this.reportLocalViewRegressionResults(results, dataSourceLabel);
	}

	// Called only when usedBundledFixtures is true (see runLocalViewRegression()'s finally block):
	// evicting real discovered sessions unconditionally isn't just "one avoidable reparse" —
	// deleteCachedSessionData() tombstones the path, and buildMergedSnapshotEntries() excludes every
	// tombstoned path from every subsequent save, so a normal refresh's checkpoint/publish landing
	// before the next full re-parse completes would wipe those real sessions from the shared
	// on-disk snapshot too, not just this window's memory.
	private async evictRegressionSessionFilesFromCache(regressionSessionFiles: string[]): Promise<void> {
		// Swept by normalized key, not the exact raw strings setupRegressionSessionFiles() returned:
		// a same-file spelling variant already sitting in the cache under a different raw key
		// (case/separator) would otherwise survive this eviction and still be readable by the very
		// next getDeduplicatedCacheEntries() call.
		const regressionKeys = new Set(regressionSessionFiles.map(f => _normalizePathForDedup(f)));
		if (regressionKeys.size === 0) { return; }
		let evictedAny = false;
		for (const rawPath of Array.from(this.host.cacheManager.cache.keys())) {
			if (regressionKeys.has(_normalizePathForDedup(rawPath))) {
				this.host.cacheManager.deleteCachedSessionData(rawPath);
				evictedAny = true;
			}
		}
		// The eviction above only tombstones these paths in memory. A prior run (before the
		// sample-mode save guards existed, or a checkpoint that raced this eviction) could have
		// already written fixture entries to the shared on-disk snapshot; those would otherwise
		// linger untouched until some later save happens to occur, and the next process boot would
		// instant-paint them as real usage in the meantime. Persist now, while sample mode is
		// confirmed off again (runLocalViewRegression()'s finally block just restored the previous
		// sample dir before calling this), so the tombstones actually reach disk.
		if (evictedAny && !this.host.isSampleDataModeActive()) {
			try { await this.host.trySaveCacheToStorage(); }
			catch (err) { console.error(`Failed to persist regression cache eviction: ${err}`); }
		}
	}

	private async setupRegressionSessionFiles(defaultLabel: string): Promise<{ sessionFiles: string[]; dataSourceLabel: string; usedBundledFixtures: boolean }> {
		let sessionFiles = await this.host.sessionDiscovery.getCopilotSessionFiles();
		if (sessionFiles.length > 0) { return { sessionFiles, dataSourceLabel: defaultLabel, usedBundledFixtures: false }; }
		let sampleDir: string;
		try { sampleDir = await this.ensureLocalViewRegressionSampleDir(); }
		catch { throw new Error('Bundled sample session data was not found. Expected test fixtures under vscode-extension\\test\\fixtures\\sample-session-data\\chatSessions.'); }
		this.localRegressionSampleDataDir = sampleDir;
		this.host.sessionDiscovery.clearCache();
		sessionFiles = await this.host.sessionDiscovery.getCopilotSessionFiles();
		return { sessionFiles, dataSourceLabel: `bundled sample data (${sampleDir})`, usedBundledFixtures: true };
	}

	private async computeRegressionStats(dataSourceLabel: string, sessionFiles: string[]): Promise<{ detailedStats: any; dailyStats: any; usageStats: any; maturityData: any; diagnosticReport: string; fluencyLevelData: any; chartTotals: any }> {
		const detailedStats = await this.host.updateTokenStats(true);
		if (!detailedStats) { throw new Error(`Failed to calculate detailed stats from ${dataSourceLabel}.`); }
		const dailyStats = this.host.currentDailyStats ?? await this.host.trackFullYearBackfill(this.host.calculateDailyStats());
		const usageStats = await this.host.calculateUsageAnalysisStats(false);
		const maturityData = await this.host.calculateMaturityScores(false);
		const diagnosticReport = await this.host.diagnosticReport.generateDiagnosticReport();
		const fluencyLevelData = this.host.fluencyLevelViewerPanel.getFluencyLevelData(true);
		const chartTotals = this.host.chartPanel.buildChartData(dailyStats);
		return { detailedStats, dailyStats, usageStats, maturityData, diagnosticReport, fluencyLevelData, chartTotals };
	}

	private buildLocalViewRegressionCases(stats: any, sessionFiles: string[]): LocalViewRegressionCase[] {
		const { detailedStats, usageStats, maturityData, diagnosticReport, fluencyLevelData, chartTotals } = stats;
		const totalFluencyLevels = fluencyLevelData.categories.reduce((sum: number, c: any) => sum + c.levels.length, 0);
		const categoriesWithEvidence = maturityData.categories.filter((c: any) => c.evidence.length > 0).length;
		return [
			{ id: 'details', title: 'Details', timeoutMs: 25000, expectations: { minRootChildren: 1, minBodyTextLength: 120, minRootTextLength: 80 }, dataPoints: [{ label: 'today tokens', value: detailedStats.today.tokens }, { label: '30d tokens', value: detailedStats.last30Days.tokens }, { label: '30d sessions', value: detailedStats.last30Days.sessions }], reset: () => this.host.panels.details?.dispose(), open: () => this.host.detailsPanel.showDetails() },
			{ id: 'chart', title: 'Chart', timeoutMs: 25000, expectations: { minRootChildren: 1, minBodyTextLength: 20, minCanvasOrSvg: 1 }, dataPoints: [{ label: 'days', value: chartTotals.dailyCount }, { label: 'tokens', value: chartTotals.totalTokens }, { label: 'sessions', value: chartTotals.totalSessions }], reset: () => this.host.panels.chart?.dispose(), open: () => this.host.chartPanel.showChart() },
			{ id: 'usage', title: 'Usage Analysis', timeoutMs: 25000, expectations: { minRootChildren: 1, minBodyTextLength: 140, minRootTextLength: 80 }, dataPoints: [{ label: '30d sessions', value: usageStats.last30Days.sessions }, { label: 'repos', value: usageStats.last30Days.repositories.length }, { label: 'tool calls', value: usageStats.last30Days.toolCalls.total }], reset: () => this.host.panels.analysis?.dispose(), open: () => this.host.usageAnalysisPanel.showUsageAnalysis() },
			{ id: 'maturity', title: 'Fluency Score', timeoutMs: 25000, expectations: { minRootChildren: 1, minBodyTextLength: 120, minRootTextLength: 80 }, dataPoints: [{ label: 'overall', value: maturityData.overallLabel }, { label: 'categories', value: maturityData.categories.length }, { label: 'with evidence', value: categoriesWithEvidence }], reset: () => this.host.panels.maturity?.dispose(), open: () => this.host.maturityPanel.showMaturity() },
			{ id: 'environmental', title: 'Environmental Impact', timeoutMs: 25000, expectations: { minRootChildren: 1, minBodyTextLength: 100, minRootTextLength: 70 }, dataPoints: [{ label: '30d tokens', value: detailedStats.last30Days.tokens }, { label: 'CO2 g', value: detailedStats.last30Days.co2.toFixed(2) }, { label: 'water L', value: detailedStats.last30Days.waterUsage.toFixed(2) }], reset: () => this.host.panels.environmental?.dispose(), open: () => this.host.environmentalPanel.showEnvironmental() },
			{ id: 'diagnostics', title: 'Diagnostics', timeoutMs: 30000, expectations: { minRootChildren: 1, minBodyTextLength: 140, minRootTextLength: 80, disallowTextPatterns: ['loading...'] }, dataPoints: [{ label: 'session files', value: sessionFiles.length }, { label: 'report lines', value: diagnosticReport.split(/\r?\n/).length }], reset: () => this.host.panels.diagnostics?.dispose(), open: () => this.host.diagnosticsPanel.showDiagnosticReport() },
			{ id: 'fluency-level-viewer', title: 'Fluency Level Viewer', timeoutMs: 25000, expectations: { minRootChildren: 1, minBodyTextLength: 120, minRootTextLength: 80 }, dataPoints: [{ label: 'categories', value: fluencyLevelData.categories.length }, { label: 'levels', value: totalFluencyLevels }], reset: () => this.host.panels.fluencyLevelViewer?.dispose(), open: () => this.host.fluencyLevelViewerPanel.showFluencyLevelViewer() },
		];
	}

	private async reportLocalViewRegressionResults(results: LocalViewRegressionResult[], dataSourceLabel: string): Promise<void> {
		const report = formatLocalViewRegressionReport(results);
		this.host.outputChannel.appendLine('');
		for (const line of report.split(/\r?\n/)) { this.host.outputChannel.appendLine(line); }
		this.host.outputChannel.appendLine('');
		const failures = results.filter((r) => r.status === 'fail').length;
		const passed = results.filter((r) => r.status === 'pass').length;
		const skipped = results.filter((r) => r.status === 'skip').length;
		const summary = failures === 0
			? `Local view regression passed: ${passed} view(s), ${skipped} skipped. Data source: ${dataSourceLabel}.`
			: `Local view regression found ${failures} failing view(s). Data source: ${dataSourceLabel}. See the output channel for details.`;
		const choice = failures === 0
			? await vscode.window.showInformationMessage(summary, 'Show Output')
			: await vscode.window.showWarningMessage(summary, 'Show Output');
		if (choice === 'Show Output') { this.host.outputChannel.show(true); }
	}
}
