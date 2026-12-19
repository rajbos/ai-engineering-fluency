/**
 * The buttons on Usage Analysis insight cards post the extension's own command ids
 * (`aiEngineeringFluency.openCorrectionsTab`, ...). The desktop app answers the ones that only
 * move around its own views; the ones that need VS Code (its extensions view, mcp.json editor and Copilot Chat) are
 * hidden by panelPage.ts. Free of `electron` imports so it is unit-testable.
 */

/** Where an insight card button leads in the desktop app. */
export type InsightCommandTarget =
    | { kind: 'panel'; panel: 'efficiency' }
    | { kind: 'usageTab'; tab: string; anchor?: string; sessionsPreset?: { filter: string; lookback: string } };

const INSIGHT_COMMAND_TARGETS: Readonly<Record<string, InsightCommandTarget>> = {
    'aiEngineeringFluency.openActivityTab': { kind: 'usageTab', tab: 'activity', anchor: 'section-interaction-modes' },
    'aiEngineeringFluency.openModelEfficiency': { kind: 'usageTab', tab: 'activity', anchor: 'section-model-efficiency' },
    'aiEngineeringFluency.openCorrectionsTab': { kind: 'usageTab', tab: 'corrections' },
    'aiEngineeringFluency.openHealthTab': { kind: 'usageTab', tab: 'health' },
    'aiEngineeringFluency.openToolCuration': { kind: 'usageTab', tab: 'health', anchor: 'section-tool-curation' },
    'aiEngineeringFluency.openSkillSuggestions': { kind: 'usageTab', tab: 'insights', anchor: 'section-skill-suggestions' },
    'aiEngineeringFluency.showContextPressureSessions': { kind: 'usageTab', tab: 'sessions', sessionsPreset: { filter: 'nearContextLimit', lookback: 'last30' } },
    'aiEngineeringFluency.showEfficiency': { kind: 'panel', panel: 'efficiency' },
};

/** The target of an insight card command, or undefined for a command the desktop app does not answer. */
export function insightCommandTarget(command: unknown): InsightCommandTarget | undefined {
    return typeof command === 'string' && Object.prototype.hasOwnProperty.call(INSIGHT_COMMAND_TARGETS, command)
        ? INSIGHT_COMMAND_TARGETS[command]
        : undefined;
}

/** The host message that makes the open Usage Analysis page show a tab (the extension's `switchTab`). */
export function usageTabMessage(target: Extract<InsightCommandTarget, { kind: 'usageTab' }>): { command: 'switchTab'; tab: string; anchor?: string; sessionsPreset?: { filter: string; lookback: string } } {
    return {
        command: 'switchTab',
        tab: target.tab,
        ...(target.anchor ? { anchor: target.anchor } : {}),
        ...(target.sessionsPreset ? { sessionsPreset: target.sessionsPreset } : {}),
    };
}

export interface UsageTabDeliveryState {
    currentPanel: string;
    url: string;
    expectedUrl: string;
    visible: boolean;
    ready: boolean;
    loading: boolean;
}

/** Only a visible, fully loaded Usage page can accept a tab switch without a reload race. */
export function canDeliverUsageTabImmediately(state: UsageTabDeliveryState): boolean {
    return state.currentPanel === 'usage'
        && state.url === state.expectedUrl
        && state.visible
        && state.ready
        && !state.loading;
}

/** Insight card buttons that cannot work here: they open VS Code's extensions view, mcp.json editor and Copilot Chat. */
export const VSCODE_ONLY_INSIGHT_COMMANDS: readonly string[] = [
    'workbench.extensions.action.showExtensions',
    'searchMcpExtensions',
    'aiEngineeringFluency.openMcpJson',
    'aiEngineeringFluency.askCopilotAboutCorrections',
];
