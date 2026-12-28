/**
 * Opening a view, and landing on the tab or section a deep link asked for once the webview is ready.
 * Also owns What's New, which announces surfaces the user has not visited yet.
 */
import * as vscode from 'vscode';
import * as packageJson from '../../package.json';
import { t as l10nT } from '../l10n';
import { localPanelOpener } from '../localPanels';
import { type NotificationBudget, showWithTurnOff } from '../notificationBudget';
import type { PanelSlots } from '../panels/panelSlots';
import { isUsageAnalysisTab } from '../usageAnalysisTabs';
import { buildAboutViewData } from '../whatsNew/aboutViewData';
import { EMPTY_WHATS_NEW_STATE, planAnnouncement, reconcileVersion, sanitizeState, type WhatsNewState } from '../whatsNew/announcer';
import { type FeatureSurface, type FeatureViewId, findFeature, WHATS_NEW_RELEASES } from '../whatsNew/catalog';
import { SurfaceRevealQueue } from '../whatsNew/surfaceRevealQueue';
import { findViewIndexEntry, type ViewIndexNavigation } from '../whatsNew/viewIndex';
import { hasVisitedSince, recordVisit, sanitizeVisits, type ViewVisitMap } from '../whatsNew/visits';
import type { EnvironmentalPanel } from '../panels/environmentalPanel';
import type { DetailsPanel } from '../panels/detailsPanel';
import type { ChartPanel } from '../panels/chartPanel';
import type { MaturityPanel } from '../panels/maturityPanel';
import type { FluencyLevelViewerPanel } from '../panels/fluencyLevelViewerPanel';
import type { EfficiencyPanel } from '../panels/efficiencyPanel';
import type { DashboardPanel } from '../panels/dashboardPanel';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';
import type { DiagnosticsPanel } from '../panels/diagnosticsPanel';
import { plainNotificationText } from '../utils/notificationText';

const l10n = { t: l10nT };

/** How long a "take me there" request waits for its panel to finish loading before it is dropped. */
const SURFACE_REVEAL_TTL_MS = 60_000;

/** What {@link ViewNavigator} needs from the extension; `CopilotTokenTracker` provides it. */
export interface ViewNavigatorHost {
	/** The open panel of each view. */
	readonly panels: Pick<PanelSlots, 'analysis' | 'chart' | 'dashboard' | 'details' | 'diagnostics' | 'efficiency' | 'environmental' | 'fluencyLevelViewer' | 'maturity'>;
	readonly context: vscode.ExtensionContext;
	/** Shared once-a-day budget for unsolicited notifications; see notificationBudget.ts. */
	readonly notifyBudget: NotificationBudget;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'pendingAnalysisNavigation' | 'showUsageAnalysis' | 'showUsageAnalysisOnTab'>;
	log(message: string): void;
	warn(message: string): void;
	error(message: string, error?: unknown): void;
	readonly detailsPanel: Pick<DetailsPanel, 'showDetails'>;
	readonly environmentalPanel: Pick<EnvironmentalPanel, 'showEnvironmental'>;
	readonly chartPanel: Pick<ChartPanel, 'showChart'>;
	readonly maturityPanel: Pick<MaturityPanel, 'showMaturity'>;
	readonly fluencyLevelViewerPanel: Pick<FluencyLevelViewerPanel, 'showFluencyLevelViewer'>;
	readonly efficiencyPanel: Pick<EfficiencyPanel, 'showEfficiency'>;
	readonly dashboardPanel: Pick<DashboardPanel, 'showDashboard'>;
	readonly diagnosticsPanel: Pick<DiagnosticsPanel, 'showDiagnosticReport'>;
}

export class ViewNavigator {
	/**
	 * "Take me there" requests waiting for their panel to load or acknowledge
	 * them. See whatsNew/surfaceRevealQueue.ts for the handshake.
	 */
	readonly surfaceReveals = new SurfaceRevealQueue<FeatureViewId, ViewIndexNavigation, vscode.WebviewPanel>(SURFACE_REVEAL_TTL_MS);
	/** Bumped by every navigation, so a slow opener never focuses its panel after a newer one started. */
	private surfaceNavGeneration = 0;
	/** What the user has already been told about; see `src/whatsNew/announcer.ts`. */
	private _whatsNewState: WhatsNewState = { ...EMPTY_WHATS_NEW_STATE };
	/** Last time the user opened each view / tab; see `src/whatsNew/visits.ts`. */
	private _viewVisits: ViewVisitMap = {};
	/** Resolves once the persisted what's-new bookkeeping has been read and reconciled. */
	_whatsNewReady: Promise<void> | undefined;

	// ── What's New: view-visit tracking and one-at-a-time announcements ──────────
	//
	// Three pieces, all of them deliberately quiet:
	//   1. Every panel open (and every tab switch inside one) stamps a timestamp,
	//      so we can tell what the user found on their own.
	//   2. On an upgrade, the catalog's features for the crossed versions are
	//      queued — at most one per release.
	//   3. The startup pass announces at most one queued feature per calendar day,
	//      skipping anything the user has since opened themselves.
	// The full rule set lives in `src/whatsNew/announcer.ts`; keep it there rather
	// than growing conditions here.

	/** Key under which the announcement bookkeeping is persisted. */
	private static readonly WHATS_NEW_STATE_KEY = 'whatsNew.state';
	/** Key under which the per-view/per-tab last-opened stamps are persisted. */
	private static readonly WHATS_NEW_VISITS_KEY = 'whatsNew.viewVisits';

	constructor(private readonly host: ViewNavigatorHost) {}

	/**
	 * Loads the what's-new bookkeeping and reconciles it against the running
	 * version. Runs at construction so the queue is already correct by the time
	 * `scheduleInitialUpdate` gets around to announcing anything.
	 */
	async loadWhatsNewState(): Promise<void> {
		try {
			this._viewVisits = sanitizeVisits(this.host.context.globalState.get(ViewNavigator.WHATS_NEW_VISITS_KEY));
			const stored = sanitizeState(this.host.context.globalState.get(ViewNavigator.WHATS_NEW_STATE_KEY));
			const reconciled = reconcileVersion({
				releases: WHATS_NEW_RELEASES,
				state: stored,
				currentVersion: packageJson.version,
				now: new Date(),
				// Everyone already using the extension when this bookkeeping shipped
				// arrives here with no stored version. `hasSeenOnboarding` is the only
				// signal that separates them from a genuinely new install, and it
				// decides whether they hear about this release at all.
				isFreshInstall: !this.host.context.globalState.get<boolean>('hasSeenOnboarding', false),
			});
			this._whatsNewState = reconciled;
			if (reconciled !== stored) {
				await this.host.context.globalState.update(ViewNavigator.WHATS_NEW_STATE_KEY, reconciled);
				if (reconciled.pending.length > stored.pending.length) {
					this.host.log(`📣 What's New: queued ${reconciled.pending.length - stored.pending.length} feature(s) after upgrade to ${packageJson.version}`);
				}
			}
		} catch (error) {
			this.host.warn(`What's New state load failed: ${error}`);
		}
	}

	/**
	 * Records that the user is looking at a view (and, when given, a specific tab
	 * inside it). Fire-and-forget: this is a hint for suppressing notifications,
	 * never something a panel should wait on.
	 */
	public recordViewVisit(view: FeatureViewId, tab?: string): void {
		const surface: FeatureSurface = tab ? { view, tab } : { view };
		const updated = recordVisit(this._viewVisits, surface, new Date().toISOString());
		if (updated === this._viewVisits) { return; }
		this._viewVisits = updated;
		void this.host.context.globalState.update(ViewNavigator.WHATS_NEW_VISITS_KEY, updated)
			.then(undefined, (error) => this.host.warn(`What's New visit save failed: ${error}`));
	}

	/** True when the user has not turned the new-feature notifications off. */
	private whatsNewNotificationsEnabled(): boolean {
		return vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>('whatsNew.notificationsEnabled', true);
	}

	/**
	 * Announces at most one new view/tab/section, at most once a day. The decision
	 * — including which feature and whether to say anything at all — belongs to
	 * `planAnnouncement`; this method only persists the outcome and shows the toast.
	 *
	 * State is written before the notification is shown, matching the older news
	 * banners: an ignored notification still counts as shown, because re-offering
	 * it on the next window open is the exact noise this feature exists to avoid.
	 */
	async showWhatsNewNotification(): Promise<void> {
		if (!this.whatsNewNotificationsEnabled()) { return; }
		// The startup delay makes this all but certain already, but announcing
		// against a half-loaded queue would double-announce, so make it explicit.
		await this._whatsNewReady;
		// Leave the queue untouched while another notification already used today's budget.
		if (!(await this.host.notifyBudget.canShow('whatsNew'))) { return; }
		const plan = planAnnouncement({
			releases: WHATS_NEW_RELEASES,
			state: this._whatsNewState,
			visits: this._viewVisits,
			now: new Date(),
		});
		if (plan.state !== this._whatsNewState) {
			this._whatsNewState = plan.state;
			await this.host.context.globalState.update(ViewNavigator.WHATS_NEW_STATE_KEY, plan.state);
		}
		const announcement = plan.announcement;
		if (!announcement) { return; }

		const { feature, release } = announcement;
		this.host.log(`📣 What's New: announcing "${l10nT(feature.titleKey)}" from ${release.version}`);
		const kindLabel = feature.kind === 'view' ? 'view' : feature.kind === 'tab' ? 'tab' : 'section';
		const takeMeThere = l10n.t('whatsNew.takeMeThere');
		const seeAll = l10n.t('whatsNew.seeAll');
		await this.host.notifyBudget.tryClaim('whatsNew');
		const choice = await showWithTurnOff('info',
			`✨ New ${kindLabel}: ${l10nT(feature.titleKey)} — ${l10nT(feature.descriptionKey)}`,
			'whatsNew.notificationsEnabled',
			takeMeThere,
			seeAll,
		);
		if (choice === takeMeThere) {
			await this.openWhatsNewFeature(feature.id);
		} else if (choice === seeAll) {
			await this.showWhatsNew();
		}
	}

	/** Opens the surface a catalog feature lives on, landing on its tab and section. */
	async openWhatsNewFeature(featureId: string): Promise<void> {
		const entry = findFeature(featureId);
		if (!entry) {
			this.host.warn(`What's New: unknown feature id "${featureId}"`);
			return;
		}
		const { view, tab, anchor } = entry.feature.surface;
		await this.openViewSurface(view, { ...(tab ? { tab } : {}), ...(anchor ? { anchor } : {}) });
	}

	/** Runs a navigation without blocking the command dispatcher, reporting a failure the way dispatch() would. */
	startNavigation(label: string, navigate: () => Promise<void>): void {
		navigate().catch((error: unknown) => {
			this.host.error(`Opening ${label} failed`, error);
			vscode.window.showErrorMessage(plainNotificationText(l10n.t('viewIndex.navigationFailed', error instanceof Error ? error.message : String(error))));
		});
	}

	/** Opens the view, tab and section a View index entry points at. */
	public async openViewIndexEntry(entryId: string): Promise<void> {
		const entry = findViewIndexEntry(entryId);
		if (!entry) {
			this.host.warn(`View index: unknown entry id "${entryId}"`);
			return;
		}
		this.host.log(`🧭 View index: opening ${entry.path.join(' › ')}`);
		await this.openViewSurface(entry.view, entry.nav);
	}

	/**
	 * Opens a view as the user asked for it — a header button or a command, no
	 * tab or section. Unlike calling the view's opener directly, this also
	 * cancels any deep link still pending for that view, so it can no longer
	 * switch tabs or scroll after the user went to the view itself.
	 */
	public async openView(view: FeatureViewId): Promise<void> {
		await this.openViewSurface(view, {});
	}

	/** The open panel for a view, if any. */
	private getPanelForView(view: FeatureViewId): vscode.WebviewPanel | undefined {
		const panels: Partial<Record<FeatureViewId, vscode.WebviewPanel | undefined>> = {
			details: this.host.panels.details,
			chart: this.host.panels.chart,
			usage: this.host.panels.analysis,
			maturity: this.host.panels.maturity,
			efficiency: this.host.panels.efficiency,
			environmental: this.host.panels.environmental,
			diagnostics: this.host.panels.diagnostics,
			'fluency-level-viewer': this.host.panels.fluencyLevelViewer,
			dashboard: this.host.panels.dashboard,
		};
		return panels[view];
	}

	/** The usage panel's side of {@link openViewSurface}: a known tab is a deep link, anything else is the view itself. */
	private async openUsageSurface(nav: ViewIndexNavigation): Promise<void> {
		if (nav.tab && isUsageAnalysisTab(nav.tab)) {
			await this.host.usageAnalysisPanel.showUsageAnalysisOnTab(nav.tab, nav.anchor);
			return;
		}
		// Going to the view itself supersedes a deep link still waiting for the
		// panel to be ready, which would otherwise redirect this open later.
		this.host.usageAnalysisPanel.pendingAnalysisNavigation = undefined;
		const wasOpen = this.host.panels.analysis;
		await this.runOpenerFocused('usage', () => this.host.usageAnalysisPanel.showUsageAnalysis());
		// A deep link that already reached the webview may still be waiting for its
		// section to render; drop that too.
		if (wasOpen && wasOpen === this.host.panels.analysis) {
			void wasOpen.webview.postMessage({ command: 'cancelPendingNavigation' });
		}
	}

	/**
	 * Opens a view and lands on a tab and section within it. The usage panel has
	 * its own navigation protocol (`switchTab`); every other panel takes a
	 * `revealSurface` request (see webview/shared/surfaceNavigation.ts).
	 */
	private async openViewSurface(view: FeatureViewId, nav: ViewIndexNavigation): Promise<void> {
		if (view === 'logviewer') {
			// The log viewer only opens on a specific session file, so a catalog feature
			// living there (e.g. Copilot Fusion routing) lands where sessions are opened from:
			// Recent Sessions, with a pointer to what to do next.
			await this.host.usageAnalysisPanel.showUsageAnalysisOnTab('sessions');
			void vscode.window.showInformationMessage(l10n.t('whatsNew.logviewerHint'));
			return;
		}
		if (view === 'usage') {
			await this.openUsageSurface(nav);
			return;
		}
		const openers: Partial<Record<FeatureViewId, () => Promise<void>>> = {
			details: () => this.host.detailsPanel.showDetails(),
			chart: () => this.host.chartPanel.showChart(),
			maturity: () => this.host.maturityPanel.showMaturity(),
			efficiency: () => this.host.efficiencyPanel.showEfficiency(),
			environmental: () => this.host.environmentalPanel.showEnvironmental(),
			diagnostics: () => this.host.diagnosticsPanel.showDiagnosticReport(),
			// `logviewer` is deliberately absent: it only opens against a specific
			// session file, so it can never be the destination of a catalog entry.
			'fluency-level-viewer': () => this.host.fluencyLevelViewerPanel.showFluencyLevelViewer(),
			dashboard: () => this.host.dashboardPanel.showDashboard(),
		};
		const open = openers[view] ?? localPanelOpener(view);
		if (!open) { return; }
		const hasTarget = !!(nav.tab || nav.subtab || nav.anchor || nav.selector);
		if (!hasTarget) {
			this.surfaceReveals.clear(view);
			const existing = this.getPanelForView(view);
			const panel = await this.runOpenerFocused(view, open);
			// An already-open panel may still be waiting to carry out an earlier
			// reveal; going to the view itself supersedes it.
			if (panel && panel === existing) {
				void panel.webview.postMessage({ command: 'cancelReveal' });
			}
			return;
		}
		// Held before opening: a panel the opener creates may report ready before `open` resolves.
		const existingPanel = this.getPanelForView(view);
		this.surfaceReveals.request(view, nav, existingPanel);
		const panel = await this.runOpenerFocused(view, open, (created) => {
			// A new panel exists once the opener's synchronous part ran: bind the
			// request to it now, before the opener's data load resolves.
			if (created !== existingPanel) { this.surfaceReveals.bind(view, created); }
		});
		const postNow = this.surfaceReveals.opened(view, panel);
		if (!panel) { return; }
		if (postNow) {
			// The opener reused the panel. Post now; if the webview is reloading
			// (a hidden panel without retained context) the message may be lost, so
			// the request stays held until the webview acknowledges it or the
			// reloaded page reports ready.
			void panel.webview.postMessage({ command: 'revealSurface', requestId: this.surfaceReveals.currentId(view), ...postNow });
		}
	}

	/**
	 * Runs a view's opener and focuses its panel. Openers create their panel (with
	 * preserveFocus) before their first await and then load data, so the panel is
	 * focused right when it appears — not after a slow load, by which time the user
	 * may be somewhere else. Only if no panel existed synchronously is it focused
	 * after the opener resolves, and then only if no newer navigation started since.
	 * `onPanel` sees the panel as soon as it exists.
	 */
	async runOpenerFocused(
		view: FeatureViewId,
		open: () => Promise<void>,
		onPanel?: (panel: vscode.WebviewPanel) => void,
	): Promise<vscode.WebviewPanel | undefined> {
		const generation = ++this.surfaceNavGeneration;
		const opening = open();
		const early = this.getPanelForView(view);
		if (early) {
			onPanel?.(early);
			early.reveal(undefined, false);
		}
		await opening;
		const panel = this.getPanelForView(view);
		if (panel && !early && generation === this.surfaceNavGeneration) {
			onPanel?.(panel);
			panel.reveal(undefined, false);
		}
		return panel;
	}

	flushPendingSurfaceReveal(view: FeatureViewId): void {
		const panel = this.getPanelForView(view);
		if (!panel) { return; }
		// Held until the webview acknowledges it with surfaceRevealHandled.
		const nav = this.surfaceReveals.ready(view, panel);
		if (nav) { void panel.webview.postMessage({ command: 'revealSurface', requestId: this.surfaceReveals.currentId(view), ...nav }); }
	}

	/** The About card and What's New release list shown in Diagnostics › About. */
	buildAboutGroupData(): ReturnType<typeof buildAboutViewData> {
		return buildAboutViewData({
			pkg: packageJson,
			displayName: l10nT('displayName'),
			description: l10nT('description'),
			t: l10nT,
			// "Not opened yet" is measured from when this build first ran, not from the dawn of
			// time: a tab visited on an older version says nothing about what changed in it since.
			isUnseen: (feature) => !hasVisitedSince(this._viewVisits, feature.surface, this._whatsNewState.versionSeenAt),
		});
	}

	/** Opens What's New, which lives in Diagnostics › About. */
	public async showWhatsNew(): Promise<void> {
		this.host.log("📣 Opening What's New (Diagnostics › About)");
		await this.openViewSurface('diagnostics', { tab: 'whats-new' });
	}
}
