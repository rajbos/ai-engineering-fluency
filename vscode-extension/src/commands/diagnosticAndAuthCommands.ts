/**
 * Registers the diagnostics, cache, insights-state and GitHub sign-in commands.
 */
import * as vscode from 'vscode';
import type { WindsurfDataAccess } from '../../../src/windsurf';
import type { FeatureViewId } from '../whatsNew/catalog';
import { formatWindsurfDiagnosticsContent } from '../windsurfDiagnosticsReport';

/** What this module needs from the extension; `CopilotTokenTracker` provides it. */
export interface DiagnosticAndAuthCommandsHost {
	readonly windsurf: WindsurfDataAccess;
	log(message: string): void;
	runLocalViewRegression(): Promise<void>;
	clearCache(): Promise<void>;
	resetInsightsState(): Promise<void>;
	/** Opens a view as the user asked for it — a header button or a command, no tab or section. */
	openView(view: FeatureViewId): Promise<void>;
	/** Authenticate with GitHub using VS Code's authentication API. */
	authenticateWithGitHub(): Promise<void>;
	/** Sign out from GitHub. */
	signOutFromGitHub(): Promise<void>;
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
    vscode.window.showErrorMessage(`Failed to run Windsurf diagnostics: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function registerDiagnosticAndAuthCommands(context: vscode.ExtensionContext, tokenTracker: DiagnosticAndAuthCommandsHost): void {
  const showFluencyLevelViewerCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showFluencyLevelViewer",
    async () => {
      tokenTracker.log("Show fluency level viewer command called");
      await tokenTracker.openView('fluency-level-viewer');
    },
  );

  const runLocalViewRegressionCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.runLocalViewRegression",
    async () => {
      tokenTracker.log("Run local view regression command called");
      await tokenTracker.runLocalViewRegression();
    },
  );

  // Register the generate diagnostic report command
  const generateDiagnosticReportCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.generateDiagnosticReport",
    async () => {
      tokenTracker.log("Generate diagnostic report command called");
      await tokenTracker.openView('diagnostics');
    },
  );

  // Register the clear cache command
  const clearCacheCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.clearCache",
    async () => {
      tokenTracker.log("Clear cache command called");
      await tokenTracker.clearCache();
    },
  );

	const resetInsightsStateCommand = vscode.commands.registerCommand(
		"aiEngineeringFluency.resetInsightsState",
		async () => {
			tokenTracker.log("Reset insights state command called");
			await tokenTracker.resetInsightsState();
		},
	);

  // Register the GitHub authentication command
  const authenticateGitHubCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.authenticateGitHub",
    async () => {
      tokenTracker.log("GitHub authentication command called");
      await tokenTracker.authenticateWithGitHub();
    },
  );

  const signOutGitHubCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.signOutGitHub",
    async () => {
      tokenTracker.log("GitHub sign out command called");
      await tokenTracker.signOutFromGitHub();
    },
  );

  const windsurfDiagnosticsCommand = vscode.commands.registerCommand(
    "copilot-token-tracker.checkWindsurfStatus",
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
