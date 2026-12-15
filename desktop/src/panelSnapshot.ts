/**
 * The last complete panel data, saved in the app's userData folder so a launch opens every panel on
 * it, under the "still loading" banner, instead of the full-screen loader while the first scan runs.
 * The desktop counterpart of the VS Code extension's instant paint from its session cache
 * (panelReadiness.ts has the rule). Free of Electron so it is unit-testable.
 *
 * It holds the same numbers as the session cache next to it, nothing more, and never leaves the machine.
 */
import * as fs from 'fs';

/** Bump when the shape of a saved slot changes in a way an older file cannot be read as. */
export const PANEL_SNAPSHOT_VERSION = 1;

/** Bigger files are not read: a corrupt or runaway file must not stall the launch. */
export const MAX_PANEL_SNAPSHOT_BYTES = 64 * 1024 * 1024;

/** Each slot is optional: a launch can have computed some panels' data and not others yet. */
export interface PanelSnapshotData<Stats = unknown, Usage = unknown, Customization = unknown> {
    stats?: Stats;
    usageStats?: Usage;
    customizationMatrix?: { value: Customization | undefined };
    chartPayload?: object;
    efficiencyPayload?: object;
}

interface PanelSnapshotFile {
    version: number;
    appVersion: string;
    /** Local day (YYYY-MM-DD) the day-scoped slots were computed for. */
    day: string;
    data: PanelSnapshotData;
}

/**
 * Slots with "today" / "this month" windows baked in. From an earlier day they would show yesterday
 * as today, so they are dropped then; the Chart and Efficiency history stays valid and is kept.
 */
export const DAY_SCOPED_SLOTS = ['stats', 'usageStats', 'customizationMatrix'] as const;

export function serializePanelSnapshot(appVersion: string, day: string, data: PanelSnapshotData): string {
    const file: PanelSnapshotFile = { version: PANEL_SNAPSHOT_VERSION, appVersion, day, data };
    return JSON.stringify(file);
}

/** `lastUpdated` is a Date in the stats and usage objects; JSON turns it into a string. */
function reviveLastUpdated(value: unknown): void {
    if (typeof value !== 'object' || value === null) { return; }
    const record = value as { lastUpdated?: unknown };
    if (typeof record.lastUpdated === 'string') {
        const date = new Date(record.lastUpdated);
        if (!Number.isNaN(date.getTime())) { record.lastUpdated = date; }
    }
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The usable part of a saved snapshot, or undefined when there is none: unreadable, another format
 * version, or written by another app version (the payload shapes follow the bundled views).
 */
export function parsePanelSnapshot(text: string, expected: { appVersion: string; today: string }): PanelSnapshotData | undefined {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return undefined; }
    if (!isObject(parsed) || parsed.version !== PANEL_SNAPSHOT_VERSION || parsed.appVersion !== expected.appVersion) { return undefined; }
    if (typeof parsed.day !== 'string' || !isObject(parsed.data)) { return undefined; }
    const source = parsed.data;
    const data: PanelSnapshotData = {};
    if (isObject(source.chartPayload)) { data.chartPayload = source.chartPayload; }
    if (isObject(source.efficiencyPayload)) { data.efficiencyPayload = source.efficiencyPayload; }
    if (parsed.day === expected.today) {
        if (isObject(source.stats)) { reviveLastUpdated(source.stats); data.stats = source.stats; }
        if (isObject(source.usageStats)) { reviveLastUpdated(source.usageStats); data.usageStats = source.usageStats; }
        // `{ value: undefined }` (no recent workspaces) is a result; JSON saves it as `{}`.
        if (isObject(source.customizationMatrix)) {
            const value = source.customizationMatrix.value;
            data.customizationMatrix = { value: isObject(value) ? value : undefined };
        }
    }
    return data;
}

/** Reads the snapshot; a missing, oversized or unusable file gives undefined. */
export async function readPanelSnapshot(file: string, expected: { appVersion: string; today: string }): Promise<PanelSnapshotData | undefined> {
    // One open handle for the size check and the read, so both see the same file.
    let handle: fs.promises.FileHandle | undefined;
    try {
        handle = await fs.promises.open(file, 'r');
        if ((await handle.stat()).size > MAX_PANEL_SNAPSHOT_BYTES) { return undefined; }
        return parsePanelSnapshot(await handle.readFile('utf8'), expected);
    } catch {
        return undefined;
    } finally {
        await handle?.close().catch(() => { /* already unusable */ });
    }
}

/** Writes through a temporary file and a rename, so a crash mid-write never leaves a torn file. */
export async function writePanelSnapshot(file: string, text: string): Promise<void> {
    const tmp = `${file}.tmp`;
    await fs.promises.writeFile(tmp, text, 'utf8');
    await fs.promises.rename(tmp, file);
}
