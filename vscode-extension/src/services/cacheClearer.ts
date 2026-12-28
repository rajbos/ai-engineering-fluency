/**
 * Emptying the caches: on the user's Clear Cache, and when another window did it.
 */
import * as vscode from 'vscode';
import type { CacheManager } from '../cacheManager';
import { t as l10nT } from '../l10n';
import type { DashboardPanel } from '../panels/dashboardPanel';
import type { DiagnosticsPanel } from '../panels/diagnosticsPanel';
import type { EfficiencyPanel } from '../panels/efficiencyPanel';
import type { PanelSlots } from '../panels/panelSlots';
import type { GitHubActivityService } from './githubActivityService';
import type { StatsRefresher } from './statsRefresher';
import type { StatsStore } from './statsStore';
import { plainNotificationText } from '../utils/notificationText';

const l10n = { t: l10nT };

/** What {@link CacheClearer} needs from the extension; `CopilotTokenTracker` provides it. */
export interface CacheClearerHost {
	readonly panels: Pick<PanelSlots, 'diagnostics' | 'efficiency'>;
	readonly cacheManager: Pick<CacheManager, 'cache' | 'clearAllCachedData' | 'deleteSharedSnapshot'>;
	readonly outputChannel: Pick<vscode.OutputChannel, 'show'>;
	readonly stats: Pick<StatsStore, 'invalidate'>;
	readonly refresher: Pick<StatsRefresher, 'hasRunningWork' | 'updateTokenStats' | 'waitForRunningWork'>;
	readonly githubActivity: Pick<GitHubActivityService, 'clearGitHubActivityCaches'>;
	readonly dashboardPanel: Pick<DashboardPanel, 'lastDashboardData'>;
	readonly diagnosticsPanel: Pick<DiagnosticsPanel, 'diagnosticsCachedFiles' | 'diagnosticsHasLoadedFiles' | 'loadDiagnosticDataInBackground' | 'ttftScanCache'>;
	readonly efficiencyPanel: Pick<EfficiencyPanel, '_lastEfficiencyViewData' | 'requestEfficiencyRebuild'>;
	log(message: string): void;
	warn(message: string): void;
	error(message: string, error?: unknown): void;
}

export class CacheClearer {
	constructor(private readonly host: CacheClearerHost) {}

	public async clearCache(): Promise<void> {
		try {
			// Show the output channel so users can see what's happening
			this.host.outputChannel.show(true);
			this.host.log('Clearing session file cache...');

			// A refresh, backfill or parse still running would write its sessions back into the cache
			// after this emptied it. Looped, and checked right before the clear with no await between:
			// waiting takes real time, in which a timer can start the next refresh.
			while (this.host.refresher.hasRunningWork()) { await this.host.refresher.waitForRunningWork(); }

			const cacheSize = this.host.cacheManager.cache.size;
			this.host.cacheManager.clearAllCachedData();

			// Everything invalidating happens before the next await. A build starting during the await
			// would otherwise capture the new generation, read a value that had not been dropped yet,
			// and pass for current with pre-clear data. A build already running is answered by the
			// generation: its result is recorded under the one it started in, which this supersedes.
			this.dropComputedData();

			// Delete the on-disk snapshot so it isn't reloaded after restart. deleteSharedSnapshot()
			// itself now serializes on the shared cache lock before deleting, so a writer already
			// mid-flight when clearAllCachedData() ran above — this window's own checkpoint or
			// persistRefreshResult() save, or another window's entirely — cannot land its rename
			// after this delete and resurrect the data this clear is removing. See that method's
			// doc comment for why the lock, not just the in-memory clear generation, is required.
			//
			// Its return value distinguishes a fully durable clear (both the on-disk snapshot delete
			// and the epoch marker write actually landed) from one that only cleared this window's
			// own memory: this window's own cache is empty either way, but only the former is visible
			// to a peer window at all — see deleteSharedSnapshot()'s doc comment for both failure
			// branches this can mean.
			const durablyCleared = await this.host.cacheManager.deleteSharedSnapshot();

			// The GitHub-activity caches (Repository PRs, Cloud Agent tasks) are separate files
			// with their own policy, so deleting the session snapshot does not touch them. Clear
			// Cache is expected to clear everything — but never to sign the user out.
			await this.host.githubActivity.clearGitHubActivityCaches();

			this.dropDiagnosticsFiles();

			if (durablyCleared) {
				this.host.log(`Cache cleared successfully. Removed ${cacheSize} entries.`);
				vscode.window.showInformationMessage('Cache cleared successfully. Reloading statistics...');
			} else {
				// Deliberately generic: durablyCleared is false for either failure branch inside
				// deleteSharedSnapshot() (the epoch write itself failing, or the snapshot delete
				// failing before the epoch is even touched), and this message must not claim to know
				// which one happened.
				this.host.warn(`Cache cleared locally (removed ${cacheSize} entries), but could not durably record the clear for other open windows.`);
				vscode.window.showWarningMessage(l10n.t('cacheClear.epochNotPersistedWarning'));
			}

			// Trigger a refresh after clearing the cache
			this.host.log('Reloading token statistics...');
			await this.host.refresher.updateTokenStats();
			this.host.log('Token statistics reloaded successfully.');

			// The Efficiency panel is not part of that refresh — _runRefreshCore() publishes to the
			// details, chart, analysis and environmental panels, not this one — and showEfficiency()
			// returns early for an already-open panel. Without this, an open Efficiency view keeps
			// showing pre-clear numbers indefinitely until the user clicks Refresh. Detached
			// deliberately: the rebuild is a full walk, and the panel puts up its own loading screen
			// with live progress while it runs, so there is nothing for clearCache() to wait on.
			if (this.host.panels.efficiency) {
				this.host.log('⚡ Rebuilding the open Efficiency view after the clear...');
				this.host.efficiencyPanel.requestEfficiencyRebuild();
			}
		} catch (error) {
			this.host.error('Error clearing cache:', error);
			vscode.window.showErrorMessage(plainNotificationText('Failed to clear cache: ' + error));
		}
	}

	/**
	 * Mirrors clearCache()'s own local-clear invalidation, minus the two steps that are
	 * clearCache()-specific rather than cache-state invalidation: clearAllCachedData() (the
	 * CacheManager whose own detection this is reacting to already dropped its session cache)
	 * and deleteSharedSnapshot()/the success-or-warning message (this window isn't the one
	 * that cleared, so there's nothing here for it to delete or announce). Everything else
	 * clearCache() does to make sure THIS window stops serving pre-clear data applies equally
	 * to a peer-detected clear:
	 * - The computed statistics: CacheManager has no visibility into the stats store, so without this a view like showDetails() could keep
	 *   rendering statistics computed before the peer's clear even though the underlying
	 *   session cache was correctly dropped.
	 * - The diagnostics caches: same shape of staleness, for the diagnostics view's own
	 *   loaded-files tracking and model-usage handlers.
	 * - The open Efficiency panel: unlike the other panels (which get republished by the next
	 *   periodic refresh once the invalidation forces a recompute), showEfficiency()
	 *   returns immediately for an already-open panel and the regular refresh never publishes
	 *   to it — nothing else would ever push it a rebuild.
	 */
	onPeerClear(): void {
		this.dropComputedData();
		this.dropDiagnosticsFiles();

		if (this.host.panels.efficiency) {
			this.host.log('⚡ Rebuilding the open Efficiency view after a peer window\'s clear...');
			this.host.efficiencyPanel.requestEfficiencyRebuild();
		}

		// Resetting diagnosticsHasLoadedFiles alone only affects the *next* request a webview
		// happens to send — it does not itself make one happen. An already-open panel's next
		// modelUsageResult request would just see the reset flag and reply with
		// stillLoading: true forever, with nothing having scheduled a real load to eventually
		// flip it back. Proactively kicking off the same background load
		// showDiagnosticReport() already triggers whenever the panel is revealed closes that
		// gap, mirroring the Efficiency panel's own explicit rebuild above.
		if (this.host.panels.diagnostics) {
			this.host.log('🔍 Reloading the open Diagnostic Report after a peer window\'s clear...');
			this.host.diagnosticsPanel.loadDiagnosticDataInBackground(this.host.panels.diagnostics);
		}
	}

	/** Drops everything computed from the session cache; results still being computed no longer count. */
	private dropComputedData(): void {
		this.host.stats.invalidate();
		this.host.dashboardPanel.lastDashboardData = undefined;
		this.host.efficiencyPanel._lastEfficiencyViewData = undefined;
	}

	/** Makes the Diagnostics view load its session files again. */
	private dropDiagnosticsFiles(): void {
		this.host.diagnosticsPanel.diagnosticsHasLoadedFiles = false;
		this.host.diagnosticsPanel.diagnosticsCachedFiles = [];
		this.host.diagnosticsPanel.ttftScanCache.clear();
	}
}
