// Unit tests for the desktop Team Server settings file (teamServerSettings.ts).
// Bundled with esbuild and run with `node --test` by `pnpm test` in desktop/; no Electron.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    DEFAULT_TEAM_SERVER_SETTINGS,
    buildTeamServerDiagnostics,
    normalizeLastSync,
    normalizeTeamServerSettings,
    parseSettingsFile,
    publicSettings,
    readSettingsFile,
    statusFromLastSync,
    validateEndpointUrl,
    writeSettingsFile,
    type StoredSettingsFile,
} from '../teamServerSettings';

function withTempDir(run: (dir: string) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aief-team-server-'));
    try { run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const SAVED = {
    enabled: true,
    endpointUrl: 'https://fluency.example.com',
    datasetId: 'team-a',
    sharingProfile: 'teamPseudonymous',
    shareWorkspaceMachineNames: true,
    lookbackDays: 14,
} as const;

test('settings saved from the page round-trip through the file unchanged', () => {
    withTempDir((dir) => {
        const file = path.join(dir, 'nested', 'team-server.json');
        const stored: StoredSettingsFile = { ...normalizeTeamServerSettings(SAVED), machineId: 'machine-1' };
        writeSettingsFile(file, stored);
        const read = readSettingsFile(file, () => 'unused');
        assert.deepEqual(read, stored);
        assert.deepEqual(publicSettings(read), SAVED);
        assert.equal(fs.existsSync(`${file}.tmp`), false, 'the temp file is renamed away');
    });
});

test('a missing or corrupt file gives the defaults and a fresh machine id', () => {
    withTempDir((dir) => {
        const file = path.join(dir, 'team-server.json');
        assert.deepEqual(readSettingsFile(file, () => 'new-id'), { ...DEFAULT_TEAM_SERVER_SETTINGS, machineId: 'new-id' });
        fs.writeFileSync(file, '{ not json');
        assert.deepEqual(readSettingsFile(file, () => 'new-id-2'), { ...DEFAULT_TEAM_SERVER_SETTINGS, machineId: 'new-id-2' });
    });
});

test('the machine id is kept, not regenerated, once stored', () => {
    const parsed = parseSettingsFile({ machineId: 'keep-me' }, () => 'generated');
    assert.equal(parsed.machineId, 'keep-me');
});

test('the last upload result survives a write and read, and is not part of the page settings', () => {
    withTempDir((dir) => {
        const file = path.join(dir, 'team-server.json');
        const lastSync = { state: 'error' as const, message: 'HTTP 500', attemptAt: 2_000, lastSuccessAt: 1_000 };
        writeSettingsFile(file, { ...normalizeTeamServerSettings(SAVED), machineId: 'm', lastSync });
        const read = readSettingsFile(file);
        assert.deepEqual(read.lastSync, lastSync);
        assert.equal('lastSync' in publicSettings(read), false);
        assert.equal('machineId' in publicSettings(read), false);
    });
});

test('normalizeTeamServerSettings trims, clamps and falls back on bad input', () => {
    assert.deepEqual(normalizeTeamServerSettings({
        enabled: 'yes', endpointUrl: '  https://x.example  ', datasetId: '   ', sharingProfile: 'off', lookbackDays: 500,
    }), { ...DEFAULT_TEAM_SERVER_SETTINGS, endpointUrl: 'https://x.example', lookbackDays: 90 });
    assert.equal(normalizeTeamServerSettings({ lookbackDays: 0 }).lookbackDays, 1);
    assert.equal(normalizeTeamServerSettings({ lookbackDays: 'abc' }).lookbackDays, DEFAULT_TEAM_SERVER_SETTINGS.lookbackDays);
    assert.deepEqual(normalizeTeamServerSettings(null), DEFAULT_TEAM_SERVER_SETTINGS);
});

test('normalizeLastSync drops malformed results', () => {
    assert.equal(normalizeLastSync(undefined), undefined);
    assert.equal(normalizeLastSync({ state: 'syncing', attemptAt: 1 }), undefined);
    assert.equal(normalizeLastSync({ state: 'ok', attemptAt: 'yesterday' }), undefined);
    assert.deepEqual(normalizeLastSync({ state: 'ok', attemptAt: 5, lastSuccessAt: -1 }), { state: 'ok', message: '', attemptAt: 5 });
});

test('validateEndpointUrl allows https, and http only for localhost', () => {
    assert.equal(validateEndpointUrl('https://ai-fluency-server.example.io'), undefined);
    assert.equal(validateEndpointUrl('http://localhost:3000'), undefined);
    assert.match(validateEndpointUrl('http://fluency.example.com') ?? '', /https/);
    assert.match(validateEndpointUrl('') ?? '', /Enter/);
    assert.match(validateEndpointUrl('not a url') ?? '', /valid/);
});

test('statusFromLastSync restores the last result for the settings page', () => {
    assert.deepEqual(statusFromLastSync(undefined), { state: 'disabled' });
    assert.deepEqual(
        statusFromLastSync({ state: 'ok', message: 'Uploaded 3 rollups.', attemptAt: 20, lastSuccessAt: 20 }),
        { state: 'ok', message: 'Uploaded 3 rollups.', lastAttemptAt: 20, lastSyncAt: 20 },
    );
});

test('buildTeamServerDiagnostics reports the signed-in login and the team server state', () => {
    const settings = normalizeTeamServerSettings(SAVED);
    const signedIn = buildTeamServerDiagnostics({ settings, signedIn: true, status: { state: 'ok', githubLogin: 'octocat', lastSyncAt: Date.UTC(2026, 10, 29) } }, 7);
    assert.deepEqual(signedIn.githubAuth, { authenticated: true, username: 'octocat' });
    assert.deepEqual(signedIn.backendStorageInfo.teamServer, {
        enabled: true,
        isConfigured: true,
        endpointUrl: 'https://fluency.example.com',
        sharingProfile: 'teamPseudonymous',
        lastSyncTime: '2026-11-29T00:00:00.000Z',
        fluencyLastSyncTime: '2026-11-29T00:00:00.000Z',
        sessionCount: 7,
    });
    assert.equal(signedIn.backendStorageInfo.azure.isConfigured, false);

    const signedInNoLogin = buildTeamServerDiagnostics({ settings, signedIn: true, status: { state: 'idle' } }, 0);
    assert.deepEqual(signedInNoLogin.githubAuth, { authenticated: true });

    const signedOut = buildTeamServerDiagnostics({ settings: DEFAULT_TEAM_SERVER_SETTINGS, signedIn: false, status: { state: 'disabled' } }, 0);
    assert.deepEqual(signedOut.githubAuth, { authenticated: false });
    assert.equal(signedOut.backendStorageInfo.teamServer.isConfigured, false);
    assert.equal(signedOut.backendStorageInfo.teamServer.lastSyncTime, null);
});
