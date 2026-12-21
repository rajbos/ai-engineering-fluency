/**
 * What the desktop app remembers for its views (`view-state.json` in userData): the counterpart of
 * the extension's globalState keys of the same names. Kept free of `electron` imports so it can be
 * unit-tested under plain Node; main.ts passes in the path.
 *
 * Everything here comes from a webview message or from a file a user could edit, so each field is
 * normalized on read and on every update: wrong types, unknown values and oversized lists are
 * dropped, never stored (DK-02, ipcGuards.ts).
 */

import * as fs from 'fs';
import * as path from 'path';
import { writePrivateTempFileSync } from '../../cli/src/privateFsSync';
import { isUnsafeObjectKey } from '../../src/utils/protoGuard';
import type { InsightState, InsightStateBag, InsightStatus } from '../../src/types';

/** Details tables' persisted sort and filter choices (`details.sortSettings` in the extension). */
export interface DetailsSortSettings {
    editor: { key: string; dir: 'asc' | 'desc' };
    model: { key: string; dir: 'asc' | 'desc' };
    modelOtherExpanded: boolean;
    editorOtherExpanded: boolean;
    editorSectionCollapsed: boolean;
    excludedProviders: string[];
}

/** Usage Analysis' session table columns (`usage.sessionColumnSettings` in the extension). */
export interface SessionColumnSettings {
    enabledColumns: string[];
}

export interface HostState {
    /** Usage Analysis insight cards the user has seen, dismissed, snoozed or finished, by insight id. */
    insightStates: InsightStateBag;
    /** Fluency Score categories whose improvement tips the user dismissed. */
    dismissedFluencyTips: string[];
    detailsSortSettings: DetailsSortSettings | undefined;
    sessionColumnSettings: SessionColumnSettings | undefined;
    /** Unknown-tool notification launch counter and the version it was last shown for. */
    unknownMcpOpenCount: number;
    unknownMcpDismissedVersion: string | undefined;
}

export const EMPTY_HOST_STATE: HostState = {
    insightStates: {},
    dismissedFluencyTips: [],
    detailsSortSettings: undefined,
    sessionColumnSettings: undefined,
    unknownMcpOpenCount: 0,
    unknownMcpDismissedVersion: undefined,
};

/** Bounds on what a page can make the app store. */
const MAX_ID_LENGTH = 100;
const MAX_INSIGHT_STATES = 500;
const MAX_LIST_ENTRIES = 100;
const MAX_STATE_FILE_BYTES = 1_000_000;

const INSIGHT_STATUSES: readonly InsightStatus[] = ['new', 'seen', 'dismissed', 'snoozed', 'done'];

function isShortString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function nonNegativeInteger(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.min(Math.floor(value), 1_000_000)
        : 0;
}

function shortStringList(value: unknown): string[] {
    if (!Array.isArray(value)) { return []; }
    return [...new Set(value.filter(isShortString))].slice(0, MAX_LIST_ENTRIES);
}

function isIsoTimestamp(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

function sanitizeInsightState(raw: unknown): InsightState | undefined {
    if (!raw || typeof raw !== 'object') { return undefined; }
    const entry = raw as Record<string, unknown>;
    if (!INSIGHT_STATUSES.includes(entry.status as InsightStatus)) { return undefined; }
    if (!isIsoTimestamp(entry.firstSurfacedAt) || !isIsoTimestamp(entry.lastSurfacedAt)) { return undefined; }
    return {
        status: entry.status as InsightStatus,
        firstSurfacedAt: entry.firstSurfacedAt,
        lastSurfacedAt: entry.lastSurfacedAt,
        ...(isIsoTimestamp(entry.snoozeUntil) ? { snoozeUntil: entry.snoozeUntil } : {}),
    };
}

/** The insight state bag with every malformed entry dropped (own keys only, so `__proto__` is never an id). */
export function sanitizeInsightStateBag(raw: unknown): InsightStateBag {
    const bag: InsightStateBag = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return bag; }
    for (const [id, value] of Object.entries(raw as Record<string, unknown>).slice(0, MAX_INSIGHT_STATES)) {
        if (!isShortString(id) || isUnsafeObjectKey(id)) { continue; }
        const state = sanitizeInsightState(value);
        if (state) { Object.defineProperty(bag, id, { value: state, enumerable: true, writable: true, configurable: true }); }
    }
    return bag;
}

function sortChoice(raw: unknown): { key: string; dir: 'asc' | 'desc' } {
    const choice = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
    // Same defaults as the Details view applies to a missing or unknown value.
    return { key: isShortString(choice.key) ? choice.key : 'last30Days', dir: choice.dir === 'asc' ? 'asc' : 'desc' };
}

/** The Details sort settings the view posted, normalized; undefined for anything that is not an object. */
export function sanitizeDetailsSortSettings(raw: unknown): DetailsSortSettings | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return undefined; }
    const settings = raw as Record<string, unknown>;
    return {
        editor: sortChoice(settings.editor),
        model: sortChoice(settings.model),
        modelOtherExpanded: settings.modelOtherExpanded === true,
        editorOtherExpanded: settings.editorOtherExpanded === true,
        editorSectionCollapsed: settings.editorSectionCollapsed === true,
        excludedProviders: shortStringList(settings.excludedProviders),
    };
}

/** The enabled session columns the Usage view posted, normalized; undefined when there is no list. */
export function sanitizeSessionColumnSettings(raw: unknown): SessionColumnSettings | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return undefined; }
    const enabled = (raw as Record<string, unknown>).enabledColumns;
    return Array.isArray(enabled) ? { enabledColumns: shortStringList(enabled) } : undefined;
}

/** Coerce untrusted JSON into a valid state; anything missing or malformed is left out. */
export function normalizeHostState(raw: unknown): HostState {
    const input = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
    return {
        insightStates: sanitizeInsightStateBag(input.insightStates),
        dismissedFluencyTips: shortStringList(input.dismissedFluencyTips),
        detailsSortSettings: sanitizeDetailsSortSettings(input.detailsSortSettings),
        sessionColumnSettings: sanitizeSessionColumnSettings(input.sessionColumnSettings),
        unknownMcpOpenCount: nonNegativeInteger(input.unknownMcpOpenCount),
        unknownMcpDismissedVersion: isShortString(input.unknownMcpDismissedVersion) ? input.unknownMcpDismissedVersion : undefined,
    };
}

export function readHostState(filePath: string): HostState {
    let raw: unknown = {};
    // Open once and size-check the handle, so there is no gap between checking the file and reading it.
    let fd: number | undefined;
    try {
        fd = fs.openSync(filePath, 'r');
        if (fs.fstatSync(fd).size <= MAX_STATE_FILE_BYTES) { raw = JSON.parse(fs.readFileSync(fd, 'utf-8')); }
    } catch { /* first run or unreadable: nothing remembered */ } finally {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    }
    return normalizeHostState(raw);
}

/** Write via a temp file and rename, so a crash mid-write never leaves a truncated file. */
export function writeHostState(filePath: string, state: HostState): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    writePrivateTempFileSync(tmp, JSON.stringify(normalizeHostState(state), null, 2));
    fs.renameSync(tmp, filePath);
}

/** Adds a category to the dismissed-tips list. Returns the same list when it is already there or the id is unusable. */
export function withDismissedTip(tips: readonly string[], category: unknown): string[] {
    if (!isShortString(category) || tips.includes(category) || tips.length >= MAX_LIST_ENTRIES) { return [...tips]; }
    return [...tips, category];
}
