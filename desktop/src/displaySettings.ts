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
}

export const DEFAULT_DISPLAY_SETTINGS: DisplaySettings = {
    compactNumbers: true,
};

/** Coerce untrusted JSON into valid settings; anything missing or malformed gets its default. */
export function normalizeDisplaySettings(raw: unknown): DisplaySettings {
    const input = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
    return {
        compactNumbers: typeof input.compactNumbers === 'boolean' ? input.compactNumbers : DEFAULT_DISPLAY_SETTINGS.compactNumbers,
    };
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
