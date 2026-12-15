/**
 * Messages shown around startup: onboarding, one-time news banners, unknown MCP tools and newly
 * discovered editors.
 */
import * as vscode from 'vscode';
import type { SessionDiscovery } from '../../../src/sessionDiscovery';
import type { UsageAnalysisStats } from '../../../src/types';
import { getUnknownToolNames } from '../../../src/utils/toolUtils';
import * as packageJson from '../../package.json';
import { mergeNotifiedEditors, mergeSeenEditors } from '../editorDiscovery';
import type { NotificationBudget } from '../notificationBudget';
import { determineOnboardingAction } from '../onboarding';
import type { SessionFilePreload } from '../refreshPolicy';
import { t as l10nT } from '../l10n';
import type { MaturityPanel } from '../panels/maturityPanel';
import type { EfficiencyPanel } from '../panels/efficiencyPanel';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';
import type { DiagnosticsPanel } from '../panels/diagnosticsPanel';

const l10n = { t: l10nT };

/** What {@link StartupNotices} needs from the extension; `CopilotTokenTracker` provides it. */
export interface StartupNoticesHost {
	readonly sessionDiscovery: SessionDiscovery;
	readonly context: vscode.ExtensionContext;
	/** Shared once-a-day budget for unsolicited notifications; see notificationBudget.ts. */
	readonly notifyBudget: NotificationBudget;
	readonly toolNameMap: { [key: string]: string };
	log(message: string): void;
	/** Runs are serialized. */
	calculateUsageAnalysisStats(useCache?: boolean, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<UsageAnalysisStats>;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'showUsageAnalysisOnToolsTab'>;
	readonly maturityPanel: Pick<MaturityPanel, 'showMaturity'>;
	readonly efficiencyPanel: Pick<EfficiencyPanel, 'showEfficiency'>;
	readonly diagnosticsPanel: Pick<DiagnosticsPanel, 'showDiagnosticReport'>;
}

export class StartupNotices {
	static readonly SEEN_EDITORS_STATE_KEY = 'discovery.seenEditors';
	static readonly NOTIFIED_EDITORS_STATE_KEY = 'discovery.notifiedEditors';

	constructor(private readonly host: StartupNoticesHost) {}

	/**
	 * After the initial scan, decide whether to show onboarding guidance.
	 * Branches on three cases:
	 *   1. Returning user (`hasSeenOnboarding` already set) — do nothing.
	 *   2. Genuine first use (no files, no discovery error) — show welcome notification.
	 *   3. Discovery failure (no files + adapter error) — route to Diagnostics.
	 * When data is found, the flag is marked so subsequent runs skip this.
	 */
	async checkAndShowOnboarding(): Promise<void> {
		const hasSeenOnboarding = this.host.context.globalState.get<boolean>('hasSeenOnboarding', false);
		const sessionFilesCount = this.host.sessionDiscovery.lastDiscoveryFilesCount;
		const hadDiscoveryError = this.host.sessionDiscovery.lastDiscoveryHadError;

		// Compute action from pre-update state so the decision is stable.
		const action = determineOnboardingAction(hasSeenOnboarding, sessionFilesCount, hadDiscoveryError);

		// Mark as seen whenever data is present so future runs skip onboarding.
		if (sessionFilesCount > 0) {
			await this.host.context.globalState.update('hasSeenOnboarding', true);
		}

		switch (action) {
			case 'welcome': {
				const message = l10n.t('onboarding.welcome.message');
				const openFluencyScore = l10n.t('onboarding.welcome.openFluencyScore');
				const learnMore = l10n.t('onboarding.welcome.learnMore');
				await this.host.notifyBudget.tryClaim('welcome', { urgent: true }); // first use: always shown, uses up today's budget
				const choice = await vscode.window.showInformationMessage(
					message,
					openFluencyScore,
					learnMore,
				);
				await this.host.context.globalState.update('hasSeenOnboarding', true);
				if (choice === openFluencyScore) {
					await this.host.maturityPanel.showMaturity();
				} else if (choice === learnMore) {
					await vscode.env.openExternal(vscode.Uri.parse('https://github.com/rajbos/ai-engineering-fluency#supported-editors'));
				}
				break;
			}
			case 'diagnostics': {
				// Shown on every startup while discovery keeps failing, so at most once a week.
				if (!(await this.host.notifyBudget.tryClaim('onboardingDiagnostics', { minDaysBetween: 7 }))) { break; }
				const message = l10n.t('onboarding.diagnostics.message');
				const openDiagnostics = l10n.t('onboarding.diagnostics.openDiagnostics');
				const choice = await vscode.window.showWarningMessage(
					message,
					openDiagnostics,
				);
				if (choice === openDiagnostics) {
					await this.host.diagnosticsPanel.showDiagnosticReport();
				}
				break;
			}
			default:
				break;
		}
	}

	async showFluencyScoreNewsBanner(): Promise<void> {
		const dismissedKey = 'news.fluencyScoreBanner.v1.dismissed';
		if (this.host.context.globalState.get<boolean>(dismissedKey)) {
			return;
		}
		// If the user already opened the fluency view themselves, no need to prompt them
		const fluencyViewedKey = 'fluencyScore.everOpened';
		if (this.host.context.globalState.get<boolean>(fluencyViewedKey)) {
			await this.host.context.globalState.update(dismissedKey, true);
			return;
		}
		const openCountKey = 'extension.openCount';
		const openCount = (this.host.context.globalState.get<number>(openCountKey) ?? 0) + 1;
		await this.host.context.globalState.update(openCountKey, openCount);
		if (openCount < 5) {
			return;
		}
		if (!(await this.host.notifyBudget.tryClaim('fluencyScoreBanner'))) { return; }
		const message = l10n.t('news.fluencyScoreBanner.message');
		const open = l10n.t('news.fluencyScoreBanner.open');
		const dismiss = l10n.t('news.fluencyScoreBanner.dismiss');
		const choice = await vscode.window.showInformationMessage(
			message,
			open,
			dismiss
		);
		await this.host.context.globalState.update(dismissedKey, true);
		if (choice === open) {
			await this.host.maturityPanel.showMaturity();
		}
	}

	/**
	 * Shows a one-time popup pointing users at the new Efficiency view. Fires once per
	 * install: the dismissed flag is set immediately so the notification never reappears,
	 * even if the user ignores it. Can be cleared from Diagnostics > Debug for re-testing.
	 */
	async showEfficiencyTabNewsBanner(): Promise<void> {
		const dismissedKey = 'news.efficiencyTab.v1.dismissed';
		if (this.host.context.globalState.get<boolean>(dismissedKey)) {
			return;
		}
		if (!(await this.host.notifyBudget.tryClaim('efficiencyTabBanner'))) { return; }
		await this.host.context.globalState.update(dismissedKey, true);
		const message = l10n.t('news.efficiencyTabBanner.message');
		const open = l10n.t('news.efficiencyTabBanner.open');
		const choice = await vscode.window.showInformationMessage(
			message,
			open
		);
		if (choice === open) {
			await this.host.efficiencyPanel.showEfficiency();
		}
	}

	async showUnknownMcpToolsBanner(): Promise<void> {
		const dismissedKey = 'news.unknownMcpTools.dismissedVersion';
		const dismissedVersion = this.host.context.globalState.get<string>(dismissedKey);
		if (dismissedVersion === packageJson.version) {
			return;
		}
		const openCountKey = 'extension.unknownMcpOpenCount';
		const openCount = (this.host.context.globalState.get<number>(openCountKey) ?? 0) + 1;
		await this.host.context.globalState.update(openCountKey, openCount);
		if (openCount < 8) {
			return;
		}
		const stats = await this.host.calculateUsageAnalysisStats(true);
		const unknownTools = getUnknownToolNames(
			stats,
			this.host.toolNameMap,
			vscode.workspace.getConfiguration('aiEngineeringFluency').get<string[]>('suppressedUnknownTools', []),
		);
		if (unknownTools.length === 0 || !(await this.host.notifyBudget.tryClaim('unknownMcpTools'))) {
			return;
		}
		const open = l10n.t('button.openUsageAnalysis');
		const dismiss = l10n.t('button.dismiss');
		const choice = await vscode.window.showInformationMessage(
			`🔌 Found ${unknownTools.length} tool${unknownTools.length > 1 ? 's' : ''} without friendly names. Help improve the extension by reporting them.`,

			open,
			dismiss
		);
		await this.host.context.globalState.update(dismissedKey, packageJson.version);
		if (choice === open) {
			await this.host.usageAnalysisPanel.showUsageAnalysisOnToolsTab('unknown-mcp-tools-section');
		}
	}

	async storeDiscoveredEditorsAndNotify(discoveredEditors: Iterable<string>): Promise<void> {
		const existingSeenEditors = this.host.context.globalState.get<string[] | undefined>(
			StartupNotices.SEEN_EDITORS_STATE_KEY,
			undefined,
		);
		const existingNotifiedEditors = this.host.context.globalState.get<string[] | undefined>(
			StartupNotices.NOTIFIED_EDITORS_STATE_KEY,
			undefined,
		);
		const { seenEditors, newEditors } = mergeSeenEditors(existingSeenEditors, discoveredEditors);

		const changed =
			existingSeenEditors === undefined ||
			existingSeenEditors.length !== seenEditors.length ||
			existingSeenEditors.some((editor, i) => editor !== seenEditors[i]);
		if (changed) {
			await this.host.context.globalState.update(StartupNotices.SEEN_EDITORS_STATE_KEY, seenEditors);
		}
		const { notifiedEditors, editorsToNotify } = mergeNotifiedEditors(existingNotifiedEditors, newEditors);
		const notifiedChanged =
			existingNotifiedEditors === undefined ||
			existingNotifiedEditors.length !== notifiedEditors.length ||
			existingNotifiedEditors.some((editor, i) => editor !== notifiedEditors[i]);
		if (notifiedChanged) {
			await this.host.context.globalState.update(StartupNotices.NOTIFIED_EDITORS_STATE_KEY, notifiedEditors);
		}
		if (editorsToNotify.length === 0) { return; }

		const names = editorsToNotify.join(', ');
		this.host.log(`🆕 New editor${editorsToNotify.length > 1 ? 's' : ''} discovered: ${names}`);
		if (!(await this.host.notifyBudget.tryClaim('newEditor'))) { return; } // today's notification was already used
		void vscode.window.showInformationMessage(
			editorsToNotify.length === 1
				? `🆕 New editor detected: ${editorsToNotify[0]}. New session data from this editor is now included in your stats.`
				: `🆕 New editors detected: ${names}. New session data from these editors is now included in your stats.`
		);
	}
}
