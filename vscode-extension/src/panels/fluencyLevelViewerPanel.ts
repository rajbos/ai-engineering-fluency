/**
 * The Fluency Level Viewer: what each stage of every fluency category asks for.
 */
import * as vscode from 'vscode';
import { getFluencyLevelData as _getFluencyLevelData } from '../../../src/maturityScoring';
import type { LocalViewRegressionRunner } from '../services/localViewRegressionRunner';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from '../utils/webviewUtils';
import { webviewDocumentLanguage } from '../webviewDocumentLanguage';
import type { PanelHost } from './panelHost';
import type { DashboardPanel } from './dashboardPanel';

/** What {@link FluencyLevelViewerPanel} needs from the extension; `CopilotTokenTracker` provides it. */
export interface FluencyLevelViewerPanelHost extends PanelHost {
	/** Opens each view over sample data and checks what it renders. */
	readonly viewRegression: Pick<LocalViewRegressionRunner, 'handleLocalViewRegressionMessage'>;
	readonly dashboardPanel: Pick<DashboardPanel, 'isBackendConfigured'>;
}

export class FluencyLevelViewerPanel {
	constructor(private readonly host: FluencyLevelViewerPanelHost) {}

  public async showFluencyLevelViewer(): Promise<void> {
    const isDebugMode = false;

    this.host.log("🔍 Opening Scoring Guide");
    this.host.navigation.recordViewVisit('fluency-level-viewer');

    // If panel already exists, dispose and recreate with fresh data
    if (this.host.panels.fluencyLevelViewer) {
      this.host.panels.fluencyLevelViewer.dispose();
      this.host.panels.fluencyLevelViewer = undefined;
    }

    const fluencyLevelData = this.getFluencyLevelData(isDebugMode);

    this.host.panels.fluencyLevelViewer = vscode.window.createWebviewPanel(
      "copilotFluencyLevelViewer",
      "Scoring Guide",
      { viewColumn: vscode.ViewColumn.One, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [
          vscode.Uri.joinPath(this.host.extensionUri, "dist", "webview"),
        ],
      },
    );

    this.host.panels.fluencyLevelViewer.webview.onDidReceiveMessage(
      async (message) => {
        if (this.host.viewRegression.handleLocalViewRegressionMessage(message)) { return; }
        if (await this.host.dispatchSharedCommand(message)) { return; }
        if (message.command === "refresh") {
          await this.host.dispatch('refresh:fluencyLevelViewer', () => this.refreshFluencyLevelViewerPanel());
        }
      },
    );

    this.host.panels.fluencyLevelViewer.webview.html = this.getFluencyLevelViewerHtml(
      this.host.panels.fluencyLevelViewer.webview,
      fluencyLevelData,
    );

    this.host.panels.fluencyLevelViewer.onDidDispose(() => {
      this.host.log("🔍 Fluency Level Viewer closed");
      this.host.panels.fluencyLevelViewer = undefined;
    });
  }

  private async refreshFluencyLevelViewerPanel(): Promise<void> {
    if (!this.host.panels.fluencyLevelViewer) {
      return;
    }

    const isDebugMode = false;
    this.host.log("🔄 Refreshing Scoring Guide");
    const fluencyLevelData = this.getFluencyLevelData(isDebugMode);
    this.host.panels.fluencyLevelViewer.webview.html = this.getFluencyLevelViewerHtml(
      this.host.panels.fluencyLevelViewer.webview,
      fluencyLevelData,
    );
    this.host.log("✅ Scoring Guide refreshed");
  }

  getFluencyLevelData(isDebugMode: boolean): ReturnType<typeof _getFluencyLevelData> {
		return _getFluencyLevelData(isDebugMode);
  }

  private getFluencyLevelViewerHtml(
    webview: vscode.Webview,
    data: {
      categories: Array<{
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
      isDebugMode: boolean;
    },
  ): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this.host.extensionUri,
        "dist",
        "webview",
        "fluency-level-viewer.js",
      ),
    );

    const dataWithBackend = {
      ...data,
      backendConfigured: this.host.dashboardPanel.isBackendConfigured(),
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
		<title>Scoring Guide</title>
	</head>
	<body>
		<div id="root"></div>
		<script nonce="${nonce}">window.__INITIAL_FLUENCY_LEVEL_DATA__ = ${initialData};</script>
		${this.host.getSharedPanelScripts(nonce, 'fluency-level-viewer')}
		<script nonce="${nonce}" src="${scriptUri}"></script>
	</body>
	</html>`;
  }
}
