/**
 * The desktop Team Server settings file (`team-server.json`) and the pure helpers around it.
 *
 * Kept free of `electron` imports so it can be unit-tested under plain Node: teamServer.ts
 * passes in the path (under `app.getPath('userData')`).
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { parseBackendSharingProfile, type BackendSharingProfile } from '../../src/teamServer/sharingProfile';

/** Sharing profiles a team server upload can use (`off` is expressed by `enabled: false`). */
export type TeamServerProfile = Exclude<BackendSharingProfile, 'off'>;

export interface TeamServerSettings {
    enabled: boolean;
    endpointUrl: string;
    datasetId: string;
    sharingProfile: TeamServerProfile;
    /** Workspace and machine names are only ever sent for profiles that allow them. */
    shareWorkspaceMachineNames: boolean;
    lookbackDays: number;
}

export interface TeamServerStatus {
    state: 'disabled' | 'signed-out' | 'idle' | 'syncing' | 'ok' | 'error';
    message?: string;
    /** Time of the last *successful* upload. */
    lastSyncAt?: number;
    /** Time the last upload attempt finished, successful or not. */
    lastAttemptAt?: number;
    githubLogin?: string;
}

/** Outcome of the last finished upload, persisted so it survives a restart. */
export interface LastSyncResult {
    state: 'ok' | 'error';
    message: string;
    attemptAt: number;
    lastSuccessAt?: number;
}

export interface StoredSettingsFile extends TeamServerSettings {
    /** Random per-install id used as the rollup machine dimension (hashed per dataset for team profiles). */
    machineId: string;
    lastSync?: LastSyncResult;
}

export const DEFAULT_TEAM_SERVER_SETTINGS: TeamServerSettings = {
    enabled: false,
    endpointUrl: '',
    datasetId: 'default',
    sharingProfile: 'teamAnonymized',
    shareWorkspaceMachineNames: false,
    lookbackDays: 30,
};

/**
 * Validate an endpoint URL: https, or http only for a server on this machine. A bearer GitHub
 * token must never be sent in the clear to another host.
 */
export function validateEndpointUrl(raw: string): string | undefined {
    const value = raw.trim();
    if (!value) { return 'Enter the team server URL.'; }
    let url: URL;
    try { url = new URL(value); } catch { return 'That is not a valid URL.'; }
    if (url.protocol === 'https:') { return undefined; }
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) { return undefined; }
    return 'Use an https:// URL (http:// is only allowed for localhost).';
}

/** Coerce untrusted JSON (the settings file, or the settings page) into valid settings. */
export function normalizeTeamServerSettings(raw: unknown): TeamServerSettings {
    const input = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
    const profile = parseBackendSharingProfile(input.sharingProfile);
    const lookback = Number(input.lookbackDays);
    return {
        enabled: input.enabled === true,
        endpointUrl: typeof input.endpointUrl === 'string' ? input.endpointUrl.trim() : '',
        datasetId: (typeof input.datasetId === 'string' && input.datasetId.trim()) ? input.datasetId.trim() : DEFAULT_TEAM_SERVER_SETTINGS.datasetId,
        sharingProfile: profile && profile !== 'off' ? profile : DEFAULT_TEAM_SERVER_SETTINGS.sharingProfile,
        shareWorkspaceMachineNames: input.shareWorkspaceMachineNames === true,
        lookbackDays: Number.isFinite(lookback) ? Math.max(1, Math.min(90, Math.round(lookback))) : DEFAULT_TEAM_SERVER_SETTINGS.lookbackDays,
    };
}

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Coerce the stored last-upload result; anything malformed is dropped. */
export function normalizeLastSync(raw: unknown): LastSyncResult | undefined {
    if (!raw || typeof raw !== 'object') { return undefined; }
    const input = raw as Record<string, unknown>;
    if ((input.state !== 'ok' && input.state !== 'error') || !isTime(input.attemptAt)) { return undefined; }
    return {
        state: input.state,
        message: typeof input.message === 'string' ? input.message : '',
        attemptAt: input.attemptAt,
        ...(isTime(input.lastSuccessAt) ? { lastSuccessAt: input.lastSuccessAt } : {}),
    };
}

/** Parse the settings file's JSON, generating a machine id when it has none. */
export function parseSettingsFile(raw: unknown, newMachineId: () => string = randomUUID): StoredSettingsFile {
    const input = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
    const machineId = typeof input.machineId === 'string' && input.machineId ? input.machineId : newMachineId();
    const lastSync = normalizeLastSync(input.lastSync);
    return { ...normalizeTeamServerSettings(input), machineId, ...(lastSync ? { lastSync } : {}) };
}

export function readSettingsFile(filePath: string, newMachineId?: () => string): StoredSettingsFile {
    let raw: unknown = {};
    try { raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch { /* first run or unreadable: defaults */ }
    return parseSettingsFile(raw, newMachineId);
}

/** Write via a temp file and rename, so a crash mid-write never leaves a truncated file. */
export function writeSettingsFile(filePath: string, file: StoredSettingsFile): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(file, null, 2));
    fs.renameSync(tmp, filePath);
}

/** The settings without the stored-only fields, as the settings page sees them. */
export function publicSettings(file: StoredSettingsFile): TeamServerSettings {
    const { machineId: _machineId, lastSync: _lastSync, ...settings } = file;
    return settings;
}

/** The status to show at startup, before any upload in this run: the persisted last result. */
export function statusFromLastSync(lastSync: LastSyncResult | undefined): TeamServerStatus {
    if (!lastSync) { return { state: 'disabled' }; }
    return { state: lastSync.state, message: lastSync.message, lastAttemptAt: lastSync.attemptAt, lastSyncAt: lastSync.lastSuccessAt };
}

// ---------------------------------------------------------------------------
// Diagnostics view payload
// ---------------------------------------------------------------------------

/** What the desktop knows about its Team Server setup, for the Diagnostics view. */
export interface TeamServerSnapshot {
    settings: TeamServerSettings;
    status: TeamServerStatus;
    signedIn: boolean;
}

/**
 * The `githubAuth` and `backendStorageInfo` fields of the shared Diagnostics view, built from
 * the desktop's own sign-in and Team Server state (the desktop has no Azure backend).
 */
export function buildTeamServerDiagnostics(snapshot: TeamServerSnapshot, sessionCount: number) {
    const { settings, status, signedIn } = snapshot;
    const toIso = (ms: number | undefined) => (ms ? new Date(ms).toISOString() : null);
    return {
        githubAuth: signedIn
            ? { authenticated: true, ...(status.githubLogin ? { username: status.githubLogin } : {}) }
            : { authenticated: false },
        backendStorageInfo: {
            azure: {
                enabled: false, isConfigured: false, storageAccount: '', subscriptionId: '', resourceGroup: '',
                aggTable: '', eventsTable: '', authMode: '', sharingProfile: '', lastSyncTime: null,
                deviceCount: 0, sessionCount: 0, recordCount: null,
            },
            teamServer: {
                enabled: settings.enabled,
                isConfigured: !!settings.endpointUrl,
                endpointUrl: settings.endpointUrl,
                sharingProfile: settings.sharingProfile,
                lastSyncTime: toIso(status.lastSyncAt),
                // The desktop uploads the score with the rollups; a successful sync includes both.
                fluencyLastSyncTime: toIso(status.lastSyncAt),
                sessionCount,
            },
        },
    };
}
