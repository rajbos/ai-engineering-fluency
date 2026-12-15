/**
 * The AI Efficiency Trends view. Its session sample is expensive to build, so builds run one at a time
 * and a rebuild is requested at most once per cache generation.
 */
import * as vscode from 'vscode';
import {
	computeValueSignals as _computeValueSignals,
	type EfficiencySessionInput,
	type EfficiencyViewData,
	type ValueSignals,
	valueSignalsEqual as _valueSignalsEqual,
	type ValueSignalsInput,
} from '../../../src/efficiencyAnalysis';
import {
	buildEfficiencyViewData as _buildEfficiencyViewData,
	EFFICIENCY_BEHAVIOR_WEEKS,
	toEfficiencySessionInput as _toEfficiencySessionInput,
} from '../../../src/efficiencyViewBuilder';
import type { DailyTokenStats, ModelUsage, SessionFileCache, UsageAnalysisStats } from '../../../src/types';
import type { RepoPrInfo } from '../githubPrService';
import {
	chainBuild,
	type ComputedStatsKey,
	efficiencySampleCutoffMs,
	type EfficiencySessionSource,
	makeLivePanelSink,
	planEfficiencyRebuild,
	type SessionFilePreload,
} from '../refreshPolicy';
import { isRealRepoPrSnapshot } from '../repoPrCache';
import type { GitHubActivityService } from '../services/githubActivityService';
import type { LocalViewRegressionRunner } from '../services/localViewRegressionRunner';
import { MAX_SCAN_WAIT_MS, type StatsLoadingState } from '../statsLoadingState';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from '../utils/webviewUtils';
import { addVendorSession as _addVendorSession, gatherVendorOverview as _gatherVendorOverview } from '../vendorOverviewSessions';
import { webviewDocumentLanguage } from '../webviewDocumentLanguage';
import { WebviewMessageReplay } from '../webviewMessageReplay';
import type { PanelHost } from './panelHost';
import { t as l10nT } from '../l10n';
import type { DashboardPanel } from './dashboardPanel';
import type { UsageAnalysisPanel } from './usageAnalysisPanel';
import type { DiagnosticsPanel } from './diagnosticsPanel';

const l10n = { t: l10nT };

/** What {@link EfficiencyPanel} needs from the extension; `CopilotTokenTracker` provides it. */
export interface EfficiencyPanelHost extends PanelHost {
	readonly diagnosticsPanel: Pick<DiagnosticsPanel, 'handleAnalyzeTtft' | 'ttftScanCache'>;
	/** Bumped whenever the computed stat caches are invalidated; see recordEfficiencyPayload(). */
	readonly _cacheGeneration: number;
	/** Per-cache generation stamps: for each computed-stat cache, the `_cacheGeneration` that was in effect when the computation now holding it *began*. */
	readonly _statsGeneration: Partial<Record<ComputedStatsKey, number>>;
	readonly currentDailyStats: DailyTokenStats[] | undefined;
	readonly currentFullDailyStats: DailyTokenStats[] | undefined;
	readonly currentEfficiencySessionInputs: EfficiencySessionInput[] | undefined;
	trackFullYearBackfill<T>(backfill: Promise<T>): Promise<T>;
	/** Whether the numbers on show are still being filled in; see statsLoadingState.ts. */
	readonly statsLoading: StatsLoadingState<SessionFilePreload>;
	/** Opens each view over sample data and checks what it renders. */
	readonly viewRegression: Pick<LocalViewRegressionRunner, 'handleLocalViewRegressionMessage'>;
	/** Repository PR statistics and cloud agent sessions, with their on-disk snapshots. */
	readonly githubActivity: Pick<GitHubActivityService, '_lastRepoPrStats'>;
	/** Extract custom agent name from a file:// URI pointing to a .agent.md file. */
	getEditorTypeFromPath(filePath: string): string;
	/** Whether a publication belonging to `originGeneration` may still reach a panel. */
	mayPublishAt(originGeneration: number | undefined): boolean;
	buildProgressCallback(silent: boolean, getEditors?: () => { icon: string; name: string }[], send?: (msg: object) => void): (completed: number, total: number) => void;
	/** Maps known editor display names to emoji icons for the loader animation. */
	getEditorIconForLoader(editorName: string): string;
	setEfficiencySessionSample(sample: { sources: EfficiencySessionSource[]; generation: number } | undefined): EfficiencySessionInput[];
	getCompactNumbersSetting(): boolean;
	calculateDailyStats(daysBack?: number, knownSessionFiles?: string[], onProgress?: (completed: number, total: number, editors: ReadonlySet<string>) => void): Promise<DailyTokenStats[]>;
	/** Runs are serialized. */
	calculateUsageAnalysisStats(useCache?: boolean, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<UsageAnalysisStats>;
	loadUsageSessionFiles(preloaded: SessionFilePreload[] | undefined, cutoffMs: number): Promise<{ results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[]; totalFiles: number }>;
	computeLastActivityKey(sessionData: SessionFileCache, mtime: number): string;
	/** Skill name -> description, for the Efficiency Skills tab. */
	_buildSkillDescriptions(sessionInputs?: readonly { skillCalls?: Record<string, number> }[]): Record<string, string>;
	calculateEstimatedCost(modelUsage: ModelUsage, pricingSource?: 'provider' | 'copilot'): number;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'provisionalUsageStats'>;
	readonly dashboardPanel: Pick<DashboardPanel, 'isBackendConfigured'>;
	/** The shared loading screen — the one document that deliberately still declares `lang="en"`. */
	getLoadingHtml(webview: vscode.Webview, startedAtMs?: number): string;
}

export class EfficiencyPanel {
	/**
	 * Replay channel for the Efficiency panel's Value updates. Reset on every HTML replacement and
	 * on disposal: a retained snapshot is only valid for the document it was derived for.
	 */
	private readonly efficiencyMessageReplay = new WebviewMessageReplay(
		(message) => this.host.panels.efficiency?.webview.postMessage(message) ?? false,
		2_000,
		(error) => this.host.warn(`Efficiency message delivery failed: ${error}`),
	);
	/**
	 * Last successfully rendered Efficiency payload — restored if a refresh build fails, and the
	 * base for Value-only updates.
	 */
	_lastEfficiencyViewData: EfficiencyViewData | undefined;
	/** Generation the last automatic Efficiency rebuild was requested for; see requestEfficiencyRebuild(). */
	private _efficiencyRebuildRequestedFor: number | undefined;
	/**
	 * Efficiency builds queued through runEfficiencyBuild() that have not started running yet.
	 * Each will capture the live `_cacheGeneration` when it does, so while this is non-zero an
	 * invalidation needs no rebuild of its own — see planEfficiencyRebuild().
	 */
	private _efficiencyBuildsQueued = 0;
	/**
	 * The generation of the last Efficiency payload that was recorded rather than discarded. An
	 * invalidation it already covers needs no rebuild — see planEfficiencyRebuild().
	 */
	private _efficiencyBuildCompletedFor: number | undefined;
	/**
	 * The generation captured by the Efficiency build currently running, or undefined when none is.
	 * A running build that captured *this* generation is already producing the payload an
	 * invalidation wants — see planEfficiencyRebuild().
	 */
	private _efficiencyBuildRunningFor: number | undefined;
	/** Tail of the serialized Efficiency build queue; see runEfficiencyBuild(). */
	private _efficiencyBuildChain: Promise<void> = Promise.resolve();

	constructor(private readonly host: EfficiencyPanelHost) {}

	/**
	 * The Efficiency loading screen's sink: reports to whichever Efficiency panel is live.
	 *
	 * It used to be bound to the panel that started the build, so that a build outliving a
	 * closed panel could not paint onto the replacement a reopen created. That protected
	 * against two Efficiency builds reporting at once — which `runEfficiencyBuild()` had
	 * already made impossible, since both entry points queue through it. What it did instead
	 * was leave a reopened panel with a dead loading screen for the whole of the previous
	 * build's walk, while its own build sat queued behind it: the frozen bar this view was
	 * changed to stop showing, arrived at from the other direction.
	 *
	 * With at most one build in flight, its progress is the only Efficiency work happening,
	 * and so is by definition what the live panel is waiting on — its own build, or the one
	 * ahead of it in the queue. Rendering is unaffected: every render path checks
	 * `efficiencyPanel === panel` separately, so a stale build still cannot draw its result
	 * over the replacement's.
	 */
	private efficiencyLoadingSink(): (msg: object) => void {
		return makeLivePanelSink(() => this.host.panels.efficiency);
	}

	/**
	 * Requests the one automatic Efficiency rebuild a cache invalidation is owed.
	 *
	 * Two paths independently notice an invalidation and want the panel rebuilt: `clearCache()`,
	 * and a detached build discovering on completion that its payload predates the clear. Both
	 * are correct to want it and neither can be dropped — `clearCache()` is not the only writer
	 * that bumps the generation, so the build-side retry still covers the others — but together
	 * they queued two full walks for a single clear, doubling exactly the wait this view exists
	 * to make legible. Recording the generation a rebuild was requested for collapses them: the
	 * first caller through wins, the second no-ops, and a *later* invalidation gets its own.
	 */
	requestEfficiencyRebuild(): void {
		if (!this.host.panels.efficiency) { return; }
		const plan = planEfficiencyRebuild(
			this._efficiencyRebuildRequestedFor, this.host._cacheGeneration, this._efficiencyBuildsQueued,
			this._efficiencyBuildCompletedFor, this._efficiencyBuildRunningFor,
		);
		if (plan === 'already-requested') { return; }
		this._efficiencyRebuildRequestedFor = this.host._cacheGeneration;
		if (plan === 'already-built') {
			this.host.log('⚡ [Efficiency] A build has already produced data for this generation; nothing to rebuild');
			return;
		}
		if (plan === 'coalesce-onto-queued') {
			this.host.log('⚡ [Efficiency] A queued build will capture this invalidation; not queuing a second walk');
			return;
		}
		if (plan === 'coalesce-onto-running') {
			this.host.log('⚡ [Efficiency] The running build already captured this invalidation; not queuing a second walk');
			return;
		}
		void this.refreshEfficiencyPanel();
	}

	/**
	 * Releases the automatic-rebuild stamp after a build fails.
	 *
	 * requestEfficiencyRebuild() marks a generation satisfied when it defers to a build that is
	 * already queued — which assumes that build publishes. If it throws instead, the panel is left
	 * on its error or fallback state and the stamp would keep every later request for that same
	 * generation coalescing into nothing. Clearing it re-opens the retry without auto-retrying,
	 * which could loop on a build that fails every time.
	 *
	 * Identity-checked on the failed build's own generation, exactly as clearInFlightRefresh() is
	 * on its run. An unconditional clear lets a *stale* build's failure erase a stamp a newer
	 * invalidation has already set — and once that newer replacement starts, dropping the queued
	 * count to zero, the next automatic request queues a duplicate full-year walk.
	 */
	private releaseEfficiencyRebuildRequest(failedAtGeneration: number): void {
		if (this._efficiencyRebuildRequestedFor !== failedAtGeneration) { return; }
		this._efficiencyRebuildRequestedFor = undefined;
	}

	/**
	 * Serializes Efficiency builds, tracking how many are queued but not yet started.
	 *
	 * Two builds overlapping is not only a render race: they write shared caches
	 * (`lastUsageAnalysisStats`, `lastEfficiencySessionInputs`, `lastFullDailyStats`), so an older
	 * build finishing second leaves stale data behind for every later view. Running them one at a
	 * time removes that ordering problem at the source, and a queued refresh then reuses whatever
	 * the build ahead of it just cached.
	 *
	 * The count is decremented immediately before `build` runs, so a non-zero count means at least
	 * one build is still going to read the live generation. That is what lets
	 * requestEfficiencyRebuild() coalesce onto it instead of queuing a second walk.
	 *
	 * Once a build starts, that count no longer describes it, so its captured generation is
	 * recorded in `_efficiencyBuildRunningFor` for as long as it runs — a build that captured the
	 * live generation answers an invalidation just as well while running as it did while queued.
	 * The capture is taken here and *handed* to `build`, rather than each caller re-reading
	 * `_cacheGeneration` as its first statement: one capture cannot drift from the other if there
	 * is only one. It is cleared identity-checked, so a build settling after its successor started
	 * cannot erase the successor's registration.
	 */
	private runEfficiencyBuild<T>(build: (generation: number) => Promise<T>): Promise<T> {
		this._efficiencyBuildsQueued++;
		const { result, chain } = chainBuild(this._efficiencyBuildChain, async () => {
			this._efficiencyBuildsQueued--;
			const generation = this.host._cacheGeneration;
			this._efficiencyBuildRunningFor = generation;
			try { return await build(generation); }
			finally {
				if (this._efficiencyBuildRunningFor === generation) { this._efficiencyBuildRunningFor = undefined; }
			}
		});
		this._efficiencyBuildChain = chain;
		return result;
	}

	// ── Efficiency view ───────────────────────────────────────────────

	/**
	 * Opens the Efficiency panel: weekly ratio trends, month-over-month deltas,
	 * cost-change attribution (volume vs. efficiency vs. model mix), and value signals.
	 */
	public async showEfficiency(): Promise<void> {
		this.host.log('⚡ Opening Efficiency view');
		this.host.navigation.recordViewVisit('efficiency');

		// Already open — just reveal it. Recomputing here would make re-focusing the
		// tab as slow as a cold open; the Refresh button is the way to get new data.
		if (this.host.panels.efficiency) {
			this.host.panels.efficiency.reveal();
			this.host.log('⚡ Efficiency view revealed (already exists)');
			return;
		}

		// Create the panel before computing anything so the tab appears immediately,
		// then swap the loading screen for the rendered view once the data is ready.
		this.host.panels.efficiency = vscode.window.createWebviewPanel(
			'copilotEfficiency', 'AI Efficiency Trends',
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: true },
			// `media` is needed for the shared loading screen's icon; `dist/webview` for the view bundle.
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [
					vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview'),
					vscode.Uri.joinPath(this.host.extensionUri, 'media'),
				],
			}
		);
		this.host.panels.efficiency.webview.onDidReceiveMessage(async (message) => {
			if (this.host.viewRegression.handleLocalViewRegressionMessage(message)) { return; }
			if (await this.host.dispatchSharedCommand(message)) { return; }
			if (message.command === 'refresh') { await this.host.dispatch('refresh:efficiency', () => this.refreshEfficiencyPanel()); }
			if (message.command === 'analyzeTtft') { await this.host.diagnosticsPanel.handleAnalyzeTtft(message); }
			if (message.command === 'efficiencyWebviewReady') {
				const replayed = await this.efficiencyMessageReplay.markReady();
				this.host.log(`📨 Efficiency webview ready (${message.reason ?? 'unknown'}); replayed: ${replayed.length ? replayed.join(', ') : 'nothing buffered'}`);
			}
		});
		this.host.panels.efficiency.onDidDispose(() => {
			this.host.log('⚡ Efficiency view closed');
			this.host.panels.efficiency = undefined;
			// Transient per-document state: a later cold open derives Value from the latest
			// Repository PR snapshot on its own.
			this.efficiencyMessageReplay.reset();
			this._lastEfficiencyViewData = undefined;
		});

		const panel = this.host.panels.efficiency;
		this.installEfficiencyDocument(panel, this.host.getLoadingHtml(panel.webview));

		// Build the data in the background rather than awaiting it here: showEfficiency() is
		// wrapped in dispatch()'s in-flight guard, which only releases the 'showEfficiency' key
		// once this function returns. Awaiting the (potentially long) data build would keep that
		// key locked — if the user closes the panel and reopens it before the build finishes, the
		// reopen would be silently dropped as "already in flight" (same fix as showChart above).
		void (async () => {
			let generation = this.host._cacheGeneration;
			try {
				await this.showProvisionalEfficiency(panel);
				if (this.host.panels.efficiency !== panel) { return; }
				const data = await this.runEfficiencyBuild(startedAt => {
					generation = startedAt;
					return this.buildEfficiencyViewData(false, this.efficiencyLoadingSink(), generation);
				});
				// Record the payload even if this panel is gone: it is valid data, and a later
				// refresh falls back to it rather than stranding its panel on the loading screen.
				// A payload the caches have outlived is not rendered: the clear that invalidated
				// it is precisely a statement that this data is no longer current. Nothing else
				// will redraw this panel though — clearCache() refreshes the token stats, not
				// this view — so rebuild rather than leaving the loading screen up forever.
				if (!this.recordEfficiencyPayload(data, generation)) {
					if (this.host.panels.efficiency === panel) { this.requestEfficiencyRebuild(); }
					return;
				}
				// The user may have closed the panel while the data was being computed.
				if (this.host.panels.efficiency !== panel) { return; }
				await this.renderEfficiencyData(panel, data);
				this.host.log('⚡ Efficiency view rendered');
			} catch (error) {
				this.host.error('Error building Efficiency view:', error);
				this.releaseEfficiencyRebuildRequest(generation);
				this.showEfficiencyError(panel, error);
			}
		})();
	}

	/**
	 * During the first scan: shows Efficiency built from the cached sessions the status bar already
	 * shows, marked as still loading, then waits for that scan so the full build after it finds every
	 * session parsed. Returns at once when there are no such sessions.
	 */
	private async showProvisionalEfficiency(panel: vscode.WebviewPanel): Promise<void> {
		const generation = this.host._cacheGeneration;
		const held = this.host.statsLoading.heldFor(generation);
		const dailyStats = this.host.currentFullDailyStats ?? this.host.currentDailyStats;
		if (!held || !dailyStats) { return; }
		try {
			const usage = await this.host.usageAnalysisPanel.provisionalUsageStats();
			if (!usage) { return; }
			const data = await this.assembleEfficiencyViewData({ dailyStats, usage, sessionInputs: this.toEfficiencySessionInputs(held) });
			if (!this.host.statsLoading.active || this.host.panels.efficiency !== panel || !this.host.mayPublishAt(generation)) { return; }
			await this.renderEfficiencyData(panel, data, true);
			await this.host.statsLoading.whenSettled(MAX_SCAN_WAIT_MS);
			// Waited long enough: the full build must not reuse the incomplete usage stats.
			if (this.host.statsLoading.active) { delete this.host._statsGeneration.usage; }
		} catch (error) {
			this.host.warn(`Efficiency could not be built from the cached sessions, waiting for the full build: ${error}`);
		}
	}

	private async refreshEfficiencyPanel(): Promise<void> {
		const panel = this.host.panels.efficiency;
		if (!panel) { return; }
		this.host.log('🔄 Refreshing Efficiency view');
		this.host.diagnosticsPanel.ttftScanCache.clear();
		// Refresh forces all three walks to recompute, so it is as slow as a cold open: the figures
		// on show stay, marked as still loading, or the loading screen goes up when there are none.
		let data: EfficiencyViewData;
		// Captured inside the queued callback, not here: a refresh waiting behind another build
		// reads the caches as they are when it finally runs, so a clear that lands during that
		// wait leaves it building from post-clear state, not stale state.
		let generation = this.host._cacheGeneration;
		try {
			data = await this.runEfficiencyBuild(async startedAt => {
				generation = startedAt;
				// Only once this refresh actually starts; queued behind an initial build, the
				// loading screen would otherwise blank the panel and sit there.
				if (this.host.panels.efficiency === panel) {
					if (this._lastEfficiencyViewData) { void panel.webview.postMessage({ command: 'statsLoading', loading: true }); }
					else { this.installEfficiencyDocument(panel, this.host.getLoadingHtml(panel.webview)); }
				}
				return this.buildEfficiencyViewData(true, this.efficiencyLoadingSink(), generation);
			});
			// Same reasoning as the initial build: show something now — the last good payload if
			// the clear left one, else the failure state — and queue the rebuild that replaces it.
			//
			// This path used to queue nothing, on the grounds that "this *is* the refresh, so
			// re-entering it would loop". That was wrong: requestEfficiencyRebuild() records the
			// generation it requested for, so a second request at the same generation no-ops and a
			// loop would need a fresh bump every round. clearCache() hid the gap by requesting the
			// rebuild itself; refreshAnalysisPanel() bumps the generation and does not, so an
			// Efficiency refresh spanning one was left showing the fallback or the staleAfterClear
			// state with nothing queued to correct it.
			if (!this.recordEfficiencyPayload(data, generation)) {
				if (this.host.panels.efficiency !== panel) { return; }
				const afterClear = this._lastEfficiencyViewData;
				// A fallback is still a freshly installed document, so it goes through the same
				// door as a normal render: buffer reset, then Value re-derived for it. Rendering
				// it directly would leave the previous document's retained snapshot armed and the
				// new one showing whatever PR data the fallback payload was built with.
				if (afterClear) { await this.renderEfficiencyData(panel, afterClear); }
				else { this.showEfficiencyError(panel, new Error(l10n.t('efficiency.error.staleAfterClear'))); }
				this.requestEfficiencyRebuild();
				return;
			}
		} catch (error) {
			// Never strand the panel on the loading screen: fall back to the last good payload,
			// which the initial build records even when its own render was skipped.
			this.host.error('Error refreshing Efficiency view:', error);
			this.releaseEfficiencyRebuildRequest(generation);
			const previous = this._lastEfficiencyViewData;
			if (this.host.panels.efficiency !== panel) { return; }
			if (previous) { await this.renderEfficiencyData(panel, previous); }
			else { this.showEfficiencyError(panel, error); }
			return;
		}
		if (this.host.panels.efficiency !== panel) { return; }
		await this.renderEfficiencyData(panel, data);
	}

	/**
	 * Installs a freshly built Efficiency document and reconciles its Value tab.
	 *
	 * Both render paths are async, so a Repository PRs result can land *while* the data is being
	 * built — it would then be baked into neither the replaced document (built too early) nor a
	 * live update (the old document is gone). Re-deriving Value here from the current snapshot and
	 * publishing it when it disagrees with what was just rendered closes that race; the replay
	 * buffer holds the message until the new document announces readiness.
	 */
	private async renderEfficiencyData(panel: vscode.WebviewPanel, data: EfficiencyViewData, statsLoading = false): Promise<void> {
		this._lastEfficiencyViewData = data;
		this.installEfficiencyDocument(panel, this.getEfficiencyHtml(panel.webview, data, statsLoading));
		await this.notifyEfficiencyValueSignals();
	}

	/**
	 * The one place the Efficiency panel's HTML is replaced.
	 *
	 * Installing a document invalidates the Value replay buffer: a retained snapshot is only
	 * meaningful for the document it was derived for. Routing every swap through here — the two
	 * loading screens, the failure state, and the rendered view — is what keeps that true without
	 * each call site remembering to, and keeps "does this path reset?" answerable by grep.
	 */
	private installEfficiencyDocument(panel: vscode.WebviewPanel, html: string): void {
		this.efficiencyMessageReplay.reset();
		panel.webview.html = html;
	}

	/**
	 * Posts a Value-only update to the live Efficiency document when the Repository PR snapshot
	 * moves its metrics.
	 *
	 * Only the Value fragment is derived and sent: no log scan, no trend recomputation and no
	 * `webview.html` replacement, so the selected tab, the Models-tab controls and the live charts
	 * all survive. Cloud-agent task loads deliberately never reach here — `aiPrs` counts
	 * bot-authored pull requests, not cloud-agent tasks.
	 */
	async notifyEfficiencyValueSignals(): Promise<void> {
		const rendered = this._lastEfficiencyViewData;
		if (!this.host.panels.efficiency || !rendered) { return; }
		const stats = this.host.githubActivity._lastRepoPrStats;
		// The instant placeholder served on cold open carries no PR data at all, so it says nothing
		// about the Value metrics. An unauthenticated snapshot *is* definitive though: it means "no
		// PR data", which is what turns populated cards back into the hint.
		if (stats && stats.authenticated && !isRealRepoPrSnapshot(stats)) { return; }
		const value = this.deriveEfficiencyValueSignals(rendered);
		if (_valueSignalsEqual(value, rendered.value)) { return; }
		this._lastEfficiencyViewData = { ...rendered, value };
		const { delivered, wasReady } = await this.efficiencyMessageReplay.publish(
			'valueSignals', { command: 'valueSignalsUpdated', value },
		);
		this.host.log(`⚡ Efficiency Value signals posted (prs=${value.userPrs ?? 'none'}, delivered=${delivered}, webviewReady=${wasReady})`);
	}

	/**
	 * Rebuilds the Value snapshot from the rendered view's own cost / apply / LOC totals plus the
	 * current PR aggregate — the lightweight alternative to re-running `buildEfficiencyViewData()`.
	 *
	 * `now` comes from the rendered snapshot so repeated derivations over an unchanged PR
	 * aggregate produce a byte-identical result (`prsPerWeek` divides by elapsed time), which is
	 * what makes the "did anything change?" comparison meaningful.
	 */
	private deriveEfficiencyValueSignals(rendered: EfficiencyViewData): ValueSignals {
		const v = rendered.value;
		return _computeValueSignals({
			...this.repoPrValueInputs(),
			periodCost: v.periodCost,
			applyUsage: { totalApplies: v.appliedBlocks, totalCodeBlocks: v.totalBlocks, applyRate: v.applyRate ?? 0 },
			linesChanged: v.linesChanged,
			locCost: v.locCost,
			now: new Date(rendered.lastUpdated),
		});
	}

	/**
	 * The PR half of the Value metrics. Null counts mean "Repository PRs were never loaded", which
	 * the Value tab renders as its actionable hint rather than as zeroes.
	 */
	private repoPrValueInputs(): Pick<ValueSignalsInput, 'userPrs' | 'mergedPrs' | 'aiPrs' | 'prsSince'> {
		// Same "is there really PR data?" test the update path uses: summing the cold-open
		// placeholder's empty repo list would render 0-PR cards instead of the never-loaded hint,
		// while an authenticated snapshot that really was fetched renders its zeroes as zeroes.
		const last = this.host.githubActivity._lastRepoPrStats;
		const prStats = last?.authenticated && isRealRepoPrSnapshot(last) ? last : undefined;
		const sumRepos = (pick: (r: RepoPrInfo) => number | undefined): number | null =>
			prStats ? prStats.repos.reduce((s, r) => s + (pick(r) ?? 0), 0) : null;
		return {
			userPrs: sumRepos(r => r.userAuthoredPrs),
			mergedPrs: sumRepos(r => r.userMergedPrs),
			aiPrs: sumRepos(r => r.aiAuthoredPrs),
			prsSince: prStats?.since ?? null,
		};
	}

	/**
	 * Collect per-session inputs (duration, retries, apply usage, skill calls) for the
	 * trailing trend weeks.
	 *
	 * This walks every session file in the window, which is the most expensive part of
	 * building the Efficiency view, so the result is memoized alongside the other
	 * `last*` stat caches and invalidated by the same paths.
	 */
	private async collectEfficiencySessionInputs(
		weeksBack = 12, useCache = true, originGeneration?: number,
	): Promise<EfficiencySessionInput[]> {
		const cachedInputs = this.host.currentEfficiencySessionInputs;
		if (useCache && cachedInputs) {
			this.host.log('⚡ [Efficiency] Using cached session inputs');
			return cachedInputs;
		}
		const startedAtGeneration = originGeneration ?? this.host._cacheGeneration;
		try {
			const { results } = await this.host.loadUsageSessionFiles(undefined, efficiencySampleCutoffMs(new Date(), weeksBack));
			const sources = results.filter((r): r is EfficiencySessionSource => !!r);
			return this.host.setEfficiencySessionSample({ sources, generation: startedAtGeneration });
		} catch (error) {
			this.host.error('Error collecting efficiency session inputs:', error);
			return [];
		}
	}

	toEfficiencySessionInputs(sessions: (Pick<SessionFilePreload, 'sessionFile' | 'sessionData' | 'mtime'> | null | undefined)[]): EfficiencySessionInput[] {
		const inputs: EfficiencySessionInput[] = [];
		for (const r of sessions) {
			if (!r || r.sessionData.interactions === 0) { continue; }
			// Must be the same resolver `calculateDailyStats` uses for `editorUsage`,
			// or an editor filter would match the daily aggregates and miss the
			// session-derived behaviour for the same editor.
			inputs.push(_toEfficiencySessionInput(r.sessionData, this.host.computeLastActivityKey(r.sessionData, r.mtime), this.host.getEditorTypeFromPath(r.sessionFile)));
			_addVendorSession(inputs, r.sessionData, this.host.computeLastActivityKey(r.sessionData, r.mtime), this.host.getEditorTypeFromPath(r.sessionFile));
		}
		return inputs;
	}

	/**
	 * Formats one boundary of a Cost Attribution window. The ranges sit next to
	 * localized table labels, so they follow the VS Code display language rather
	 * than a hardcoded en-US. VS Code can report a tag Intl rejects (the
	 * 'qps-ploc' pseudo-locale), which throws a RangeError, so an unusable tag
	 * falls back to en-US instead of taking the whole view down.
	 */
	private formatAttributionDate(date: Date): string {
		const options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' };
		try {
			return date.toLocaleDateString(vscode.env.language || undefined, options);
		} catch {
			return date.toLocaleDateString('en-US', options);
		}
	}
	/**
	 * Percentages the Efficiency build reports for its compute sub-steps. The file walk
	 * owns everything below the first of these, so the bar climbs with parsing and then
	 * keeps moving through aggregation instead of parking at one number for the wait.
	 */
	private static readonly EFFICIENCY_STEP_PCT = {
		daily: 88, usage: 92, sessions: 96, trends: 98,
	} as const;
	/**
	 * Percentage the main updateTokenStats() refresh reports for its compute step, mirroring
	 * EFFICIENCY_STEP_PCT above. Parsing owns everything below it (see loadingHtml.ts's
	 * 85%/compute-phase split). There are no later sub-steps: Details and Environmental get their
	 * real content as soon as this one finishes (see publishRefreshResult()).
	 */
	static readonly REFRESH_STATS_STEP_PCT = 88;

	/**
	 * The Efficiency panel's failure state.
	 *
	 * Every path that swaps in the loading screen needs somewhere to land when the build
	 * throws and there is no last-good payload to fall back to — a first open that fails, or
	 * a refresh after the caches were cleared. Returning silently in those cases left the
	 * panel on the loading screen for the rest of the session.
	 */
	private getEfficiencyErrorHtml(webview: vscode.Webview, error: unknown): string {
		const nonce = getNonce();
		// The detail is an error message, which can carry a file path or arbitrary text.
		const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
		const detail = esc(String(error instanceof Error ? error.message : error));
		return `<!DOCTYPE html>
		<html lang="${webviewDocumentLanguage(vscode.env.language)}">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			<title>${l10n.t('efficiency.error.title')}</title>
		</head>
		<body style="font-family:var(--vscode-font-family);padding:24px;color:var(--vscode-foreground);">
			<h2 style="margin:0 0 8px;">${esc(l10n.t('efficiency.error.title'))}</h2>
			<p style="color:var(--vscode-descriptionForeground);margin:0 0 16px;">${detail}</p>
			<button id="retry" style="padding:6px 14px;cursor:pointer;border:none;border-radius:2px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);">${esc(l10n.t('efficiency.error.retry'))}</button>
			<script nonce="${nonce}">
				const vscodeApi = acquireVsCodeApi();
				document.getElementById('retry').addEventListener('click', () => vscodeApi.postMessage({ command: 'refresh' }));
			</script>
		</body>
		</html>`;
	}

	/** Renders the failure state on `panel`, if it is still the live Efficiency panel. */
	private showEfficiencyError(panel: vscode.WebviewPanel, error: unknown): void {
		if (this.host.panels.efficiency !== panel) { return; }
		this._lastEfficiencyViewData = undefined; // nothing on show any more: the retry gets the loading screen
		this.installEfficiencyDocument(panel, this.getEfficiencyErrorHtml(panel.webview, error));
	}

	/**
	 * Records a built payload as the fallback a failed refresh renders, unless the caches it
	 * was computed from have been invalidated since the build began. Without that check a
	 * build started before `clearCache()` could finish after it and reinstate pre-clear data
	 * as the "last good" result.
	 */
	private recordEfficiencyPayload(data: EfficiencyViewData, builtAtGeneration: number): boolean {
		if (builtAtGeneration !== this.host._cacheGeneration) {
			this.host.log('⚡ [Efficiency] Discarding a payload built before the caches were cleared');
			return false;
		}
		this._lastEfficiencyViewData = data;
		this._efficiencyBuildCompletedFor = builtAtGeneration;
		return true;
	}

	/**
	 * Reports one Efficiency compute sub-step to the panel showing *its* loading screen.
	 *
	 * Deliberately not routed through sendLoadingPanelMessage(): that also reaches the details
	 * panel, whose loading screen is tracking updateTokenStats() rather than this build, so
	 * these labels would describe work it is not doing.
	 */
	private postEfficiencyStep(send: (msg: object) => void, percentage: number, label: string): void {
		send({ command: 'loadingStep', step: 'computing', percentage, label });
	}

	/**
	 * The three aggregation passes behind the Efficiency view, reporting each as a named
	 * sub-step so the loading bar keeps moving through them.
	 *
	 * Only the first parses cold files. It covers the widest window (a full year), and the
	 * other two read strict subsets of it straight out of the in-memory session cache it
	 * fills, so per-file progress is reported from that walk rather than from a separate
	 * warm-up pass over the same corpus.
	 */
	private async collectEfficiencyInputs(
		forceRecalc: boolean, send: (msg: object) => void, originGeneration: number | undefined,
	): Promise<{ dailyStats: DailyTokenStats[]; usage: UsageAnalysisStats; sessionInputs: EfficiencySessionInput[] }> {
		const stepPct = EfficiencyPanel.EFFICIENCY_STEP_PCT;
		let dailyStats: DailyTokenStats[];
		const cachedDaily = this.host.currentFullDailyStats;
		if (!forceRecalc && cachedDaily) {
			this.postEfficiencyStep(send, stepPct.daily, l10n.t('loading.efficiency.dailyActivity'));
			dailyStats = cachedDaily;
		} else {
			// No compute sub-step before the walk. The bar is monotonic and parsing owns only
			// its lower band, so posting one here would pin the bar above that band and freeze
			// it for the whole parse — the exact failure this view had at 96%. The walk's own
			// parsing ticks drive the bar instead.
			// The walk hands over the editors it has seen, so the Efficiency loader grows the
			// same pills the details loader does instead of an always-empty row.
			let seen: ReadonlySet<string> = new Set<string>();
			const report = this.host.buildProgressCallback(
				true,
				() => [...seen].map(name => ({ icon: this.host.getEditorIconForLoader(name), name })),
				send,
			);
			// Tracked (not just awaited locally) so a concurrent clearCache() can wait it out too —
			// see _pendingFullYearBackfills' own doc comment.
			dailyStats = await this.host.trackFullYearBackfill(this.host.calculateDailyStats(365, undefined, (completed, total, editors) => {
				seen = editors;
				report(completed, total);
			}));
			// Announced *after* the walk, not before it. Before, it would pin the bar above
			// parsing's band and freeze it for the whole parse; after, it is a step up from 85%
			// and the phase the PR advertises is shown on the cold open too, not only when the
			// year was already cached.
			this.postEfficiencyStep(send, stepPct.daily, l10n.t('loading.efficiency.dailyActivity'));
		}
		this.postEfficiencyStep(send, stepPct.usage, l10n.t('loading.efficiency.usageAnalysis'));
		// Both of these start *after* the full-year walk above, which repopulates the raw session
		// cache. A clearCache() landing during that walk leaves pre-clear entries in it, and these
		// two then read them as cache hits — so they are stamped with the generation this build's
		// inputs were gathered in, not the newer one they happen to start in.
		const usage = await this.host.calculateUsageAnalysisStats(!forceRecalc, undefined, originGeneration);
		this.postEfficiencyStep(send, stepPct.sessions, l10n.t('loading.efficiency.sessionSignals'));
		const sessionInputs = await this.collectEfficiencySessionInputs(EFFICIENCY_BEHAVIOR_WEEKS, !forceRecalc, originGeneration);
		this.postEfficiencyStep(send, stepPct.trends, l10n.t('loading.efficiency.buildingTrends'));
		return { dailyStats, usage, sessionInputs };
	}

	private async buildEfficiencyViewData(
		forceRecalc = false,
		send: (msg: object) => void = () => { /* no loading screen to report to */ },
		originGeneration?: number,
	): Promise<EfficiencyViewData> {
		return this.assembleEfficiencyViewData(await this.collectEfficiencyInputs(forceRecalc, send, originGeneration));
	}

	private async assembleEfficiencyViewData(
		{ dailyStats, usage, sessionInputs }: { dailyStats: DailyTokenStats[]; usage: UsageAnalysisStats; sessionInputs: EfficiencySessionInput[] },
	): Promise<EfficiencyViewData> {
		const now = new Date();
		// Assembly is shared with the desktop app (src/efficiencyViewBuilder.ts); this host only
		// gathers the inputs and supplies its settings (#2316).
		return _buildEfficiencyViewData({
			dailyStats,
			usage,
			sessionInputs,
			now,
			calculateEstimatedCost: (mu: ModelUsage, src: 'provider' | 'copilot') => this.host.calculateEstimatedCost(mu, src),
			prValueInputs: this.repoPrValueInputs(),
			formatAttributionDate: (date) => this.formatAttributionDate(date),
			backendConfigured: this.host.dashboardPanel.isBackendConfigured(),
			compactNumbers: this.host.getCompactNumbersSetting(),
			isDebugMode: this.host.context.extensionMode === vscode.ExtensionMode.Development,
			extraSkillDescriptions: this.host._buildSkillDescriptions(sessionInputs),
			ttftAvailable: true,
			vendorOverview: await _gatherVendorOverview(sessionInputs, (message) => this.host.warn(message)),
		});
	}

	private getEfficiencyHtml(webview: vscode.Webview, data: EfficiencyViewData, statsLoading: boolean): string {
		const nonce = getNonce();
		const scriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview', 'efficiency.js'),
		);
		const dataWithLocalization = {
			...data,
			statsLoading,
			...this.host.getWebviewLocaleFields(),
		};
		const initialData = JSON.stringify(dataWithLocalization).replace(/</g, '\\u003c');
		return `<!DOCTYPE html>
		<html lang="${webviewDocumentLanguage(vscode.env.language)}">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			${getCodiconStylesheetTag(webview, this.host.extensionUri)}
			<title>AI Efficiency Trends</title>
		</head>
		<body>
			<div id="root"></div>
			<script nonce="${nonce}">window.__INITIAL_EFFICIENCY__ = ${initialData};</script>
			${this.host.getSharedPanelScripts(nonce)}
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
	}
}
