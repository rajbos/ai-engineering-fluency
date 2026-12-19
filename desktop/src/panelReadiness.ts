/**
 * Whether a panel can open now, and on what. Pure and free of Electron so it is unit-testable.
 *
 * The rule, the same one the VS Code extension follows (`src/statsLoadingState.ts` there): a
 * panel opens with the data the app already holds and says more is coming. The full-screen
 * loader is only for a panel that holds nothing to show. After a background refresh the
 * whole-history data (Chart, Efficiency, Usage Analysis, Fluency Score) is rebuilt; until then
 * the last complete result is "held" and shown with the "still loading" banner.
 */

/** The cached data the panels are built from. */
export type DataSlot = 'stats' | 'sessionFiles' | 'usage' | 'customization' | 'chart' | 'efficiency' | 'workItems' | 'repoHeatmap';

/** `fresh`: computed for the current data. `held`: the last complete result, from before a refresh. */
export type SlotState = 'fresh' | 'held' | 'none';

/** `fresh`: open on current data. `held`: open on held data with the banner. `none`: open behind the loader. */
export type PanelReadiness = SlotState;

const PANEL_SLOTS: Readonly<Record<string, readonly DataSlot[]>> = {
    details: ['stats'],
    environmental: ['stats'],
    chart: ['chart'],
    efficiency: ['efficiency'],
    'work-items': ['workItems'],
    'repo-heatmap': ['repoHeatmap'],
    usage: ['usage'],
    maturity: ['usage', 'customization'],
    diagnostics: ['sessionFiles'],
};

/** The data slots a panel reads; none for the panels that need no session data. */
export function panelDataSlots(panel: string): readonly DataSlot[] {
    return Object.prototype.hasOwnProperty.call(PANEL_SLOTS, panel) ? PANEL_SLOTS[panel] : [];
}

/** A panel is as ready as its least-ready slot. */
export function panelReadiness(panel: string, slotState: (slot: DataSlot) => SlotState): PanelReadiness {
    let held = false;
    for (const slot of panelDataSlots(panel)) {
        const state = slotState(slot);
        if (state === 'none') { return 'none'; }
        if (state === 'held') { held = true; }
    }
    return held ? 'held' : 'fresh';
}

/** The state of one slot from its current and held values. */
export function slotStateOf(current: unknown, held: unknown): SlotState {
    if (current !== null && current !== undefined) { return 'fresh'; }
    return held !== null && held !== undefined ? 'held' : 'none';
}
