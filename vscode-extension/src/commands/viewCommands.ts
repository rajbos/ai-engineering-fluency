/**
 * Registers the commands that open a view, or a tab or section inside one.
 */
import * as vscode from 'vscode';
import type { DetailedStats } from '../../../src/types';
import { registerLocalPanels, type LocalPanelsTrackerSource } from '../localPanels';
import type { SessionsTabPreset, UsageAnalysisTab } from '../usageAnalysisTabs';
import type { FeatureViewId } from '../whatsNew/catalog';
import { t as l10nT } from '../l10n';

const l10n = { t: l10nT };

/** What this module needs from the extension; `CopilotTokenTracker` provides it. */
export interface ViewCommandsHost extends LocalPanelsTrackerSource {
	log(message: string): void;
	/** Opens a view as the user asked for it — a header button or a command, no tab or section. */
	openView(view: FeatureViewId): Promise<void>;
	/** Opens What's New, which lives in Diagnostics › About. */
	showWhatsNew(): Promise<void>;
	updateTokenStats(silent?: boolean, skipIfBusy?: boolean): Promise<DetailedStats | undefined>;
	openMcpJson(): Promise<void>;
	showUsageAnalysisOnTab(tab: UsageAnalysisTab, anchor?: string, sessionsPreset?: SessionsTabPreset): Promise<void>;
	showContextPressureSessions(): Promise<void>;
	/** Opens the Usage Analysis panel and activates the Insights tab. */
	showUsageAnalysisOnInsightsTab(insightId?: string): Promise<void>;
	/** Opens the Usage Analysis panel and activates the Tools & Integrations tab. */
	showUsageAnalysisOnToolsTab(anchor?: string): Promise<void>;
	/** Opens the Usage Analysis panel and activates the Activity tab. */
	showUsageAnalysisOnActivityTab(anchor?: string): Promise<void>;
	showUsageAnalysisOnHealthTab(): Promise<void>;
	showUsageAnalysisOnCorrectionsTab(): Promise<void>;
	askCopilotAboutCorrections(): Promise<void>;
	/** Opens the AI Readiness tab in the existing Usage Analysis panel. */
	showReadiness(): Promise<void>;
}

function registerSecondaryViewCommands(context: vscode.ExtensionContext, tokenTracker: ViewCommandsHost): void {
  const showMaturityCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showMaturity",
    async () => {
      tokenTracker.log("Show maturity command called");
      await tokenTracker.openView('maturity');
    },
  );
  const showReadinessCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showReadiness",
    async () => {
      await tokenTracker.showReadiness();
    },
  );
  const showDashboardCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showDashboard",
    async () => {
      tokenTracker.log("Show dashboard command called");
      await tokenTracker.openView('dashboard');
    },
  );
  const showEnvironmentalCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showEnvironmental",
    async () => {
      tokenTracker.log("Show environmental impact command called");
      await tokenTracker.openView('environmental');
    },
  );
  const showEfficiencyCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showEfficiency",
    async () => {
      tokenTracker.log("Show efficiency trends command called");
      await tokenTracker.openView('efficiency');
    },
  );
  const showWhatsNewCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showWhatsNew",
    async () => {
      tokenTracker.log("Show what's new command called");
      await tokenTracker.showWhatsNew();
    },
  );
  const openMcpJsonCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.openMcpJson",
    async () => {
      tokenTracker.log("Open mcp.json command called");
      await tokenTracker.openMcpJson();
    },
  );
  context.subscriptions.push(showMaturityCommand, showReadinessCommand, showDashboardCommand, showEnvironmentalCommand, showEfficiencyCommand, showWhatsNewCommand, openMcpJsonCommand, ...registerLocalPanels(context, tokenTracker));
}

function registerUsageNavigationCommands(context: vscode.ExtensionContext, tokenTracker: ViewCommandsHost): void {
  const commands: Array<[string, string, (...args: unknown[]) => Promise<void>]> = [
    // The status-bar insights badge passes the id of the insight its tooltip names, so the panel
    // can scroll straight to that card. It is the only caller that passes one — the command is
    // registered but not contributed, so there is no palette or keybinding path — and the guard
    // keeps any other invocation (or a non-string argument) on the plain open-the-tab behaviour.
    ["aiEngineeringFluency.openInsightsTab", "Open Insights tab command called", (insightId) => tokenTracker.showUsageAnalysisOnInsightsTab(typeof insightId === 'string' ? insightId : undefined)],
    ["aiEngineeringFluency.openToolsTab", "Open Tools tab command called", () => tokenTracker.showUsageAnalysisOnToolsTab()],
    ["aiEngineeringFluency.openToolCuration", "Open Tool Curation section command called", () => tokenTracker.showUsageAnalysisOnTab('health', 'section-tool-curation')],
    ["aiEngineeringFluency.openSkillSuggestions", "Open Skill Suggestions section command called", () => tokenTracker.showUsageAnalysisOnTab('insights', 'section-skill-suggestions')],
    ["aiEngineeringFluency.openActivityTab", "Open Activity tab command called", () => tokenTracker.showUsageAnalysisOnActivityTab()],
    ["aiEngineeringFluency.openHealthTab", "Open Workspace Health tab command called", () => tokenTracker.showUsageAnalysisOnHealthTab()],
    ["aiEngineeringFluency.openCorrectionsTab", "Open Corrections tab command called", () => tokenTracker.showUsageAnalysisOnCorrectionsTab()],
    ["aiEngineeringFluency.askCopilotAboutCorrections", "Ask Copilot about corrections command called", () => tokenTracker.askCopilotAboutCorrections()],
    ["aiEngineeringFluency.openModelEfficiency", "Open Model Efficiency section command called", () => tokenTracker.showUsageAnalysisOnActivityTab('section-model-efficiency')],
    ["aiEngineeringFluency.showContextPressureSessions", "Show near-context-limit sessions command called", () => tokenTracker.showContextPressureSessions()],
  ];
  context.subscriptions.push(...commands.map(([id, logMessage, handler]) =>
    vscode.commands.registerCommand(id, async (...args: unknown[]) => {
      tokenTracker.log(logMessage);
      await handler(...args);
    })
  ));
}

export function registerViewCommands(context: vscode.ExtensionContext, tokenTracker: ViewCommandsHost): void {
  const refreshCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.refresh",
    async () => {
      tokenTracker.log("Refresh command called");
      await tokenTracker.updateTokenStats();
      vscode.window.showInformationMessage(l10n.t('dataRefreshed'));
    },
  );

  const showDetailsCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showDetails",
    async () => {
      tokenTracker.log("Show details command called");
      await tokenTracker.openView('details');
    },
  );

  const showChartCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showChart",
    async () => {
      tokenTracker.log("Show chart command called");
      await tokenTracker.openView('chart');
    },
  );

  const showUsageAnalysisCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showUsageAnalysis",
    async () => {
      tokenTracker.log("Show usage analysis command called");
      await tokenTracker.openView('usage');
    },
  );

  context.subscriptions.push(refreshCommand, showDetailsCommand, showChartCommand, showUsageAnalysisCommand);
  registerUsageNavigationCommands(context, tokenTracker);
  registerSecondaryViewCommands(context, tokenTracker);
}
