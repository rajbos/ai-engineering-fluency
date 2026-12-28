/**
 * The Fluency Score view: the score, its dismissible tips, sharing it, and exporting it to PDF or PPTX.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import type { AgenticTrendPoint, UsageAnalysisPeriod } from '../../../src/types';
import { buildFluencyFeedbackIssueUrl } from '../fluencyFeedbackIssue';
import type { HookManager } from '../hookManager';
import type { SessionFilePreload } from '../refreshPolicy';
import type { LocalViewRegressionRunner } from '../services/localViewRegressionRunner';
import { buildShareCardData, type ShareCardPeriodData } from '../shareCardData';
import type { StatsLoadingState } from '../statsLoadingState';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from '../utils/webviewUtils';
import { webviewDocumentLanguage } from '../webviewDocumentLanguage';
import type { ChartPanel } from './chartPanel';
import type { PanelHost } from './panelHost';
import { t as l10nT } from '../l10n';
import type { FluencyLevelViewerPanel } from './fluencyLevelViewerPanel';
import type { DashboardPanel } from './dashboardPanel';
import type { UsageAnalysisPanel } from './usageAnalysisPanel';
import type { PeriodStatsService } from '../services/periodStatsService';
import type { StatsStore } from '../services/statsStore';
import { plainNotificationText } from '../utils/notificationText';

const l10n = { t: l10nT };

// ── extension.ts module-level helpers ────────────────────────────────────────

/** Type guard for the social platforms supported by `maturityHandleShareToSocial`. */
function isSharePlatform(value: unknown): value is 'linkedin' | 'bluesky' | 'mastodon' {
	return value === 'linkedin' || value === 'bluesky' || value === 'mastodon';
}

/** What {@link MaturityPanel} needs from the extension; `CopilotTokenTracker` provides it. */
export interface MaturityPanelHost extends PanelHost {
	readonly stats: Pick<StatsStore, 'detailed'>;
	readonly hookManager: HookManager;
	/** Whether the numbers on show are still being filled in; see statsLoadingState.ts. */
	readonly statsLoading: StatsLoadingState<SessionFilePreload>;
	/** Opens each view over sample data and checks what it renders. */
	readonly viewRegression: Pick<LocalViewRegressionRunner, 'handleLocalViewRegressionMessage'>;
	/** The Chart view. */
	readonly chartPanel: Pick<ChartPanel, 'downloadChartImage' | 'saveChartImageData'>;
	readonly periodStats: Pick<PeriodStatsService, 'calculateDetailedStats'>;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'provisionalUsageStats'>;
	/** Calculate maturity scores across 6 categories using last 30 days of usage data. */
	calculateMaturityScores(useCache?: boolean, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<{
		overallStage: number;
		overallLabel: string;
		categories: { category: string; icon: string; stage: number; evidence: string[]; tips: string[] }[];
		period: UsageAnalysisPeriod;
		lastUpdated: string;
		agenticTrend?: AgenticTrendPoint[];
	}>;
	readonly fluencyLevelViewerPanel: Pick<FluencyLevelViewerPanel, 'getFluencyLevelData'>;
	readonly dashboardPanel: Pick<DashboardPanel, 'isBackendConfigured'>;
	/** The shared loading screen — the one document that deliberately still declares `lang="en"`. */
	getLoadingHtml(webview: vscode.Webview, startedAtMs?: number): string;
}

export class MaturityPanel {
	constructor(private readonly host: MaturityPanelHost) {}

	public async showMaturity(): Promise<void> {
		this.host.log('🎯 Opening Copilot Fluency Score dashboard');
		this.host.navigation.recordViewVisit('maturity');
		if (this.host.panels.maturity) { this.host.panels.maturity.dispose(); this.host.panels.maturity = undefined; }
		const isDebugMode = this.host.context.extensionMode === vscode.ExtensionMode.Development;
		this.host.panels.maturity = vscode.window.createWebviewPanel(
			'copilotMaturity', l10n.t('pptxTitle'),
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: true },
			{
				enableScripts: true,
				retainContextWhenHidden: false,
				localResourceRoots: [
					vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview'),
					vscode.Uri.joinPath(this.host.extensionUri, 'media'),
				],
			}
		);
		this.host.panels.maturity.webview.onDidReceiveMessage(async (message) => { await this.handleMaturityMessage(message); });
		this.host.panels.maturity.onDidDispose(() => { this.host.log('🎯 Copilot Fluency Score dashboard closed'); this.host.panels.maturity = undefined; });

		const panel = this.host.panels.maturity;
		panel.webview.html = this.host.getLoadingHtml(panel.webview);
		void (async () => {
			await this.host.usageAnalysisPanel.provisionalUsageStats(); // so the scores below need no session walk of their own during the first scan
			const [, maturityData, dismissedTips] = await Promise.all([
				this.host.context.globalState.update('fluencyScore.everOpened', true),
				this.host.calculateMaturityScores(true),
				this.getDismissedFluencyTips(),
			]);
			const shareCard = await this.loadShareCardData();
			if (this.host.panels.maturity !== panel) { return; }
			const fluencyLevels = isDebugMode ? this.host.fluencyLevelViewerPanel.getFluencyLevelData(isDebugMode).categories : undefined;
			panel.webview.html = this.getMaturityHtml(panel.webview, {
				...maturityData,
				shareCard,
				dismissedTips,
				isDebugMode,
				fluencyLevels,
				installedHooks: this.host.hookManager.getInstalledHooks(),
			});
		})();
	}

	private async handleMaturityMessage(message: any): Promise<void> {
		if (this.host.viewRegression.handleLocalViewRegressionMessage(message)) { return; }
		if (await this.host.dispatchSharedCommand(message)) { return; }
		const simpleCommands: Record<string, () => Promise<void>> = {
			refresh: () => this.host.dispatch('refresh:maturity', () => this.refreshMaturityPanel()),
			searchMcpExtensions: () => this.host.dispatch('searchMcpExtensions', () => vscode.commands.executeCommand('workbench.extensions.search', '@tag:mcp')),
			shareToIssue: () => this.host.dispatch('shareToIssue', () => this.maturityHandleShareToIssue()),
			resetDismissedTips: () => this.host.dispatch('resetDismissedTips', async () => { await this.resetDismissedFluencyTips(); await this.refreshMaturityPanel(); }),
			downloadChartImage: () => this.host.dispatch('downloadChartImage', () => this.host.chartPanel.downloadChartImage()),
			exportImageFailed: async () => { vscode.window.showErrorMessage('Failed to export the Fluency Score image. The dashboard was not ready yet; try again once it has finished loading.'); },
			shareToSocialFailed: async () => { vscode.window.showErrorMessage('Failed to generate share card image.'); },
		};
		if (simpleCommands[message.command]) { await simpleCommands[message.command](); return; }
		await this.handleMaturityConditionalMessage(message);
	}

	private async handleMaturityConditionalMessage(message: any): Promise<void> {
		switch (message.command) {
			case 'dismissTips': if (message.category) { await this.host.dispatch('dismissTips', async () => { await this.dismissFluencyTips(message.category); await this.refreshMaturityPanel(); }); } break;
			case 'installHook': if (message.hookId) { await this.maturityHandleInstallHook(message.hookId); } break;
			case 'uninstallHook': if (message.hookId) { await this.maturityHandleUninstallHook(message.hookId); } break;
			default: await this.handleMaturityExportCommand(message); break;
		}
	}

	private async handleMaturityExportCommand(message: any): Promise<void> {
		switch (message.command) {
			case 'saveChartImage': if (message.data) { await this.host.dispatch('saveChartImage', () => this.host.chartPanel.saveChartImageData(message.data, message.kind === 'toolbox')); } break;
			case 'exportPdf': if (message.data) { await this.host.dispatch('exportPdf', () => this.exportFluencyScorePdf(message.data)); } break;
			case 'exportPptx': if (message.data) { await this.host.dispatch('exportPptx', () => this.exportFluencyScorePptx(message.data)); } break;
			case 'copyText': if (typeof message.text === 'string') { await this.host.dispatch('copyText:maturity', () => this.maturityHandleCopyText(message.text)); } break;
				case 'shareToSocial': if (message.dataUrl && isSharePlatform(message.platform)) { await this.host.dispatch('shareToSocial', () => this.maturityHandleShareToSocial(message.platform, message.dataUrl)); } break;
		}
	}

	private async maturityHandleCopyText(text: string): Promise<void> {
		await vscode.env.clipboard.writeText(text);
		void vscode.window.showInformationMessage(l10n.t('share.summaryCopied'));
	}

	private async maturityHandleInstallHook(hookId: string): Promise<void> {
		try {
			await this.host.hookManager.installHook(hookId);
			const hooksDir = this.host.hookManager.getHooksDirectory();
			const choice = await vscode.window.showInformationMessage(
				plainNotificationText(`✅ Session reminder installed. Hook scripts written to ${hooksDir} — they will activate in your next Copilot agent session.`),
				'Open Hooks Folder'
			);
			if (choice === 'Open Hooks Folder') {
				await vscode.env.openExternal(vscode.Uri.file(hooksDir));
			}
		} catch (err) {
			vscode.window.showErrorMessage(plainNotificationText(`Failed to install hook: ${err instanceof Error ? err.message : String(err)}`));
		}
		await this.refreshMaturityPanel();
	}

	private async maturityHandleUninstallHook(hookId: string): Promise<void> {
		try {
			await this.host.hookManager.uninstallHook(hookId);
			vscode.window.showInformationMessage(plainNotificationText(`Removed session reminder for "${hookId}".`));
		} catch (err) {
			vscode.window.showErrorMessage(plainNotificationText(`Failed to remove hook: ${err instanceof Error ? err.message : String(err)}`));
		}
		await this.refreshMaturityPanel();
	}

	private async maturityHandleShareToIssue(): Promise<void> {
		const scores = await this.host.calculateMaturityScores();
		const issueUrl = buildFluencyFeedbackIssueUrl(l10n.t('fluencyScoreFeedbackTitle'), scores.overallLabel, scores.categories);
		await vscode.env.openExternal(vscode.Uri.parse(issueUrl));
	}

/**
 * Aggregated per-period editor/session/token totals for the Fluency Score share card. Uses the
 * cached all-session aggregate, computing it when absent, so every offered period is truthful.
 */
private async loadShareCardData(): Promise<ShareCardPeriodData[] | undefined> {
	try {
		const stats = this.host.stats.detailed ?? (await this.host.periodStats.calculateDetailedStats()).stats;
		return buildShareCardData(stats);
	} catch (err) {
		this.host.warn(`Share card data unavailable: ${err}`);
		return undefined;
	}
}

private async refreshMaturityPanel(): Promise<void> {
	if (!this.host.panels.maturity) {
		return;
	}

	this.host.log('🔄 Refreshing Copilot Fluency Score dashboard');
	const maturityData = await this.host.calculateMaturityScores(false); // Force recalculation on refresh
	const dismissedTips = await this.getDismissedFluencyTips();
	const shareCard = await this.loadShareCardData();
	if (!this.host.panels.maturity) { return; }
	const isDebugMode = this.host.context.extensionMode === vscode.ExtensionMode.Development;
	const fluencyLevels = isDebugMode ? this.host.fluencyLevelViewerPanel.getFluencyLevelData(isDebugMode).categories : undefined;
	this.host.panels.maturity.webview.html = this.getMaturityHtml(this.host.panels.maturity.webview, { ...maturityData, shareCard, dismissedTips, isDebugMode, fluencyLevels, installedHooks: this.host.hookManager.getInstalledHooks() });
	this.host.log('✅ Copilot Fluency Score dashboard refreshed');
}

private async getDismissedFluencyTips(): Promise<string[]> {
	return this.host.context.globalState.get<string[]>('dismissedFluencyTips', []);
}

private async dismissFluencyTips(category: string): Promise<void> {
	const dismissed = await this.getDismissedFluencyTips();
	if (!dismissed.includes(category)) {
		dismissed.push(category);
		await this.host.context.globalState.update('dismissedFluencyTips', dismissed);
		this.host.log(`Dismissed fluency tips for category: ${category}`);
	}
}

private async resetDismissedFluencyTips(): Promise<void> {
	await this.host.context.globalState.update('dismissedFluencyTips', []);
	this.host.log('Reset all dismissed fluency tips');
}

  /**
   * Saves the generated share-card image to a temp file, copies the caption to the clipboard,
   * and opens the chosen social platform so the user can paste and attach the image.
   */
  private async maturityHandleShareToSocial(platform: 'linkedin' | 'bluesky' | 'mastodon', dataUrl: string): Promise<void> {
    const base64Match = dataUrl.match(/^data:image\/png;base64,(.+)$/);
    if (!base64Match) {
      void vscode.window.showErrorMessage('Failed to process share card image.');
      return;
    }

    let platformUrl: string;
    const marketplaceUrl = 'https://marketplace.visualstudio.com/items?itemName=RobBos.ai-engineering-fluency';
    switch (platform) {
      case 'linkedin':
        platformUrl = `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(marketplaceUrl)}`;
        break;
      case 'bluesky':
        platformUrl = 'https://bsky.app/intent/compose';
        break;
      case 'mastodon': {
        const instance = await vscode.window.showInputBox({
          prompt: 'Enter your Mastodon instance (e.g., mastodon.social)',
          placeHolder: 'mastodon.social',
          value: 'mastodon.social',
        });
        if (!instance) { return; }
        platformUrl = `https://${instance}/share`;
        break;
      }
      default:
        platformUrl = marketplaceUrl;
    }

    const fileName = `ai-engineering-fluency-share-${Date.now()}.png`;
    const tempDir = this.host.context.globalStorageUri
      ? vscode.Uri.joinPath(this.host.context.globalStorageUri, 'share-cards')
      : vscode.Uri.file(path.join(this.host.context.extensionPath, '.tmp', 'share-cards'));
    await vscode.workspace.fs.createDirectory(tempDir);
    const filePath = path.join(tempDir.fsPath, fileName);
    const uri = vscode.Uri.file(filePath);
    const buffer = Buffer.from(base64Match[1], 'base64');
    await vscode.workspace.fs.writeFile(uri, buffer);

    const shareText = l10n.t('shareText');
    await vscode.env.clipboard.writeText(shareText);
    await vscode.env.openExternal(vscode.Uri.parse(platformUrl));

    const selection = await vscode.window.showInformationMessage(
      'Share card image saved and caption copied to clipboard.',
      'Open Image',
    );
    if (selection === 'Open Image') {
      void vscode.env.openExternal(uri);
    }
    this.host.log(`Shared fluency score card to ${platform}`);
  }

  /**
   * Export Copilot Fluency Score as a landscape PDF with screenshot images
   */
  private async exportFluencyScorePdf(images: { label: string; dataUrl: string }[]): Promise<void> {
    try {
      const jsPDF = (await import("jspdf")).default;
      const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file("copilot-fluency-score.pdf"), filters: { "PDF Document": ["pdf"] }, title: "Export Fluency Score Report" });
      if (!uri) { return; }
      const pdf = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();
      const margin = 10;
      for (let i = 0; i < images.length; i++) {
        if (i > 0) { pdf.addPage(); }
        this.pdfAddPage(pdf, images[i].dataUrl, i, images.length, pageWidth, pageHeight, margin);
      }
      const pdfBuffer = Buffer.from(pdf.output("arraybuffer"));
      await vscode.workspace.fs.writeFile(uri, pdfBuffer);
      void (async () => { const sel = await vscode.window.showInformationMessage(plainNotificationText(`Fluency Score PDF saved to ${uri.fsPath}`), "Open PDF"); if (sel === "Open PDF") { void vscode.env.openExternal(uri); } })();
      this.host.log(`Fluency Score PDF exported to ${uri.fsPath}`);
    } catch (error) {
      this.host.error("Failed to export PDF", error instanceof Error ? error : new Error(String(error)));
      void vscode.window.showErrorMessage(plainNotificationText(`Failed to export PDF: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  private pdfAddPage(pdf: any, imgData: string, pageIndex: number, totalPages: number, pageWidth: number, pageHeight: number, margin: number): void {
    pdf.setFontSize(8); pdf.setTextColor(128, 128, 128);
    pdf.text(l10n.t('pdfReportTitle', (pageIndex + 1).toString(), totalPages.toString()), margin, 7);
    pdf.text(new Date().toLocaleDateString(), pageWidth - margin, 7, { align: "right" });
    const availW = pageWidth - 2 * margin;
    const availH = pageHeight - 2 * margin - 5;
    const imgProps = pdf.getImageProperties(imgData);
    const scale = Math.min(availW / imgProps.width, availH / imgProps.height);
    const drawW = imgProps.width * scale; const drawH = imgProps.height * scale;
    const x = margin + (availW - drawW) / 2; const y = margin + 5 + (availH - drawH) / 2;
    pdf.addImage(imgData, "PNG", x, y, drawW, drawH);
    pdf.setFontSize(8); pdf.setTextColor(128, 128, 128);
    pdf.text(l10n.t('pdfGeneratedBy'), pageWidth / 2, pageHeight - 5, { align: "center" });
  }

  private async exportFluencyScorePptx(images: { label: string; dataUrl: string }[]): Promise<void> {
    try {
      const PptxGenJSModule = await import("pptxgenjs");
      const PptxGenJS = PptxGenJSModule.default as any;
      const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file("copilot-fluency-score.pptx"), filters: { "PowerPoint Presentation": ["pptx"] }, title: "Export Fluency Score as PowerPoint" });
      if (!uri) { return; }
      const pptx = new PptxGenJS();
      pptx.layout = "LAYOUT_WIDE"; pptx.author = l10n.t('pptxAuthor');
      pptx.subject = l10n.t('pptxSubject'); pptx.title = l10n.t('pptxTitle');
      const slideW = 13.33; const slideH = 7.5;
      const maxW = slideW - 0.8; const maxH = slideH - 1.0;
      for (const img of images) { this.pptxAddImageSlide(pptx, img.dataUrl, slideW, slideH, maxW, maxH); }
      const pptxBuffer = (await pptx.write({ outputType: "nodebuffer" })) as Buffer;
      await vscode.workspace.fs.writeFile(uri, pptxBuffer);
      void (async () => { const sel = await vscode.window.showInformationMessage(plainNotificationText(`Fluency Score PPTX saved to ${uri.fsPath}`), "Open File"); if (sel === "Open File") { void vscode.env.openExternal(uri); } })();
      this.host.log(`Fluency Score PPTX exported to ${uri.fsPath}`);
    } catch (error) {
      this.host.error("Failed to export PPTX", error instanceof Error ? error : new Error(String(error)));
      void vscode.window.showErrorMessage(plainNotificationText(`Failed to export PPTX: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  private pptxGetImageSize(dataUrl: string, maxW: number, maxH: number): { w: number; h: number } {
    try {
      const base64 = dataUrl.split(",")[1];
      const buf = Buffer.from(base64, "base64");
      if (buf.length > 24 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        const pxW = buf.readUInt32BE(16); const pxH = buf.readUInt32BE(20);
        if (pxW > 0 && pxH > 0) {
          const aspect = pxW / pxH;
          if (aspect > maxW / maxH) { return { w: maxW, h: maxW / aspect }; }
          return { w: maxH * aspect, h: maxH };
        }
      }
    } catch { /* fall back to max dimensions */ }
    return { w: maxW, h: maxH };
  }

  private pptxAddImageSlide(pptx: any, dataUrl: string, slideW: number, slideH: number, maxW: number, maxH: number): void {
    const slide = pptx.addSlide();
    slide.background = { color: "1b1b1e" };
    const { w: imgW, h: imgH } = this.pptxGetImageSize(dataUrl, maxW, maxH);
    const x = (slideW - imgW) / 2; const y = (slideH - 1.0 - imgH) / 2 + 0.1;
    slide.addImage({ data: dataUrl, x, y, w: imgW, h: imgH });
    slide.addText(l10n.t('pptxGeneratedBy'), { x: 0, y: 7.0, w: 13.33, h: 0.4, fontSize: 8, color: "808080", align: "center" });
  }

  getMaturityHtml(
    webview: vscode.Webview,
    data: {
      overallStage: number;
      overallLabel: string;
      categories: {
        category: string;
        icon: string;
        stage: number;
        evidence: string[];
        tips: string[];
      }[];
      period: UsageAnalysisPeriod;
      lastUpdated: string;
      agenticTrend?: AgenticTrendPoint[];
      shareCard?: ShareCardPeriodData[];
      dismissedTips?: string[];
      isDebugMode?: boolean;
      installedHooks?: string[];
      fluencyLevels?: Array<{
        category: string;
        icon: string;
        levels: Array<{
          stage: number;
          label: string;
          description: string;
          thresholds: string[];
          tips: string[];
        }>;
      }>;
    },
  ): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.host.extensionUri, "dist", "webview", "maturity.js"),
    );

    const dataWithBackend = {
      ...data,
      backendConfigured: this.host.dashboardPanel.isBackendConfigured(),
      statsLoading: this.host.statsLoading.active,
      ...this.host.getWebviewLocaleFields(),
    };
    const initialData = JSON.stringify(dataWithBackend).replace(
      /</g,
      "\\u003c",
    );

    return `<!DOCTYPE html>
		<html lang="${webviewDocumentLanguage(vscode.env.language)}">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			${getCodiconStylesheetTag(webview, this.host.extensionUri)}
			<title>${l10n.t('pptxTitle')}</title>
		</head>
		<body>
			<div id="root"></div>
			<script nonce="${nonce}">window.__INITIAL_MATURITY__ = ${initialData};</script>
			${this.host.getSharedPanelScripts(nonce, 'maturity')}
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
  }
}
