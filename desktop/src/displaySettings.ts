/**
 * The desktop display settings file (`display-settings.json` in userData) and its helpers.
 *
 * Kept free of `electron` imports so it can be unit-tested under plain Node: main.ts passes in
 * the path (under `app.getPath('userData')`).
 */

import * as fs from 'fs';
import * as path from 'path';

export interface DisplaySettings {
    /**
     * Group large numbers as 1.2M / 345K. Same meaning and default as the VS Code extension's
     * `aiEngineeringFluency.display.compactNumbers`; the views do the formatting themselves.
     */
    compactNumbers: boolean;
    /**
     * Show times as 14:30 instead of 2:30 PM. Same meaning and default as the extension's
     * `aiEngineeringFluency.display.use24HourTime`; read by Usage Analysis.
     */
    use24HourTime: boolean;
    /**
     * Leave automatic tool calls (file reads, searches the agent does on its own) out of the
     * tool lists. Same meaning and default as the extension's
     * `aiEngineeringFluency.display.hideAutomaticToolCalls`; read by Usage Analysis.
     */
    hideAutomaticToolCalls: boolean;
}

export const DEFAULT_DISPLAY_SETTINGS: DisplaySettings = {
    compactNumbers: true,
    use24HourTime: true,
    hideAutomaticToolCalls: true,
};

/** The boolean settings, in menu order. Every setting is a boolean today. */
export const DISPLAY_SETTING_KEYS = Object.keys(DEFAULT_DISPLAY_SETTINGS) as (keyof DisplaySettings)[];

/** Coerce untrusted JSON into valid settings; anything missing or malformed gets its default. */
export function normalizeDisplaySettings(raw: unknown): DisplaySettings {
    const input = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
    const settings = { ...DEFAULT_DISPLAY_SETTINGS };
    for (const key of DISPLAY_SETTING_KEYS) {
        const value = input[key];
        if (typeof value === 'boolean') { settings[key] = value; }
    }
    return settings;
}

export function readDisplaySettings(filePath: string): DisplaySettings {
    let raw: unknown = {};
    try { raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch { /* first run or unreadable: defaults */ }
    return normalizeDisplaySettings(raw);
}

/** Write via a temp file and rename, so a crash mid-write never leaves a truncated file. */
export function writeDisplaySettings(filePath: string, settings: DisplaySettings): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(normalizeDisplaySettings(settings), null, 2));
    fs.renameSync(tmp, filePath);
}
