/**
 * Wires the cloud backend: builds the facade over the tracker and registers the backend commands.
 */
import * as vscode from 'vscode';
import type { CrushDataAccess } from '../../../src/crush';
import type { IEcosystemAdapter } from '../../../src/ecosystemAdapter';
import type { OpenCodeDataAccess } from '../../../src/opencode';
import type { SessionDiscovery } from '../../../src/sessionDiscovery';
import type { ModelUsage, SessionFileCache } from '../../../src/types';
import type { VisualStudioDataAccess } from '../../../src/visualstudio';
import type { AnalysisPriority } from '../analysis/analysisWorkerPool';
import { BackendCommandHandler } from '../backend/commands';
import { BackendFacade } from '../backend/facade';
import { TeamServerConfigPanel } from '../backend/teamServerConfigPanel';
import { registerTeamServerUploadTokenCommands, teamServerBearerToken } from '../teamServerUploadToken';
import type { GitHubAccountService } from '../services/githubAccountService';
import type { StatsRefresher } from '../services/statsRefresher';

/** What this module needs from the extension; `CopilotTokenTracker` provides it. */
export interface BackendSetupHost {
	readonly ecosystems: readonly IEcosystemAdapter[];
	readonly openCode: OpenCodeDataAccess;
	readonly crush: CrushDataAccess;
	readonly visualStudio: VisualStudioDataAccess;
	readonly sessionDiscovery: SessionDiscovery;
	readonly github: Pick<GitHubAccountService, 'githubSession'>;
	backend: BackendFacade | undefined;
	getEditorTypeFromPath(filePath: string): string;
	/** Stat a session file, handling virtual paths for both OpenCode and Crush. */
	statSessionFile(sessionFile: string): Promise<import('fs').Stats>;
	log(message: string): void;
	warn(message: string): void;
	readonly refresher: Pick<StatsRefresher, 'updateTokenStats'>;
	getSessionFileDataCached(sessionFilePath: string, mtime: number, fileSize: number, priority?: AnalysisPriority): Promise<SessionFileCache>;
	calculateEstimatedCost(modelUsage: ModelUsage, pricingSource?: 'provider' | 'copilot'): number;
	getModelFromRequest(request: unknown): string;
	estimateTokensFromText(text: string, model?: string): number;
}

function createBackendFacade(context: vscode.ExtensionContext, tokenTracker: BackendSetupHost): BackendFacade {
  return new BackendFacade({
    context,
    log: (m: string) => tokenTracker.log(m),
    warn: (m: string) => tokenTracker.warn(m),
    updateTokenStats: async () => { await tokenTracker.refresher.updateTokenStats(); },
    calculateEstimatedCost: (modelUsage: ModelUsage) => tokenTracker.calculateEstimatedCost(modelUsage),
    getCopilotSessionFiles: () =>
      tokenTracker.sessionDiscovery.getCopilotSessionFiles(),
    estimateTokensFromText: (text: string, model?: string) =>
      tokenTracker.estimateTokensFromText(text, model),
    getModelFromRequest: (req: any) =>
      tokenTracker.getModelFromRequest(req),
    getSessionFileDataCached: (p: string, m: number, s: number) =>
      tokenTracker.getSessionFileDataCached(p, m, s),
    statSessionFile: (sessionFile: string) =>
      tokenTracker.statSessionFile(sessionFile),
    getEcosystems: () => tokenTracker.ecosystems,
    isOpenCodeSession: (sessionFile: string) =>
      tokenTracker.openCode.isOpenCodeSessionFile(sessionFile),
    getOpenCodeSessionData: (sessionFile: string) =>
      tokenTracker.openCode.getOpenCodeSessionData(sessionFile),
    isCrushSession: (sessionFile: string) =>
      tokenTracker.crush.isCrushSessionFile(sessionFile),
    getCrushSessionData: (sessionFile: string) =>
      tokenTracker.crush.getCrushSessionData(sessionFile),
    isVSSessionFile: (sessionFile: string) =>
      tokenTracker.visualStudio.isVSSessionFile(sessionFile),
    getGithubToken: () => teamServerBearerToken(tokenTracker.github.githubSession?.accessToken),
    getEditorLabel: (sessionFile: string) =>
      tokenTracker.getEditorTypeFromPath(sessionFile),
  });
}

export function setupBackend(context: vscode.ExtensionContext, tokenTracker: BackendSetupHost): void {
  try {
    const backendFacade = createBackendFacade(context, tokenTracker);

    const backendHandler = new BackendCommandHandler({
      facade: backendFacade as any,
      integration: undefined,
      calculateEstimatedCost: (mu: any) => 0,
      warn: (m: string) => tokenTracker.warn(m),
      log: (m: string) => tokenTracker.log(m),
    });

    // Store backend facade in the tracker instance for dashboard access
    tokenTracker.backend = backendFacade;

    const configureBackendCommand = vscode.commands.registerCommand(
      "aiEngineeringFluency.configureBackend",
      async () => {
        await backendHandler.handleConfigureBackend();
      },
    );

    context.subscriptions.push(configureBackendCommand);

    // Every backend command contributed in package.json must be registered here;
    // test/unit/command-registration.test.ts fails if one is missing.
    const backendCommandHandlers: Array<[string, () => Promise<void>]> = [
      ["copyBackendConfig", () => backendHandler.handleCopyBackendConfig()],
      ["exportCurrentView", () => backendHandler.handleExportCurrentView()],
      ["setBackendSharedKey", () => backendHandler.handleSetBackendSharedKey()],
      ["rotateBackendSharedKey", () => backendHandler.handleRotateBackendSharedKey()],
      ["clearBackendSharedKey", () => backendHandler.handleClearBackendSharedKey()],
      ["toggleBackendWorkspaceMachineNameSync", () => backendHandler.handleToggleBackendWorkspaceMachineNameSync()],
      ["setSharingProfile", () => backendHandler.handleSetSharingProfile()],
      ["clearAzureSettings", () => backendHandler.handleClearAzureSettings()],
    ];
    for (const [id, handler] of backendCommandHandlers) {
      context.subscriptions.push(
        vscode.commands.registerCommand(`aiEngineeringFluency.${id}`, handler),
      );
    }

    context.subscriptions.push(vscode.commands.registerCommand(
      "aiEngineeringFluency.configureTeamServer", () => TeamServerConfigPanel.show(context)));
    registerTeamServerUploadTokenCommands(context);
  } catch (err) {
    // If backend wiring fails for any reason, don't block activation - fall back to settings behavior.
    tokenTracker.warn(
      "Failed to wire backend commands: " + String(err),
    );
  }
}
