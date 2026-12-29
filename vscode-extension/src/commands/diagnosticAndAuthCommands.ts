/**
 * Registers the diagnostics, cache, insights-state and GitHub sign-in commands.
 */
import * as vscode from 'vscode';
import type { CacheClearer } from '../services/cacheClearer';
import type { WindsurfDataAccess } from '../../../src/windsurf';
import { formatWindsurfDiagnosticsContent } from '../windsurfDiagnosticsReport';
import type { LocalViewRegressionRunner } from '../services/localViewRegressionRunner';
import type { GitHubAccountService } from '../services/githubAccountService';
import type { ViewNavigator } from '../services/viewNavigator';
import type { InsightsService } from '../services/insightsService';
import { plainNotificationText } from '../utils/notificationText';

/** What this module needs from the extension; `CopilotTokenTracker` provides it. */
export interface DiagnosticAndAuthCommandsHost {
	readonly windsurf: WindsurfDataAccess;
	log(message: string): void;
	readonly viewRegression: Pick<LocalViewRegressionRunner, 'runLocalViewRegression'>;
	readonly cacheClearer: Pick<CacheClearer, 'clearCache'>;
	readonly insights: Pick<InsightsService, 'resetInsightsState'>;
	readonly navigation: Pick<ViewNavigator, 'openView'>;
	readonly github: Pick<GitHubAccountService, 'authenticateWithGitHub' | 'signOutFromGitHub'>;
}

async function handleWindsurfDiagnosticsCommand(tokenTracker: DiagnosticAndAuthCommandsHost): Promise<void> {
  try {
    const diagnostics = await tokenTracker.windsurf.runDiagnostics();
    const doc = await vscode.workspace.openTextDocument({
      content: formatWindsurfDiagnosticsContent(diagnostics),
      language: 'markdown'
    });
    await vscode.window.showTextDocument(doc);
  } catch (error) {
    vscode.window.showErrorMessage(plainNotificationText(`Failed to run Windsurf diagnostics: ${error instanceof Error ? error.message : String(error)}`));
  }
}

export function registerDiagnosticAndAuthCommands(context: vscode.ExtensionContext, tokenTracker: DiagnosticAndAuthCommandsHost): void {
  const showFluencyLevelViewerCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showFluencyLevelViewer",
    async () => {
      tokenTracker.log("Show fluency level viewer command called");
      await tokenTracker.navigation.openView('fluency-level-viewer');
    },
  );

  const runLocalViewRegressionCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.runLocalViewRegression",
    async () => {
      tokenTracker.log("Run local view regression command called");
      await tokenTracker.viewRegression.runLocalViewRegression();
    },
  );

  // Register the generate diagnostic report command
  const generateDiagnosticReportCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.generateDiagnosticReport",
    async () => {
      tokenTracker.log("Generate diagnostic report command called");
      await tokenTracker.navigation.openView('diagnostics');
    },
  );

  // Register the clear cache command
  const clearCacheCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.clearCache",
    async () => {
      tokenTracker.log("Clear cache command called");
      await tokenTracker.cacheClearer.clearCache();
    },
  );

	const resetInsightsStateCommand = vscode.commands.registerCommand(
		"aiEngineeringFluency.resetInsightsState",
		async () => {
			tokenTracker.log("Reset insights state command called");
			await tokenTracker.insights.resetInsightsState();
		},
	);

  // Register the GitHub authentication command
  const authenticateGitHubCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.authenticateGitHub",
    async () => {
      tokenTracker.log("GitHub authentication command called");
      await tokenTracker.github.authenticateWithGitHub();
    },
  );

  const signOutGitHubCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.signOutGitHub",
    async () => {
      tokenTracker.log("GitHub sign out command called");
      await tokenTracker.github.signOutFromGitHub();
    },
  );

  const windsurfDiagnosticsCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.checkWindsurfStatus",
    async () => {
      tokenTracker.log("Windsurf diagnostics command called");
      await handleWindsurfDiagnosticsCommand(tokenTracker);
    },
  );

  context.subscriptions.push(
    showFluencyLevelViewerCommand,
    runLocalViewRegressionCommand,
    generateDiagnosticReportCommand,
    clearCacheCommand,
		resetInsightsStateCommand,
    authenticateGitHubCommand,
    signOutGitHubCommand,
    windsurfDiagnosticsCommand,
  );
}
