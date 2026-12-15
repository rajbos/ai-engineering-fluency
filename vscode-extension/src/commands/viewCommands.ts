/**
 * Registers the commands that open a view, or a tab or section inside one.
 */
import * as vscode from 'vscode';
import type { DetailedStats } from '../../../src/types';
import { registerLocalPanels, type LocalPanelsTrackerSource } from '../localPanels';
import { t as l10nT } from '../l10n';
import type { ViewNavigator } from '../services/viewNavigator';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';

const l10n = { t: l10nT };

/** What this module needs from the extension; `CopilotTokenTracker` provides it. */
export interface ViewCommandsHost extends LocalPanelsTrackerSource {
	log(message: string): void;
	readonly navigation: Pick<ViewNavigator, 'openView' | 'openViewIndexEntry' | 'recordViewVisit' | 'showWhatsNew'>;
	updateTokenStats(silent?: boolean, skipIfBusy?: boolean): Promise<DetailedStats | undefined>;
	openMcpJson(): Promise<void>;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'askCopilotAboutCorrections' | 'showContextPressureSessions' | 'showReadiness' | 'showUsageAnalysisOnActivityTab' | 'showUsageAnalysisOnCorrectionsTab' | 'showUsageAnalysisOnHealthTab' | 'showUsageAnalysisOnInsightsTab' | 'showUsageAnalysisOnTab' | 'showUsageAnalysisOnToolsTab'>;
}

function registerSecondaryViewCommands(context: vscode.ExtensionContext, tokenTracker: ViewCommandsHost): void {
  const showMaturityCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showMaturity",
    async () => {
      tokenTracker.log("Show maturity command called");
      await tokenTracker.navigation.openView('maturity');
    },
  );
  const showReadinessCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showReadiness",
    async () => {
      await tokenTracker.usageAnalysisPanel.showReadiness();
    },
  );
  const showDashboardCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showDashboard",
    async () => {
      tokenTracker.log("Show dashboard command called");
      await tokenTracker.navigation.openView('dashboard');
    },
  );
  const showEnvironmentalCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showEnvironmental",
    async () => {
      tokenTracker.log("Show environmental impact command called");
      await tokenTracker.navigation.openView('environmental');
    },
  );
  const showEfficiencyCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showEfficiency",
    async () => {
      tokenTracker.log("Show efficiency trends command called");
      await tokenTracker.navigation.openView('efficiency');
    },
  );
  const showWhatsNewCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showWhatsNew",
    async () => {
      tokenTracker.log("Show what's new command called");
      await tokenTracker.navigation.showWhatsNew();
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
    ["aiEngineeringFluency.openInsightsTab", "Open Insights tab command called", (insightId) => tokenTracker.usageAnalysisPanel.showUsageAnalysisOnInsightsTab(typeof insightId === 'string' ? insightId : undefined)],
    ["aiEngineeringFluency.openToolsTab", "Open Tools tab command called", () => tokenTracker.usageAnalysisPanel.showUsageAnalysisOnToolsTab()],
    ["aiEngineeringFluency.openToolCuration", "Open Tool Curation section command called", () => tokenTracker.usageAnalysisPanel.showUsageAnalysisOnTab('health', 'section-tool-curation')],
    ["aiEngineeringFluency.openSkillSuggestions", "Open Skill Suggestions section command called", () => tokenTracker.usageAnalysisPanel.showUsageAnalysisOnTab('insights', 'section-skill-suggestions')],
    ["aiEngineeringFluency.openActivityTab", "Open Activity tab command called", () => tokenTracker.usageAnalysisPanel.showUsageAnalysisOnActivityTab()],
    ["aiEngineeringFluency.openHealthTab", "Open Workspace Health tab command called", () => tokenTracker.usageAnalysisPanel.showUsageAnalysisOnHealthTab()],
    ["aiEngineeringFluency.openCorrectionsTab", "Open Corrections tab command called", () => tokenTracker.usageAnalysisPanel.showUsageAnalysisOnCorrectionsTab()],
    ["aiEngineeringFluency.askCopilotAboutCorrections", "Ask Copilot about corrections command called", () => tokenTracker.usageAnalysisPanel.askCopilotAboutCorrections()],
    ["aiEngineeringFluency.openModelEfficiency", "Open Model Efficiency section command called", () => tokenTracker.usageAnalysisPanel.showUsageAnalysisOnActivityTab('section-model-efficiency')],
    ["aiEngineeringFluency.showContextPressureSessions", "Show near-context-limit sessions command called", () => tokenTracker.usageAnalysisPanel.showContextPressureSessions()],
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
      await tokenTracker.navigation.openView('details');
    },
  );

  const showChartCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showChart",
    async () => {
      tokenTracker.log("Show chart command called");
      await tokenTracker.navigation.openView('chart');
    },
  );

  const showUsageAnalysisCommand = vscode.commands.registerCommand(
    "aiEngineeringFluency.showUsageAnalysis",
    async () => {
      tokenTracker.log("Show usage analysis command called");
      await tokenTracker.navigation.openView('usage');
    },
  );

  context.subscriptions.push(refreshCommand, showDetailsCommand, showChartCommand, showUsageAnalysisCommand);
  registerUsageNavigationCommands(context, tokenTracker);
  registerSecondaryViewCommands(context, tokenTracker);
}
