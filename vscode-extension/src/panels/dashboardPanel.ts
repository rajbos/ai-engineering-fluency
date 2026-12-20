/**
 * The Team Dashboard view: personal and team usage from the configured backend, aggregated per member.
 */
import * as vscode from 'vscode';
import { calculateFluencyScoreForTeamMember as _calculateFluencyScoreForTeamMember } from '../../../src/maturityScoring';
import { addModelUsage } from '../../../src/statsHelpers';
import type { AgenticTrendPoint, DailyTokenStats, ModelUsage, UsageAnalysisPeriod } from '../../../src/types';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import type { BackendFacade } from '../backend/facade';
import type { BackendSettings } from '../backend/settings';
import type { BackendSharingPolicy } from '../backend/sharingProfile';
import type { BackendAggDailyEntityLike } from '../backend/storageTables';
import { ConfirmationMessages } from '../backend/ui/messages';
import type { ComputedStatsKey, SessionFilePreload } from '../refreshPolicy';
import { getAzureTableStorageEndpoint, isValidAzureStorageAccountName } from '../utils/azureEndpoints';
import { buildCspMeta, getCodiconStylesheetTag, getNonce, openAllowedExternalUrl } from '../utils/webviewUtils';
import type { PanelHost } from './panelHost';
import type { PeriodStatsService } from '../services/periodStatsService';

/** What {@link DashboardPanel} needs from the extension; `CopilotTokenTracker` provides it. */
export interface DashboardPanelHost extends PanelHost {
	/** Bumped whenever the computed stat caches are invalidated; see recordEfficiencyPayload(). */
	readonly _cacheGeneration: number;
	/** Per-cache generation stamps: for each computed-stat cache, the `_cacheGeneration` that was in effect when the computation now holding it *began*. */
	readonly _statsGeneration: Partial<Record<ComputedStatsKey, number>>;
	lastDailyStats: DailyTokenStats[] | undefined;
	readonly backend: BackendFacade | undefined;
	readonly periodStats: Pick<PeriodStatsService, 'calculateDetailedStats'>;
	getCompactNumbersSetting(): boolean;
	calculateEstimatedCost(modelUsage: ModelUsage, pricingSource?: 'provider' | 'copilot'): number;
	/** Calculate maturity scores across 6 categories using last 30 days of usage data. */
	calculateMaturityScores(useCache?: boolean, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<{
		overallStage: number;
		overallLabel: string;
		categories: { category: string; icon: string; stage: number; evidence: string[]; tips: string[] }[];
		period: UsageAnalysisPeriod;
		lastUpdated: string;
		agenticTrend?: AgenticTrendPoint[];
	}>;
}

/** Per-member fluency counters, in the shape the shared team-member scorer reads. */
type FluencyAccumulator = Parameters<typeof _calculateFluencyScoreForTeamMember>[0];

/** The context-reference counters on {@link FluencyAccumulator} that `applyContextRefs` fills. */
type ContextRefCounterKey =
	| 'ctxFile' | 'ctxSelection' | 'ctxSymbol' | 'ctxCodebase' | 'ctxWorkspace' | 'ctxTerminal'
	| 'ctxVscode' | 'ctxClipboard' | 'ctxChanges' | 'ctxProblemsPanel' | 'ctxOutputPanel'
	| 'ctxTerminalLastCommand' | 'ctxTerminalSelection';

/** A parsed `contextRefsJson` value: per-reference-type counts plus a `byKind` map. */
type ContextRefsJson = Partial<Record<string, number>> & { byKind?: Record<string, number> };

/** The normalized identifiers and counts read from one daily aggregate entity. */
interface DashboardEntityIds {
	userId: string;
	datasetId: string;
	machineId: string;
	workspaceId: string;
	model: string;
	inputTokens: number;
	outputTokens: number;
	interactions: number;
	tokens: number;
	dayKey: string;
}

/** Running totals for the current user's own entities. */
interface PersonalAccumulator {
	totalTokens: number;
	totalInteractions: number;
	devices: Set<string>;
	workspaces: Set<string>;
	modelUsage: ModelUsage;
}

/** Running totals for one team member (keyed by member and dataset). */
interface TeamMemberAccumulator {
	tokens: number;
	interactions: number;
	cost: number;
	datasetId: string;
	sessions: Set<string>;
	models: Set<string>;
	workspaces: Set<string>;
	days: Set<string>;
}

type FluencyCategorySummary = { category: string; icon: string; stage: number; tips: string[] };

/** One row of the Team Dashboard leaderboard. */
interface DashboardTeamMember {
	userId: string;
	datasetId: string;
	totalTokens: number;
	totalInteractions: number;
	totalCost: number;
	sessions: number;
	avgTurnsPerSession: number;
	uniqueModels: number;
	uniqueWorkspaces: number;
	daysActive: number;
	avgTokensPerTurn: number;
	rank: number;
	fluencyStage?: number;
	fluencyLabel?: string;
	fluencyCategories?: FluencyCategorySummary[];
}

/** The payload posted to the Team Dashboard webview as `dashboardData`. */
interface DashboardData {
	personal: {
		userId: string;
		totalTokens: number;
		totalInteractions: number;
		totalCost: number;
		devices: string[];
		workspaces: string[];
		modelUsage: ModelUsage;
		localTokens: number | undefined;
		localInteractions: number | undefined;
	};
	team: {
		members: DashboardTeamMember[];
		totalTokens: number;
		totalInteractions: number;
		averageTokensPerUser: number;
		firstDate: string | null;
		lastDate: string | null;
	};
	lookbackDays: number;
	lastUpdated: string;
}

export class DashboardPanel {
	lastDashboardData: DashboardData | undefined;

	constructor(private readonly host: DashboardPanelHost) {}

  /**
   * Opens the Team Dashboard panel showing personal and team usage comparison.
   */
  public async showDashboard(): Promise<void> {
    this.host.log("📊 Opening Team Dashboard");
    this.host.navigation.recordViewVisit('dashboard');
    if (!this.isBackendConfigured()) {
      vscode.window.showWarningMessage("Team Dashboard requires backend sync to be configured. Please configure backend settings first.");
      return;
    }
    if (this.host.panels.dashboard) { this.host.panels.dashboard.reveal(); this.host.log("📊 Team Dashboard revealed (already exists)"); return; }
    const backendConfig = this.getDashboardBackendConfig();
    this.host.panels.dashboard = vscode.window.createWebviewPanel(
      "copilotDashboard", "Team Dashboard",
      { viewColumn: vscode.ViewColumn.One, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.host.extensionUri, "dist", "webview")] },
    );
    this.host.panels.dashboard.webview.html = this.getDashboardHtml(this.host.panels.dashboard.webview, undefined);
    this.host.panels.dashboard.webview.onDidReceiveMessage(async (message) => {
      if (await this.host.dispatchSharedCommand(message)) { return; }
      switch (message.command) {
        case "refresh": await this.host.dispatch('refresh:dashboard', () => this.refreshDashboardPanel()); break;
        case "configureBackend": await this.host.dispatch('configureBackend:dashboard', () => vscode.commands.executeCommand("aiEngineeringFluency.configureBackend")); break;
        case "configureTeamServer": await this.host.dispatch('configureTeamServer:dashboard', () => vscode.commands.executeCommand("aiEngineeringFluency.configureTeamServer")); break;
        case "deleteUserDataset": await this.host.dispatch('deleteUserDataset', () => this.handleDeleteUserDataset(message.userId, message.datasetId)); break;
        case "backfillHistoricalData": await this.host.dispatch('backfillHistoricalData', () => this.handleBackfillHistoricalData()); break;
        case "openExternal": await openAllowedExternalUrl(message.url, (m) => this.host.warn(m)); break;
      }
    });
    this.host.panels.dashboard.onDidDispose(() => { this.host.log("📊 Team Dashboard closed"); this.host.panels.dashboard = undefined; });
    if (backendConfig.azureConfigured) { await this.loadDashboardAzureData(); }
  }

  private async loadDashboardAzureData(): Promise<void> {
    if (!this.host.panels.dashboard) { return; }
    if (this.lastDashboardData) {
      this.host.log("📊 Sending cached dashboard data immediately");
      this.host.panels.dashboard.webview.postMessage({ command: "dashboardData", data: this.lastDashboardData });
    }
    try {
      const dashboardData = await this.getDashboardData();
      this.lastDashboardData = dashboardData;
      this.host.panels.dashboard?.webview.postMessage({ command: "dashboardData", data: dashboardData });
    } catch (error) {
      this.host.error("Failed to load dashboard data:", error);
      if (!this.lastDashboardData) {
        this.showDashboardFailure(this.getAzureDashboardFailureMessage("load dashboard data"));
      }
    }
  }

  private async refreshDashboardPanel(): Promise<void> {
    if (!this.host.panels.dashboard) {
      return;
    }

    const { azureConfigured } = this.getDashboardBackendConfig();
    if (!azureConfigured) {
      // Team server only -- nothing to refresh (the panel is a launch card)
      return;
    }

    this.host.log("🔄 Refreshing Team Dashboard");
    this.host.panels.dashboard.webview.postMessage({ command: "dashboardLoading" });
    try {
      const dashboardData = await this.getDashboardData();
      this.lastDashboardData = dashboardData;
      this.host.panels.dashboard?.webview.postMessage({
        command: "dashboardData",
        data: dashboardData,
      });
      this.host.log("✅ Team Dashboard refreshed");
    } catch (error) {
      this.host.error("Failed to refresh dashboard:", error);
      this.showDashboardFailure(this.getAzureDashboardFailureMessage("refresh dashboard data"));
    }
  }

  /**
   * Handle per-row delete from the Team Dashboard.
   * Shows a confirmation dialog, deletes table entities, then refreshes.
   */
  private async handleDeleteUserDataset(
    userId: string,
    datasetId: string,
  ): Promise<void> {
    if (!this.host.backend || !userId || !datasetId) {
      return;
    }

    const conf = ConfirmationMessages.deleteUserDataset(userId, datasetId);
    const choice = await vscode.window.showWarningMessage(
      conf.message,
      { modal: true, detail: conf.detail },
      conf.button,
    );

    if (choice !== conf.button) {
      return;
    }

    this.host.log(`🗑️ Deleting data for user "${userId}" in dataset "${datasetId}"`);
    this.host.panels.dashboard?.webview.postMessage({ command: "dashboardLoading" });

    try {
      const result = await this.host.backend.deleteUserDataset(userId, datasetId);
      if (result.errors.length > 0) {
        this.host.warn(
          `Partial deletion: ${result.deletedCount} deleted, ${result.errors.length} errors`,
        );
        vscode.window.showWarningMessage(
          `Deleted ${result.deletedCount} entries with ${result.errors.length} errors. Dashboard will refresh.`,
        );
      } else {
        this.host.log(
          `✅ Deleted ${result.deletedCount} entries for user "${userId}" in dataset "${datasetId}"`,
        );
        vscode.window.showInformationMessage(
          `Deleted ${result.deletedCount} data entries for "${userId}".`,
        );
      }

      // Refresh the dashboard with fresh data
      await this.refreshDashboardPanel();
    } catch (error) {
      this.host.error("Failed to delete user dataset:", error);
      this.showDashboardFailure(this.getAzureDashboardFailureMessage("delete Azure Storage data"));
    }
  }

  /**
   * Calculates a fluency stage (1-4) for a team member based on aggregated Azure Table Storage metrics.
   * Applies the same 6-category scoring thresholds as calculateMaturityScores().
   */

  /**
   * Backfill historical token data to Azure Table Storage by scanning all local session files
   * without the normal mtime-based age filter.
   */
  private async handleBackfillHistoricalData(): Promise<void> {
    if (!this.host.backend) {
      return;
    }

    this.host.log('🔄 Starting historical data backfill...');
    this.host.panels.dashboard?.webview.postMessage({
      command: 'backfillProgress',
      text: 'Backfill starting — scanning local session files...',
      processed: 0,
      total: 0,
      daysFound: 0,
    });

    try {
      await this.host.backend.backfillHistoricalData(365, (processed, total, daysFound) => {
        // processed === -1 is a sentinel signalling the upload phase (total = entity count, daysFound = days)
        const text = processed === -1
          ? `Backfill: uploading ${total} entries for ${daysFound} days to Azure...`
          : `Backfill in progress: ${processed}${total > 0 ? `/${total}` : ''} files scanned, ${daysFound} days found...`;
        this.host.panels.dashboard?.webview.postMessage({
          command: 'backfillProgress',
          text,
          processed,
          total,
          daysFound,
        });
      });
      this.host.log('✅ Historical data backfill complete');
      vscode.window.setStatusBarMessage('$(check) Backfill complete. Refreshing dashboard...', 5000);
      // Invalidate the cached dashboard data so the refresh reflects the new backfill
      this.lastDashboardData = undefined;
      await this.refreshDashboardPanel();
    } catch (error) {
      this.host.error('Backfill failed:', error);
      this.showDashboardFailure(this.getAzureDashboardFailureMessage("backfill Azure Storage data"));
    }
  }

  /**
   * Fetches and aggregates data for the Team Dashboard.
   */
  private async getDashboardData(): Promise<DashboardData> {
    if (!this.host.backend) { throw new Error("Backend not configured"); }
    const { BackendUtility } = await import("../backend/services/utilityService.js");
    const { computeBackendSharingPolicy, hashMachineIdForTeam } = await import("../backend/sharingProfile.js");
    const settings = this.host.backend.getSettings();
    this.host.log(`[Dashboard] Backend settings - userIdentityMode: ${settings.userIdentityMode}, configured userId: "${settings.userId}", datasetId: "${settings.datasetId}"`);
    const sharingPolicy = computeBackendSharingPolicy({ enabled: settings.enabled ?? true, profile: settings.sharingProfile ?? 'off', shareWorkspaceMachineNames: settings.shareWorkspaceMachineNames ?? false });
    const currentUserId = await this.host.backend.resolveEffectiveUserId(settings);
    const currentMachineId = this.resolveCurrentMachineId(settings, sharingPolicy, hashMachineIdForTeam);
    if (!currentUserId && !currentMachineId) {
      this.host.warn("[Dashboard] No user identity available. Ensure sharing profile includes user dimension.");
      this.host.warn(`[Dashboard] Settings: mode=${settings.userIdentityMode}, userId="${settings.userId}"`);
    }
    const now = new Date();
    const todayKey = BackendUtility.toUtcDayKey(now);
    const startKey = BackendUtility.addDaysUtc(todayKey, -(settings.lookbackDays - 1));
    const allEntities = await this.host.backend.getAllAggEntitiesForRange(settings, startKey, todayKey);
    this.logDashboardDebugInfo(allEntities, currentUserId, todayKey, startKey);
    const { personalData, userMap, userFluencyMap, firstDate, lastDate } = this.aggregateDashboardEntities(allEntities, currentUserId, currentMachineId, sharingPolicy);
    const personalCost = this.host.calculateEstimatedCost(personalData.modelUsage);
    for (const userData of userMap.values()) { userData.cost = (userData.tokens / 1000000) * 0.05; }
    const teamMembers = this.buildTeamLeaderboard(userMap, userFluencyMap);
    this.host.log(`[Dashboard] Date range: ${firstDate} to ${lastDate} (${teamMembers.length} team members)`);
    this.host.log(`[Dashboard] Personal stats: ${personalData.totalTokens} tokens, ${personalData.totalInteractions} interactions, ${personalData.devices.size} devices, ${personalData.workspaces.size} workspaces`);
    for (const [userKey, data] of userMap.entries()) {
      const [uId, dsId] = userKey.split("|");
      this.host.log(`[Dashboard] User "${uId}" (dataset: ${dsId}): ${data.tokens} tokens, ${data.interactions} interactions`);
    }
    const currentTeamMemberKey = currentUserId ? currentUserId : currentMachineId ? `machine:${currentMachineId}` : "";
    if (currentTeamMemberKey) { await this.overrideCurrentUserFluency(teamMembers, currentTeamMemberKey); }
    const { localTokens, localInteractions } = await this.getLocalStatsForWindow(settings.lookbackDays ?? 30);
    const teamTotalTokens = Array.from(userMap.values()).reduce((sum, u) => sum + u.tokens, 0);
    const teamTotalInteractions = Array.from(userMap.values()).reduce((sum, u) => sum + u.interactions, 0);
    return {
      personal: { userId: currentUserId || "", totalTokens: personalData.totalTokens, totalInteractions: personalData.totalInteractions, totalCost: personalCost, devices: Array.from(personalData.devices), workspaces: Array.from(personalData.workspaces), modelUsage: personalData.modelUsage, localTokens, localInteractions },
      team: { members: teamMembers, totalTokens: teamTotalTokens, totalInteractions: teamTotalInteractions, averageTokensPerUser: userMap.size > 0 ? teamTotalTokens / userMap.size : 0, firstDate, lastDate },
      lookbackDays: settings.lookbackDays, lastUpdated: new Date().toISOString(),
    };
  }

  private resolveCurrentMachineId(settings: BackendSettings, sharingPolicy: BackendSharingPolicy, hashFn: (opts: { datasetId: string; machineId: string }) => string): string {
    if (sharingPolicy.includeUserDimension) { return ""; }
    const rawMachineId = vscode.env.machineId;
    return sharingPolicy.machineIdStrategy === "hashed" ? hashFn({ datasetId: settings.datasetId ?? "", machineId: rawMachineId }) : rawMachineId;
  }

  private logDashboardDebugInfo(allEntities: BackendAggDailyEntityLike[], currentUserId: string | undefined, todayKey: string, startKey: string): void {
    const uniqueUserIds = new Set(allEntities.map((e) => (e.userId ?? "").toString()).filter((id) => id.trim()));
    const uniqueDatasets = new Set(allEntities.map((e) => (e.datasetId ?? "").toString()).filter((id) => id.trim()));
    this.host.log(`[Dashboard] Fetched ${allEntities.length} entities for date range ${startKey} to ${todayKey}`);
    this.host.log(`[Dashboard] Current user ID resolved as: ${currentUserId || "(none)"}`);
    this.host.log(`[Dashboard] Datasets found: [${Array.from(uniqueDatasets).map((id) => `"${id}"`).join(", ")}]`);
    this.host.log(`[Dashboard] UserIds in data: [${Array.from(uniqueUserIds).map((id) => `"${id}"`).join(", ")}]`);
  }

  private aggregateDashboardEntities(allEntities: BackendAggDailyEntityLike[], currentUserId: string | undefined, currentMachineId: string, sharingPolicy: BackendSharingPolicy): { personalData: PersonalAccumulator; userMap: Map<string, TeamMemberAccumulator>; userFluencyMap: Map<string, FluencyAccumulator>; firstDate: string | null; lastDate: string | null } {
    const personalData: PersonalAccumulator = { totalTokens: 0, totalInteractions: 0, devices: new Set<string>(), workspaces: new Set<string>(), modelUsage: {} };
    const userMap = new Map<string, TeamMemberAccumulator>();
    const userFluencyMap = new Map<string, FluencyAccumulator>();
    let firstDate: string | null = null;
    let lastDate: string | null = null;
    for (const entity of allEntities) {
      const ids = this.extractEntityIds(entity);
      if (ids.dayKey) {
        if (!firstDate || ids.dayKey < firstDate) { firstDate = ids.dayKey; }
        if (!lastDate || ids.dayKey > lastDate) { lastDate = ids.dayKey; }
      }
      if (this.isCurrentUserEntity(ids, currentUserId, currentMachineId, sharingPolicy)) { this.updatePersonalData(entity, ids, personalData); }
      const teamMemberKey = this.resolveTeamMemberKey(ids);
      if (teamMemberKey) { this.updateTeamData(entity, ids, teamMemberKey, userMap, userFluencyMap); }
    }
    return { personalData, userMap, userFluencyMap, firstDate, lastDate };
  }

  private isCurrentUserEntity(ids: DashboardEntityIds, currentUserId: string | undefined, currentMachineId: string, sharingPolicy: BackendSharingPolicy): boolean {
    if (sharingPolicy.includeUserDimension) { return currentUserId !== "" && ids.userId === currentUserId; }
    return currentMachineId !== "" && ids.machineId === currentMachineId;
  }

  private resolveTeamMemberKey(ids: DashboardEntityIds): string {
    if (ids.userId && ids.userId.trim()) { return ids.userId; }
    return ids.machineId ? `machine:${ids.machineId}` : "";
  }

  private extractEntityIds(entity: BackendAggDailyEntityLike): DashboardEntityIds {
    const userId = (entity.userId ?? "").toString().replace(/^u:/, "");
    const datasetId = (entity.datasetId ?? "").toString().replace(/^ds:/, "");
    const machineId = (entity.machineId ?? "").toString().replace(/^mc:/, "");
    const workspaceId = (entity.workspaceId ?? "").toString().replace(/^w:/, "");
    const model = (entity.model ?? "").toString().replace(/^m:/, "");
    const inputTokens = Number.isFinite(Number(entity.inputTokens)) ? Number(entity.inputTokens) : 0;
    const outputTokens = Number.isFinite(Number(entity.outputTokens)) ? Number(entity.outputTokens) : 0;
    const interactions = Number.isFinite(Number(entity.interactions)) ? Number(entity.interactions) : 0;
    const dayKey = (entity.day ?? "").toString().replace(/^d:/, "");
    return { userId, datasetId, machineId, workspaceId, model, inputTokens, outputTokens, interactions, tokens: inputTokens + outputTokens, dayKey };
  }

  private updatePersonalData(entity: BackendAggDailyEntityLike, ids: DashboardEntityIds, personalData: PersonalAccumulator): void {
    personalData.totalTokens += ids.tokens;
    personalData.totalInteractions += ids.interactions;
    personalData.devices.add(ids.machineId);
    personalData.workspaces.add(ids.workspaceId);
    addModelUsage(personalData.modelUsage, { [ids.model]: { inputTokens: ids.inputTokens, outputTokens: ids.outputTokens, sessions: 0 } });
  }

  private updateTeamData(entity: BackendAggDailyEntityLike, ids: DashboardEntityIds, teamMemberKey: string, userMap: Map<string, TeamMemberAccumulator>, userFluencyMap: Map<string, FluencyAccumulator>): void {
    const userKey = `${teamMemberKey}|${ids.datasetId}`;
    if (!userMap.has(userKey)) {
      userMap.set(userKey, { tokens: 0, interactions: 0, cost: 0, datasetId: ids.datasetId, sessions: new Set<string>(), models: new Set<string>(), workspaces: new Set<string>(), days: new Set<string>() });
    }
    const userData = userMap.get(userKey)!;
    userData.tokens += ids.tokens; userData.interactions += ids.interactions;
    userData.sessions.add(`${ids.dayKey}|${ids.workspaceId}|${ids.machineId}`);
    if (ids.model) { userData.models.add(ids.model); }
    if (ids.workspaceId) { userData.workspaces.add(ids.workspaceId); }
    if (ids.dayKey) { userData.days.add(ids.dayKey); }
    if ((entity.schemaVersion ?? 0) >= 4) { this.accumulateEntityFluency(entity, userKey, userFluencyMap); }
  }

  private accumulateEntityFluency(entity: BackendAggDailyEntityLike, userKey: string, userFluencyMap: Map<string, FluencyAccumulator>): void {
    if (!userFluencyMap.has(userKey)) { userFluencyMap.set(userKey, this.createUserFluencyAccumulator()); }
    const fd = userFluencyMap.get(userKey)!;
    fd.askModeCount += typeof entity.askModeCount === "number" ? entity.askModeCount : 0;
    fd.agentModeCount += typeof entity.agentModeCount === "number" ? entity.agentModeCount : 0;
    fd.planModeCount += typeof entity.planModeCount === "number" ? entity.planModeCount : 0;
    fd.customAgentModeCount += typeof entity.customAgentModeCount === "number" ? entity.customAgentModeCount : 0;
    fd.cliModeCount += typeof entity.cliModeCount === "number" ? entity.cliModeCount : 0;
    if (typeof entity.multiTurnSessions === "number") { fd.multiTurnSessions += entity.multiTurnSessions; }
    if (typeof entity.sessionCount === "number") { fd.sessionCount += entity.sessionCount; }
    if (typeof entity.avgTurnsPerSession === "number" && entity.avgTurnsPerSession > 0) { fd.turnsPerSessionSum += entity.avgTurnsPerSession; fd.turnsPerSessionCount++; }
    this.accumulateEntityJsonFields(entity, fd);
  }

  private createUserFluencyAccumulator(): FluencyAccumulator {
			return { askModeCount: 0, agentModeCount: 0, planModeCount: 0, customAgentModeCount: 0, cliModeCount: 0, toolCallsTotal: 0, toolCallsByTool: {}, ctxFile: 0, ctxSelection: 0, ctxSymbol: 0, ctxCodebase: 0, ctxWorkspace: 0, ctxTerminal: 0, ctxVscode: 0, ctxClipboard: 0, ctxChanges: 0, ctxProblemsPanel: 0, ctxOutputPanel: 0, ctxTerminalLastCommand: 0, ctxTerminalSelection: 0, ctxByKind: {}, mcpTotal: 0, mcpByServer: {}, mixedTierSessions: 0, mixedCostSessions: 0, switchingFreqSum: 0, switchingFreqCount: 0, autoSessions: 0, foundryWindowsSessions: 0, unknownProviderSessions: 0, selectedModelExtensions: new Set<string>(), unknownProviderModels: new Set<string>(), standardModels: new Set<string>(), premiumModels: new Set<string>(), lowCostModels: new Set<string>(), mediumCostModels: new Set<string>(), highCostModels: new Set<string>(), multiFileEdits: 0, filesPerEditSum: 0, filesPerEditCount: 0, workspaceAgentCount: 0, repositories: new Set<string>(), repositoriesWithCustomization: new Set<string>(), applyRateSum: 0, applyRateCount: 0, multiTurnSessions: 0, turnsPerSessionSum: 0, turnsPerSessionCount: 0, sessionCount: 0, durationMsSum: 0, durationMsCount: 0 };
  }

  private accumulateEntityJsonFields(entity: BackendAggDailyEntityLike, fd: FluencyAccumulator): void {
    this.accumulateToolCallsJson(entity, fd);
    this.accumulateContextRefsJson(entity, fd);
    this.accumulateMcpToolsJson(entity, fd);
    this.accumulateModelSwitchingJson(entity, fd);
    this.accumulateEditScopeJson(entity, fd);
    this.accumulateAgentTypesJson(entity, fd);
    this.accumulateRepositoriesJson(entity, fd);
    this.accumulateApplyUsageJson(entity, fd);
    this.accumulateSessionDurationJson(entity, fd);
  }

  private accumulateToolCallsJson(entity: BackendAggDailyEntityLike, fd: FluencyAccumulator): void {
    if (!entity.toolCallsJson) { return; }
    try {
      const tc = JSON.parse(entity.toolCallsJson);
      fd.toolCallsTotal += tc.total ?? 0;
      for (const [tool, count] of Object.entries(tc.byTool ?? {})) { fd.toolCallsByTool[tool] = (fd.toolCallsByTool[tool] ?? 0) + Number(count); }
    } catch { /* ignore */ }
  }

  private accumulateContextRefsJson(entity: BackendAggDailyEntityLike, fd: FluencyAccumulator): void {
    if (!entity.contextRefsJson) { return; }
    try { this.applyContextRefs(JSON.parse(entity.contextRefsJson), fd); } catch { /* ignore */ }
  }

  private applyContextRefs(cr: ContextRefsJson, fd: FluencyAccumulator): void {
    const fields: [ContextRefCounterKey, string][] = [
      ['ctxFile', 'file'], ['ctxSelection', 'selection'], ['ctxSymbol', 'symbol'],
      ['ctxCodebase', 'codebase'], ['ctxWorkspace', 'workspace'], ['ctxTerminal', 'terminal'],
      ['ctxVscode', 'vscode'], ['ctxClipboard', 'clipboard'], ['ctxChanges', 'changes'],
      ['ctxProblemsPanel', 'problemsPanel'], ['ctxOutputPanel', 'outputPanel'],
      ['ctxTerminalLastCommand', 'terminalLastCommand'], ['ctxTerminalSelection', 'terminalSelection'],
    ];
    for (const [fdKey, crKey] of fields) { fd[fdKey] += cr[crKey] ?? 0; }
    for (const [kind, count] of Object.entries(cr.byKind ?? {})) { fd.ctxByKind[kind] = (fd.ctxByKind[kind] ?? 0) + Number(count); }
  }

  private accumulateMcpToolsJson(entity: BackendAggDailyEntityLike, fd: FluencyAccumulator): void {
    if (!entity.mcpToolsJson) { return; }
    try {
      const mcp = JSON.parse(entity.mcpToolsJson);
      fd.mcpTotal += mcp.total ?? 0;
      for (const [server, data] of Object.entries(mcp.byServer ?? {})) { fd.mcpByServer[server] = (fd.mcpByServer[server] ?? 0) + Number((data as { total?: unknown } | null | undefined)?.total ?? data ?? 0); }
    } catch { /* ignore */ }
  }

  // eslint-disable-next-line complexity
  private accumulateModelSwitchingJson(entity: BackendAggDailyEntityLike, fd: FluencyAccumulator): void {
    if (!entity.modelSwitchingJson) { return; }
    try {
      const ms = JSON.parse(entity.modelSwitchingJson);
      fd.mixedTierSessions += ms.mixedTierSessions ?? 0;
      fd.mixedCostSessions += ms.mixedCostSessions ?? 0;
			fd.autoSessions += ms.autoSessions ?? 0;
			fd.foundryWindowsSessions += ms.foundryWindowsSessions ?? 0;
			fd.unknownProviderSessions += ms.unknownProviderSessions ?? 0;
      if (typeof ms.switchingFrequency === "number") { fd.switchingFreqSum += ms.switchingFrequency; fd.switchingFreqCount++; }
      for (const m of ms.standardModels ?? []) { fd.standardModels.add(m as string); }
      for (const m of ms.premiumModels ?? []) { fd.premiumModels.add(m as string); }
      for (const m of ms.lowCostModels ?? []) { fd.lowCostModels.add(m as string); }
      for (const m of ms.mediumCostModels ?? []) { fd.mediumCostModels.add(m as string); }
      for (const m of ms.highCostModels ?? []) { fd.highCostModels.add(m as string); }
			for (const ext of ms.selectedModelExtensions ?? []) { fd.selectedModelExtensions.add(ext as string); }
			for (const model of ms.unknownProviderModels ?? []) { fd.unknownProviderModels.add(model as string); }
    } catch { /* ignore */ }
  }

  private accumulateEditScopeJson(entity: BackendAggDailyEntityLike, fd: FluencyAccumulator): void {
    if (!entity.editScopeJson) { return; }
    try {
      const es = JSON.parse(entity.editScopeJson);
      fd.multiFileEdits += es.multiFileEdits ?? 0;
      if (typeof es.avgFilesPerSession === "number" && es.avgFilesPerSession > 0) { fd.filesPerEditSum += es.avgFilesPerSession; fd.filesPerEditCount++; }
    } catch { /* ignore */ }
  }

  private accumulateAgentTypesJson(entity: BackendAggDailyEntityLike, fd: FluencyAccumulator): void {
    if (!entity.agentTypesJson) { return; }
    try {
      const at = JSON.parse(entity.agentTypesJson);
      fd.workspaceAgentCount += at.workspaceAgent ?? 0;
    } catch { /* ignore */ }
  }

  private accumulateRepositoriesJson(entity: BackendAggDailyEntityLike, fd: FluencyAccumulator): void {
    if (!entity.repositoriesJson) { return; }
    try {
      const rj = JSON.parse(entity.repositoriesJson);
      for (const r of rj.repositories ?? []) { fd.repositories.add(r as string); }
      for (const r of rj.repositoriesWithCustomization ?? []) { fd.repositoriesWithCustomization.add(r as string); }
    } catch { /* ignore */ }
  }

  private accumulateApplyUsageJson(entity: BackendAggDailyEntityLike, fd: FluencyAccumulator): void {
    if (!entity.applyUsageJson) { return; }
    try {
      const au = JSON.parse(entity.applyUsageJson);
      if (typeof au.applyRate === "number") { fd.applyRateSum += au.applyRate; fd.applyRateCount++; }
    } catch { /* ignore */ }
  }

  private accumulateSessionDurationJson(entity: BackendAggDailyEntityLike, fd: FluencyAccumulator): void {
    if (!entity.sessionDurationJson) { return; }
    try {
      const sd = JSON.parse(entity.sessionDurationJson);
      if (typeof sd.avgDurationMs === "number" && sd.avgDurationMs > 0) { fd.durationMsSum += sd.avgDurationMs; fd.durationMsCount++; }
    } catch { /* ignore */ }
  }

  private buildTeamLeaderboard(userMap: Map<string, TeamMemberAccumulator>, userFluencyMap: Map<string, FluencyAccumulator>): DashboardTeamMember[] {
    return Array.from(userMap.entries()).map(([userKey, data]): DashboardTeamMember => {
      const [userId, datasetId] = userKey.split("|");
      const sessionCount = data.sessions.size;
      const fluencyData = userFluencyMap.get(userKey);
      const fluencyScore = fluencyData ? _calculateFluencyScoreForTeamMember(fluencyData, sessionCount) : undefined;
      return {
        userId, datasetId, totalTokens: data.tokens, totalInteractions: data.interactions, totalCost: data.cost, sessions: sessionCount,
        avgTurnsPerSession: sessionCount > 0 ? Math.round(data.interactions / sessionCount) : 0,
        uniqueModels: data.models.size, uniqueWorkspaces: data.workspaces.size, daysActive: data.days.size,
        avgTokensPerTurn: data.interactions > 0 ? Math.round(data.tokens / data.interactions) : 0,
        rank: 0, ...(fluencyScore ? { fluencyStage: fluencyScore.stage, fluencyLabel: fluencyScore.label, fluencyCategories: fluencyScore.categories } : {}),
      };
    }).sort((a, b) => b.totalTokens - a.totalTokens).map((member, index) => ({ ...member, rank: index + 1 }));
  }

  private async overrideCurrentUserFluency(teamMembers: DashboardTeamMember[], currentTeamMemberKey: string): Promise<void> {
    try {
      const localMaturity = await this.host.calculateMaturityScores(true);
      for (const member of teamMembers) {
        if (member.userId === currentTeamMemberKey) {
          member.fluencyStage = localMaturity.overallStage; member.fluencyLabel = localMaturity.overallLabel;
          member.fluencyCategories = localMaturity.categories.map((c) => ({ category: c.category, icon: c.icon, stage: c.stage, tips: c.tips }));
          break;
        }
      }
    } catch { /* non-critical */ }
  }

  private async getLocalStatsForWindow(lookbackDays: number): Promise<{ localTokens: number | undefined; localInteractions: number | undefined }> {
    const startedAtGeneration = this.host._cacheGeneration;
    try {
      const { dailyStats: freshDailyStats } = await this.host.periodStats.calculateDetailedStats(undefined);
      this.host.lastDailyStats = freshDailyStats;
      this.host._statsGeneration.daily = startedAtGeneration;
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - lookbackDays);
      const cutoffStr = toLocalDayKey(cutoffDate);
      const inWindow = freshDailyStats.filter(d => d.date >= cutoffStr);
      return { localTokens: inWindow.reduce((sum, d) => sum + d.tokens, 0), localInteractions: inWindow.reduce((sum, d) => sum + d.interactions, 0) };
    } catch { return { localTokens: undefined, localInteractions: undefined }; }
  }

  private getDashboardHtml(
    webview: vscode.Webview,
    data: DashboardData | undefined,
  ): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.host.extensionUri, "dist", "webview", "dashboard.js"),
    );

    const backendConfig = this.getDashboardBackendConfig();

    const dataWithBackend = data
      ? { ...data, backendConfigured: this.isBackendConfigured(), compactNumbers: this.host.getCompactNumbersSetting(), ...this.host.getWebviewLocaleFields() }
      : undefined;
    const initialDataScript = dataWithBackend
      ? `<script nonce="${nonce}">window.__INITIAL_DASHBOARD__ = ${JSON.stringify(dataWithBackend).replace(/</g, "\\u003c")};</script>`
      : "";
    const configScript = `<script nonce="${nonce}">window.__DASHBOARD_CONFIG__ = ${JSON.stringify(backendConfig).replace(/</g, "\\u003c")};</script>`;

    // The second document that deliberately declares `lang="en"`, for the same reason as
    // getLoadingHtml(): its content is English, not the viewer's language.
    //
    // The `localization` payload above looks like it makes this view localized, but it is behind
    // `data ?` and the only call site (`getDashboardHtml(webview, undefined)`) passes undefined —
    // so `window.__INITIAL_DASHBOARD__` is never emitted, `initializeWebviewLocalization()` in
    // dashboard/main.ts never runs, and the stats arrive later by postMessage carrying no
    // localization. That bundle renders raw English literals ("Synced Tokens", "Estimated Cost",
    // "Loading dashboard data…"), and this <title> is hardcoded English too.
    //
    // Emitting the payload unconditionally would not fix it: nothing in dashboard/main.ts reads
    // the table. Localizing that bundle is the real fix and is the same follow-up the loading
    // fragment needs.
    return `<!DOCTYPE html>
		<html lang="en">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			${getCodiconStylesheetTag(webview, this.host.extensionUri)}
			<title>Team Dashboard</title>
		</head>
		<body>
			<div id="root"></div>
			${configScript}
			${initialDataScript}
			${this.host.getSharedPanelScripts(nonce)}
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
  }

  /**
   * Check if either Azure Storage or Team Server backend is configured for Team Dashboard access.
   */
  isBackendConfigured(): boolean {
    const { azureConfigured, teamServerConfigured } = this.getDashboardBackendConfig();
    return azureConfigured || teamServerConfigured;
  }

  /**
   * Returns which backends are configured and the validated team server URL.
   * Azure is considered configured when all required Azure Storage fields are filled.
   * Team Server is configured when enabled with a valid http/https URL.
   */
  private getDashboardBackendConfig(): { azureConfigured: boolean; azureStorageUrl: string; teamServerConfigured: boolean; teamServerUrl: string } {
    const settings = this.host.backend?.getSettings();
    const azureConfigured = !!(
      settings?.subscriptionId &&
      settings?.resourceGroup &&
      settings?.storageAccount &&
      settings?.aggTable
    );
    const azureStorageUrl = azureConfigured && isValidAzureStorageAccountName(settings.storageAccount)
      ? getAzureTableStorageEndpoint(settings.storageAccount)
      : '';
    const teamServerUrl = this.buildTeamServerUrl(settings);
    return { azureConfigured, azureStorageUrl, teamServerConfigured: !!teamServerUrl, teamServerUrl };
  }

  private getAzureDashboardFailureMessage(action: string): string {
    const { azureStorageUrl } = this.getDashboardBackendConfig();
    const source = azureStorageUrl ? ` from ${azureStorageUrl}` : '';
    return `Unable to ${action}${source}. Review the Azure Storage configuration and try again.`;
  }

  private showDashboardFailure(message: string): void {
    const { teamServerConfigured, teamServerUrl } = this.getDashboardBackendConfig();
    this.host.panels.dashboard?.webview.postMessage(
      teamServerConfigured
        ? { command: 'dashboardTeamServerFallback', message, url: teamServerUrl }
        : { command: 'dashboardError', message },
    );
  }

  private buildTeamServerUrl(settings: BackendSettings | undefined): string {
    const rawUrl = (settings?.sharingServerEnabled && settings?.sharingServerEndpointUrl) ? settings.sharingServerEndpointUrl : '';
    if (!rawUrl) { return ''; }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') { return rawUrl; }
    } catch { /* invalid URL — leave empty */ }
    return '';
  }
}
