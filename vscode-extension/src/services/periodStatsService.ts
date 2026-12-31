/**
 * Token, cost and activity totals: the per-period detailed stats and the per-day series the Chart and
 * Efficiency views read.
 */
import type * as fs from 'fs';
import { computeBillingGroupCosts as computeSharedBillingGroupCosts } from '../../../src/chartDataBuilder';
import { calculateEnvironmentalImpact } from '../../../src/environmentalImpact';
import {
	accumulateDayAndEditorModelCounters as _accumulateDayAndEditorModelCounters,
	accumulateDayAndEditorModelTokens as _accumulateDayAndEditorModelTokens,
	buildSessionEfficiencyAttribution as _buildSessionEfficiencyAttribution,
} from '../../../src/modelEfficiency';
import { LAST_30_DAYS } from '../../../src/sessionCounting';
import type { SessionDiscovery } from '../../../src/sessionDiscovery';
import {
	addLanguageUsage,
	addModelUsage,
	addTaskCategoryToDailyEntry as _addTaskCategoryToDailyEntry,
	aggregatePeriodStats,
	isEventOnlyRollup,
	computeUtcDateRanges,
	makePeriodAccumulator,
	recordDaySession,
	recordModelSessionIds,
	repositoryKey,
	type SessionAggregateInput,
	type SessionCounting,
	sessionCountingForCache,
} from '../../../src/statsHelpers';
import type { TaskCategory, TaskCategoryBreakdown } from '../../../src/taskClassification';
import { hasKnownPrice } from '../../../src/tokenEstimation';
import type {
	DailyTokenStats,
	DetailedStats,
	ModelEfficiencyUsage,
	ModelPricing,
	ModelUsage,
	PeriodStats,
	SessionFileCache,
	SessionFileDetails,
	SyncedPeriodUsage,
	TokenUsageStats,
} from '../../../src/types';
import { computeUnpricedTokens } from '../../../src/unpricedUsage';
import { addSyncedSessions, type SyncedPeriods } from '../../../src/usageSyncTotals';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import {
	primeSessionEditorVariant as _primeSessionEditorVariant,
	withoutEditorVariantReads as _withoutEditorVariantReads,
} from '../../../src/workspaceHelpers';
import type { AnalysisPriority } from '../analysis/analysisWorkerPool';
import { busy } from '../busy';
import type { CacheManager } from '../cacheManager';
import { cloudAgentCreditsForMonth, utcMonthKey, withCloudAgentCost } from '../cloudAgentCredits';
import { copilotQuotaUsedUsd, withUntrackedCopilotCost } from '../../../src/copilotQuotaCost';
import type { GitHubAccountService } from './githubAccountService';
import { isFullCacheHit } from '../detailsOnlyCache';
import { efficiencySampleCutoffMs, type EfficiencySessionSource, type SessionFilePreload } from '../refreshPolicy';
import type { GitHubActivityService } from './githubActivityService';
import { t as l10nT } from '../l10n';
import type { StatsRefresher } from './statsRefresher';
import type { StatsStore } from './statsStore';
import type { SyncedTotals } from './syncedTotals';

const l10n = { t: l10nT };

/** What {@link PeriodStatsService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface PeriodStatsServiceHost {
	readonly stats: Pick<StatsStore, 'generation'>;
	readonly cacheManager: CacheManager;
	readonly sessionDiscovery: SessionDiscovery;
	readonly modelPricing: { [key: string]: ModelPricing };
	/** Repository PR statistics and cloud agent sessions, with their on-disk snapshots. */
	readonly githubActivity: Pick<GitHubActivityService, '_cloudAgentCreditsByMonth' | 'ensureCloudAgentCreditsLoaded'>;
	/** The signed-in account's latest Copilot quota reading. */
	readonly github: Pick<GitHubAccountService, 'copilotQuotaReading'>;
	/** Sessions of the user's other environments, from the private usage repository. */
	readonly syncedTotals: Pick<SyncedTotals, 'load' | 'sessions'>;
	getEditorTypeFromPath(filePath: string): string;
	/** Stat a session file, handling virtual paths for both OpenCode and Crush. */
	statSessionFile(sessionFile: string): Promise<import('fs').Stats>;
	/** Run async tasks over session files with bounded concurrency (default: 10). */
	runWithConcurrency<R>(files: string[], fn: (file: string, index: number) => Promise<R>, limit?: number): Promise<(R | undefined)[]>;
	log(message: string): void;
	warn(message: string): void;
	error(message: string, error?: unknown): void;
	/** Checks if the cache is valid for a file by comparing mtime and size. */
	getCachedSessionData(filePath: string): SessionFileCache | undefined;
	/** Synchronous, crash-safe logging for the session-file scan loop. */
	debugCrashLog(msg: string): void;
	isSampleDataModeActive(): boolean;
	readonly refresher: Pick<StatsRefresher, 'isSessionDataCountable' | 'setFullDailyStats'>;
	getSessionFileDataCached(sessionFilePath: string, mtime: number, fileSize: number, priority?: AnalysisPriority): Promise<SessionFileCache>;
	/** Get detailed session file information for diagnostics view. */
	getSessionFileDetails(sessionFile: string, existingStat?: fs.Stats): Promise<SessionFileDetails>;
	/** Detect which editor the session file belongs to based on its path. */
	detectEditorSource(filePath: string): string;
	calculateEstimatedCost(modelUsage: ModelUsage, pricingSource?: 'provider' | 'copilot'): number;
}

export class PeriodStatsService {
	constructor(private readonly host: PeriodStatsServiceHost) {}

	private async calculateTokenUsage(): Promise<Pick<TokenUsageStats, 'todayTokens' | 'monthTokens'>> {		const now = new Date();
		const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
		const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

		let todayTokens = 0;
		let monthTokens = 0;

		try {
			// Get session files from both workspace and global storage
			const sessionFiles = await this.host.sessionDiscovery.getCopilotSessionFiles();

			const fileResults = await this.host.runWithConcurrency(sessionFiles, async (sessionFile) => {
				const fileStats = await this.host.statSessionFile(sessionFile);
				const mtime = fileStats.mtime.getTime();
				const fileSize = fileStats.size;
				if (mtime < monthStart.getTime()) { return null; }
				const tokens = (await this.host.getSessionFileDataCached(sessionFile, mtime, fileSize)).tokens;
				return { mtime, tokens };
			});

			for (const r of fileResults) {
				if (!r) { continue; }
				monthTokens += r.tokens;
				if (r.mtime >= todayStart.getTime()) { todayTokens += r.tokens; }
			}
		} catch (error) {
			this.host.error(l10n.t('error.calculatingTokenUsage'), error);
		}

		return {
			todayTokens,
			monthTokens
		};
	}

	async calculateDetailedStats(progressCallback?: (completed: number, total: number) => void, preloaded?: SessionFilePreload[], provisional = false): Promise<{ stats: DetailedStats; dailyStats: DailyTokenStats[] }> {
		await this.host.githubActivity.ensureCloudAgentCreditsLoaded();
		const editorTypeOf = (file: string) => provisional ? _withoutEditorVariantReads(() => this.host.getEditorTypeFromPath(file)) : this.host.getEditorTypeFromPath(file);
		const now = new Date();
		const dates = computeUtcDateRanges(now);
		const fileLoadCutoffMs = Math.min(dates.last30DaysStartMs, dates.lastMonthStartMs);

		let todayStats = makePeriodAccumulator();
		let monthStats = makePeriodAccumulator();
		let lastMonthStats = makePeriodAccumulator();
		let last30DaysStats = makePeriodAccumulator();
		let dailyStatsMap = new Map<string, DailyTokenStats>();
		let synced: SyncedPeriods | undefined;

		try {
			let cacheHits = 0; let cacheMisses = 0; let skippedFiles = 0;
			const analysisStartMs = Date.now();

			type SessionDataEntry = { sessionFile: string; sessionData: SessionFileCache; details: SessionFileDetails; mtime: number; wasCached: boolean };
			let sessionDataResults: (SessionDataEntry | null | undefined)[];

			if (preloaded) {
				sessionDataResults = preloaded.map(p => {
					if (!this.host.refresher.isSessionDataCountable(p.sessionFile, p.sessionData) || !p.details) { return null; }
					return { sessionFile: p.sessionFile, sessionData: p.sessionData, details: p.details, mtime: p.mtime, wasCached: p.wasCached };
				});
			} else {
				sessionDataResults = await this.loadSessionDataStandalone(fileLoadCutoffMs, progressCallback);
			}

			const aggregateInputs: SessionAggregateInput[] = [];
			busy.trackSync('collecting session totals', () => { for (const r of sessionDataResults) {
				if (!r) { skippedFiles++; continue; }
				if (r.wasCached) { cacheHits++; } else { cacheMisses++; }
				try {
					aggregateInputs.push({ editorType: editorTypeOf(r.sessionFile), sessionData: r.sessionData, mtime: r.mtime, lastInteraction: r.sessionData.lastInteraction || r.details.lastInteraction, sessionFile: r.sessionFile });
				} catch (fileError) { this.host.warn(`Error processing session file ${r.sessionFile}: ${fileError}`); }
			} });
			// Sessions whose files are gone keep counting (issue #2728); skipped for sample data.
			if (!this.host.isSampleDataModeActive()) { aggregateInputs.push(...this.host.cacheManager.usageHistory.toAggregateInputs(this.host.cacheManager.cache.keys(), editorTypeOf, fileLoadCutoffMs)); }

			const aggregated = busy.trackSync('adding up session totals', () => aggregatePeriodStats(aggregateInputs, dates));
			todayStats = aggregated.todayStats; monthStats = aggregated.monthStats;
			lastMonthStats = aggregated.lastMonthStats; last30DaysStats = aggregated.last30DaysStats;
			dailyStatsMap = aggregated.dailyStatsMap; skippedFiles += aggregated.skippedCount;
			// After this machine's own totals are kept, so that a problem here can't lose them.
			await this.host.syncedTotals.load();
			synced = busy.trackSync('adding synced sessions', () => addSyncedSessions(aggregated, this.host.syncedTotals.sessions(aggregateInputs.flatMap(input => input.sessionFile ?? [])), dates));

			const analysisElapsedSec = ((Date.now() - analysisStartMs) / 1000).toFixed(1);
			this.host.log(`✅ Analysis complete in ${analysisElapsedSec}s: Today ${todayStats.sessions} sessions, Month ${monthStats.sessions} sessions, Last 30 Days ${last30DaysStats.sessions} sessions, Previous Month ${lastMonthStats.sessions} sessions`);
			if (skippedFiles > 0) { this.host.log(`⏭️ Skipped ${skippedFiles} session file(s) (empty or no activity in recent months)`); }
			const totalCacheAccesses = cacheHits + cacheMisses;
			this.host.log(`💾 Cache performance: ${cacheHits} hits, ${cacheMisses} misses (${totalCacheAccesses > 0 ? ((cacheHits / totalCacheAccesses) * 100).toFixed(1) : 0}% hit rate)`);
		} catch (error) {
			this.host.error('Error calculating detailed stats:', error);
		}

		const dailyStats = this.fillMissingDailyStats(dailyStatsMap, now);
		const result = this.buildDetailedStatsResult(todayStats, monthStats, lastMonthStats, last30DaysStats, synced, now);
		return { stats: result, dailyStats };
	}

	private async loadSessionDataStandalone(fileLoadCutoffMs: number, progressCallback?: (completed: number, total: number) => void): Promise<({ sessionFile: string; sessionData: SessionFileCache; details: SessionFileDetails; mtime: number; wasCached: boolean } | null | undefined)[]> {
		void this.host.cacheManager.clearExpiredCache();
		const sessionFiles = await this.host.sessionDiscovery.getCopilotSessionFiles();
		this.host.log(`📊 Analyzing ${sessionFiles.length} session file(s)...`);
		if (sessionFiles.length === 0) { this.host.warn('⚠️ No session files found - Have you used GitHub Copilot Chat yet?'); }
		return this.host.runWithConcurrency(sessionFiles, async (sessionFile, i) => {
			if (progressCallback) { progressCallback(i + 1, sessionFiles.length); }
			this.host.debugCrashLog(`start [${i + 1}/${sessionFiles.length}] ${sessionFile}`);
			const fileStats = await this.host.statSessionFile(sessionFile);
			const mtime = fileStats.mtime.getTime();
			const fileSize = fileStats.size;
			if (mtime < fileLoadCutoffMs) { this.host.debugCrashLog(`done  [${i + 1}/${sessionFiles.length}] ${sessionFile} (too old, skipped)`); return null; }
			const cachedData = this.host.getCachedSessionData(sessionFile);
			const wasCached = isFullCacheHit(cachedData, mtime, fileSize);
			const sessionData = await this.host.getSessionFileDataCached(sessionFile, mtime, fileSize);
			if (!this.host.refresher.isSessionDataCountable(sessionFile, sessionData)) { this.host.debugCrashLog(`done  [${i + 1}/${sessionFiles.length}] ${sessionFile} (0 interactions, skipped)`); return null; }
			const details = await this.host.getSessionFileDetails(sessionFile);
			this.host.debugCrashLog(`done  [${i + 1}/${sessionFiles.length}] ${sessionFile}`);
			return { sessionFile, sessionData, details, mtime, wasCached };
		});
	}

	private fillMissingDailyStats(dailyStatsMap: Map<string, DailyTokenStats>, now: Date): DailyTokenStats[] {
		const thirtyDaysAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (LAST_30_DAYS - 1));
		const todayKey = toLocalDayKey(now);
		const existingDates = new Set(dailyStatsMap.keys());
		const fillDate = new Date(thirtyDaysAgo);
		while (toLocalDayKey(fillDate) <= todayKey) {
			const dateKey = toLocalDayKey(fillDate);
			if (!existingDates.has(dateKey)) {
				dailyStatsMap.set(dateKey, { date: dateKey, tokens: 0, sessions: 0, interactions: 0, modelUsage: {}, editorUsage: {}, repositoryUsage: {} });
			}
			fillDate.setDate(fillDate.getDate() + 1);
		}
		return Array.from(dailyStatsMap.values()).sort((a, b) => a.date.localeCompare(b.date));
	}

	/**
	 * Computes estimated costs grouped by billing provider for a period.
	 * Uses per-editor model usage to determine which billing group each model/session belongs to.
	 * The "GitHub Copilot" group value is replaced by the more accurate `estimatedCostCopilot`
	 * (exact nanoAiu billing + estimated for remaining sessions) when available.
	 */
	private computeBillingGroupCosts(
		editorModelUsage: { [editor: string]: ModelUsage },
		estimatedCostCopilot: number
	): Record<string, number> {
		return computeSharedBillingGroupCosts(
			editorModelUsage,
			estimatedCostCopilot,
			(modelUsage, pricingSource) => this.host.calculateEstimatedCost(modelUsage, pricingSource),
		);
	}

	private buildSinglePeriodStats(acc: ReturnType<typeof makePeriodAccumulator>, synced?: SyncedPeriodUsage): PeriodStats {
		const environmentalImpact = calculateEnvironmentalImpact(acc.modelUsage, acc.tokens, this.host.modelPricing);
		const copilotCost = acc.exactCopilotCostDollars + this.host.calculateEstimatedCost(acc.modelUsageNoExact, 'copilot');
		const unpricedTokens = computeUnpricedTokens(acc.editorModelUsage, acc.modelUsageNoExact, model => hasKnownPrice(model, this.host.modelPricing));
		return {
			tokens: acc.tokens, thinkingTokens: acc.thinkingTokens,
			estimatedTokens: acc.estimatedTokens, actualTokens: acc.actualTokens,
			sessions: acc.sessions,
			avgInteractionsPerSession: acc.sessions > 0 ? Math.round(acc.interactions / acc.sessions) : 0,
			avgTokensPerSession: acc.sessions > 0 ? Math.round(acc.tokens / acc.sessions) : 0,
			modelUsage: acc.modelUsage, editorUsage: acc.editorUsage,
			co2: environmentalImpact.co2,
			treesEquivalent: environmentalImpact.treesEquivalent,
			waterUsage: environmentalImpact.waterUsage,
			estimatedCost: this.host.calculateEstimatedCost(acc.modelUsage),
			estimatedCostCopilot: copilotCost,
			billingGroupCosts: this.computeBillingGroupCosts(acc.editorModelUsage, copilotCost),
			editorModelUsage: acc.editorModelUsage,
			...(unpricedTokens ? { unpricedTokens } : {}),
			...(acc.actualTokens > 0 ? { estimatedTokensWithActual: acc.estimatedTokensWithActual } : {}),
			...(acc.cachedTokens > 0 ? { cachedTokens: acc.cachedTokens } : {}),
			...(acc.subAgentSessions > 0 ? { subAgentSessions: acc.subAgentSessions } : {}),
			...(synced && synced.tokens + synced.sessions > 0 ? { syncedUsage: synced } : {})
		};
	}

	/** The month with the Copilot usage GitHub's quota counts beyond what is tracked here. Safe to repeat when the quota changes. */
	withUntrackedCopilotCost(month: PeriodStats, now = new Date()): PeriodStats {
		const reading = this.host.isSampleDataModeActive() ? undefined : this.host.github.copilotQuotaReading;
		return withUntrackedCopilotCost(month, reading ? copilotQuotaUsedUsd([reading], now) : null);
	}

	private buildDetailedStatsResult(
		todayStats: ReturnType<typeof makePeriodAccumulator>,
		monthStats: ReturnType<typeof makePeriodAccumulator>,
		lastMonthStats: ReturnType<typeof makePeriodAccumulator>,
		last30DaysStats: ReturnType<typeof makePeriodAccumulator>,
		synced: SyncedPeriods | undefined,
		now: Date
	): DetailedStats {
		return {
			today: this.buildSinglePeriodStats(todayStats, synced?.today),
			month: this.withUntrackedCopilotCost(withCloudAgentCost(
					this.buildSinglePeriodStats(monthStats, synced?.month),
					cloudAgentCreditsForMonth(this.host.githubActivity._cloudAgentCreditsByMonth, utcMonthKey(now) ?? ''),
				), now),
			lastMonth: this.buildSinglePeriodStats(lastMonthStats, synced?.lastMonth),
			last30Days: this.buildSinglePeriodStats(last30DaysStats, synced?.last30Days),
			lastUpdated: now
		};
	}

	/** Compute daily token stats for up to `daysBack` days, using the same token preference
	 *  (actualTokens > estimatedTokens) and UTC date assignment as calculateDetailedStats
	 *  so all chart period views are consistent. Stores the result in
	 *  the stats store's `fullDaily` and returns it. Zero-fill is handled per-period in buildChartData. */
	async calculateDailyStats(
		daysBack = 365,
		knownSessionFiles?: string[],
		onProgress?: (completed: number, total: number, editors: ReadonlySet<string>) => void,
	): Promise<DailyTokenStats[]> {
		// Captured before the first await: the result is only as current as the state this walk
		// started from, so a clearCache() landing mid-walk must leave this stamp behind it.
		const startedAtGeneration = this.host.stats.generation;
		const now = new Date();
		const cutoffStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack);
		const cutoffStartKey = toLocalDayKey(cutoffStart);
		const cutoffMs = cutoffStart.getTime();
		const dailyStatsMap = new Map<string, DailyTokenStats>();
		let dailyResults: (EfficiencySessionSource | null | undefined)[] = [];
		let walked = false;

		try {
			const sessionFiles = knownSessionFiles ?? await this.host.sessionDiscovery.getCopilotSessionFiles();
			this.host.log(`📈 Preparing chart data (${daysBack}d) from ${sessionFiles.length} session file(s)...`);

			let completed = 0;
			// Accumulated here rather than by the caller, so every tick carries the whole set
			// so far and a reporter does not have to rebuild it from the single file each
			// tick names.
			const editors = new Set<string>();
			dailyResults = await this.host.runWithConcurrency(sessionFiles, async (sessionFile) => {
				try {
					const fileStats = await this.host.statSessionFile(sessionFile);
					const mtime = fileStats.mtime.getTime();
					const fileSize = fileStats.size;
					if (mtime < cutoffMs) { return null; }
					await _primeSessionEditorVariant(sessionFile, mtime);
					return { sessionFile, sessionData: await this.host.getSessionFileDataCached(sessionFile, mtime, fileSize), mtime };
				} finally {
					if (onProgress) {
						const editor = _withoutEditorVariantReads(() => this.host.detectEditorSource(sessionFile));
						if (editor && editor !== 'Unknown') { editors.add(editor); }
						onProgress(++completed, sessionFiles.length, editors);
					}
				}
			});
			walked = true;

			for (const r of dailyResults) {
				if (!r) { continue; }
				const { sessionFile, sessionData, mtime } = r;
				try {
					const editorType = this.host.getEditorTypeFromPath(sessionFile);
					const repository = repositoryKey(sessionData.repository);
					const counting = sessionCountingForCache(sessionData, sessionFile);
					if (sessionData.dailyRollups && Object.keys(sessionData.dailyRollups).length > 0) {
						this.accumulateDailyRollups(dailyStatsMap, sessionData, editorType, repository, cutoffStartKey, counting);
					} else {
						this.accumulateSessionFallback(dailyStatsMap, sessionData, mtime, editorType, repository, cutoffStartKey, counting);
					}
				} catch (fileError) {
					this.host.warn(`Error processing session file ${sessionFile} for daily stats: ${fileError}`);
				}
			}
		} catch (error) {
			this.host.error('Error calculating daily stats:', error);
		}

		const result = Array.from(dailyStatsMap.values()).sort((a, b) => a.date.localeCompare(b.date));
		// This walk read every file the Efficiency sample needs whenever it reaches back that far, so
		// it renews the sample in the same step instead of leaving the next Efficiency open a second
		// walk over every session file.
		const sampleCutoffMs = efficiencySampleCutoffMs(now);
		const sampleSources = sampleCutoffMs >= cutoffMs && walked
			? dailyResults.filter((r): r is EfficiencySessionSource => !!r && r.mtime >= sampleCutoffMs)
			: undefined;
		this.host.refresher.setFullDailyStats(result, startedAtGeneration, sampleSources);
		return result;
	}

	private accumulateDailyRollups(dailyStatsMap: Map<string, DailyTokenStats>, sessionData: SessionFileCache, editorType: string, repository: string, cutoffUtcStartKey: string, counting: SessionCounting): void {
		const dailyRollups = sessionData.dailyRollups!;
		let lastDayKey: string | undefined;
		for (const [dayKey, dayRollup] of Object.entries(dailyRollups)) {
			if (dayKey < cutoffUtcStartKey || isEventOnlyRollup(dayRollup)) { continue; }
			const dayTokens = (dayRollup.actualTokens > 0 ? dayRollup.actualTokens : dayRollup.tokens);
			const dailyEntry = this.getOrCreateDailyEntry(dailyStatsMap, dayKey);
			// Falls back to the session's overall category (rather than silently dropping to
			// "Conversation") for a day rollup that predates per-day task classification.
			const primaryTaskCategory = dayRollup.primaryTaskCategory ?? sessionData.taskCategory;
			this.addUsageToDailyEntry(dailyEntry, dayTokens, dayRollup.interactions, editorType, repository, dayRollup.modelUsage, dayRollup.taskCategoryShares, primaryTaskCategory, sessionData.usageAnalysis?.modelEfficiency, dayRollup.copilotExactCostDollars, counting);
			if (!lastDayKey || dayKey > lastDayKey) { lastDayKey = dayKey; }
		}
		if (lastDayKey) {
			// Session-level signals (turn counters, duration, LOC) describe the whole
			// session and cannot be split per day, so they land on the last active day —
			// the same convention the LOC attribution below already uses.
			this.addModelEfficiencyToDailyEntry(dailyStatsMap.get(lastDayKey)!, sessionData, editorType);
			if (sessionData.linesAdded !== undefined || sessionData.linesRemoved !== undefined) {
				this.addLocToDailyEntry(dailyStatsMap.get(lastDayKey)!, sessionData.linesAdded ?? 0, sessionData.linesRemoved ?? 0, editorType, repository, sessionData.languageUsage);
			}
		}
	}

	private accumulateSessionFallback(dailyStatsMap: Map<string, DailyTokenStats>, sessionData: SessionFileCache, mtime: number, editorType: string, repository: string, cutoffUtcStartKey: string, counting: SessionCounting): void {
		const actualTokens = sessionData.actualTokens || 0;
		const tokens = (actualTokens > 0 ? actualTokens : sessionData.tokens);
		const lastActivity = sessionData.lastInteraction ? new Date(sessionData.lastInteraction) : new Date(mtime);
		const dateKey = toLocalDayKey(lastActivity);
		if (dateKey < cutoffUtcStartKey) { return; }
		const dailyEntry = this.getOrCreateDailyEntry(dailyStatsMap, dateKey);
		this.addUsageToDailyEntry(dailyEntry, tokens, sessionData.interactions, editorType, repository, sessionData.modelUsage, sessionData.taskCategoryShares, sessionData.taskCategory, sessionData.usageAnalysis?.modelEfficiency, sessionData.copilotExactCostDollars, counting);
		this.addModelEfficiencyToDailyEntry(dailyEntry, sessionData, editorType);
		if (sessionData.linesAdded !== undefined || sessionData.linesRemoved !== undefined) {
			this.addLocToDailyEntry(dailyEntry, sessionData.linesAdded ?? 0, sessionData.linesRemoved ?? 0, editorType, repository, sessionData.languageUsage);
		}
	}

	/**
	 * Folds one session's per-model efficiency signals into the day entry, so the
	 * Efficiency view can compare models over arbitrary time windows. Session-level
	 * duration/LOC/apply counts are split across the session's models by token share.
	 */
	private addModelEfficiencyToDailyEntry(entry: DailyTokenStats, sessionData: SessionFileCache, editorType: string): void {
		if (!sessionData.usageAnalysis?.modelEfficiency && Object.keys(sessionData.modelUsage).length === 0) { return; }
		_accumulateDayAndEditorModelCounters(entry, editorType, _buildSessionEfficiencyAttribution(sessionData), this.host.modelPricing);
	}

	private getOrCreateDailyEntry(dailyStatsMap: Map<string, DailyTokenStats>, dateKey: string): DailyTokenStats {
		if (!dailyStatsMap.has(dateKey)) {
			dailyStatsMap.set(dateKey, {
				date: dateKey,
				tokens: 0,
				sessions: 0,
				interactions: 0,
				modelUsage: {},
				editorUsage: {},
				repositoryUsage: {},
				taskCategoryTokens: {},
				taskCategorySessions: {},
				taskCategoryModelUsage: {},
				taskCategoryUsage: {},
			});
		}
		return dailyStatsMap.get(dateKey)!;
	}

	private addUsageToDailyEntry(
		entry: DailyTokenStats,
		tokens: number,
		interactions: number,
		editorType: string,
		repository: string,
		modelUsage: any,
		taskCategoryShares?: TaskCategoryBreakdown,
		primaryTaskCategory?: TaskCategory,
		/** The session's per-model turn counters; lets routed (hydrafusion/auto) sessions be re-keyed for the efficiency aggregate. */
		modelEfficiency?: ModelEfficiencyUsage, exactCostDollars?: number,
		/** Whether this day counts the session (a sub-agent transcript or a file without interactions does not), and its opaque id. */
		counting: SessionCounting = { countSession: true }
	): void {
		const n = recordDaySession(entry, counting);
		entry.tokens += tokens;
		entry.sessions += n;
		entry.interactions += interactions;
		if (!entry.editorUsage[editorType]) { entry.editorUsage[editorType] = { tokens: 0, sessions: 0 }; }
		entry.editorUsage[editorType].tokens += tokens;
		entry.editorUsage[editorType].sessions += n;
		entry.editorUsage[editorType].interactions = (entry.editorUsage[editorType].interactions ?? 0) + interactions;
		if (!entry.repositoryUsage[repository]) { entry.repositoryUsage[repository] = { tokens: 0, sessions: 0 }; }
		entry.repositoryUsage[repository].tokens += tokens;
		entry.repositoryUsage[repository].sessions += n;
		addModelUsage(entry.modelUsage, modelUsage);
		for (const model of Object.keys(modelUsage)) {
			entry.modelUsage[model]!.sessions += n;
		}
		recordModelSessionIds(entry, Object.keys(modelUsage), counting);
		_accumulateDayAndEditorModelTokens(entry, editorType, modelUsage, this.host.modelPricing, modelEfficiency, exactCostDollars);
		if (!entry.editorModelUsage) { entry.editorModelUsage = {}; }
		if (!entry.editorModelUsage[editorType]) { entry.editorModelUsage[editorType] = {}; }
		addModelUsage(entry.editorModelUsage[editorType], modelUsage);
		for (const model of Object.keys(modelUsage)) {
			entry.editorModelUsage[editorType][model]!.sessions += n;
		}
		// Shared with the periodic-refresh aggregation path (src/statsHelpers.ts) so a fix to the
		// task-category attribution algorithm can't drift out of sync between the two pipelines.
		_addTaskCategoryToDailyEntry(entry, tokens, modelUsage, primaryTaskCategory, taskCategoryShares);
	}

	private addLocToDailyEntry(entry: DailyTokenStats, linesAdded: number, linesRemoved: number, editorType: string, repository: string, languageUsage?: any): void {
		entry.linesAdded = (entry.linesAdded ?? 0) + linesAdded;
		entry.linesRemoved = (entry.linesRemoved ?? 0) + linesRemoved;
		if (!entry.editorUsage[editorType]) { entry.editorUsage[editorType] = { tokens: 0, sessions: 0 }; }
		entry.editorUsage[editorType].linesAdded = (entry.editorUsage[editorType].linesAdded ?? 0) + linesAdded;
		entry.editorUsage[editorType].linesRemoved = (entry.editorUsage[editorType].linesRemoved ?? 0) + linesRemoved;
		if (!entry.repositoryUsage[repository]) { entry.repositoryUsage[repository] = { tokens: 0, sessions: 0 }; }
		entry.repositoryUsage[repository].linesAdded = (entry.repositoryUsage[repository].linesAdded ?? 0) + linesAdded;
		entry.repositoryUsage[repository].linesRemoved = (entry.repositoryUsage[repository].linesRemoved ?? 0) + linesRemoved;
		if (languageUsage) {
			if (!entry.languageUsage) { entry.languageUsage = {}; }
			addLanguageUsage(entry.languageUsage, languageUsage);
		}
	}
}
