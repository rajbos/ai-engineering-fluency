/**
 * Which open panel can take fresh data in place, instead of being reloaded. Pure and free of
 * Electron and the panel builders so it is unit-testable.
 */

/**
 * The host message each panel's bundle handles to render fresh data in place. The other panels
 * (Efficiency, Diagnostics, Fluency Score, the Scoring Guide) have no such handler and are reloaded.
 */
export const PANEL_UPDATE_COMMANDS: Readonly<Record<string, string>> = {
    details: 'updateStats',
    environmental: 'updateStats',
    chart: 'updateChartData',
    usage: 'updateStats',
};

/** The URL a panel's page is served from. */
export function panelPageUrl(panel: string): string {
    return `app://panel/${panel}`;
}

/**
 * Whether `panel` can be updated in place: its bundle handles an update message, and the window
 * shows that panel's own page right now (not the loading screen, an error page or another panel,
 * which an update message would be lost on).
 */
export function canPushPanelUpdate(panel: string, windowUrl: string): boolean {
    return Object.prototype.hasOwnProperty.call(PANEL_UPDATE_COMMANDS, panel) && windowUrl === panelPageUrl(panel);
}
