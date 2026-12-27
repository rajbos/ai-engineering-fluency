/**
 * Team Server upload for the desktop app.
 *
 * Lets the tray app send its daily rollups to a self-hosted sharing server, like the VS Code
 * extension's `backend.sharingServer.*` settings do. Everything that decides *what* is uploaded
 * is shared: the rollup builder and the upload payload live in the repo-root
 * `src/teamServer/`, and each session is parsed by the CLI's own session processing. This file
 * only owns the desktop's settings file, its credentials (a pasted server-issued upload token,
 * or the legacy GitHub sign-in), and the sync schedule.
 */

import { app, safeStorage } from 'electron';
import * as path from 'path';
import { DailyRollupBuilder } from '../../src/teamServer/dailyRollupBuilder';
import { canonicalTeamServerUrl } from '../../src/teamServer/teamServerEntries';
import { SharingServerUploadService } from '../../src/teamServer/sharingServerUploadService';
import { chooseTeamServerBearerToken, isTeamServerUploadToken } from '../../src/teamServer/uploadToken';
import { buildFluencyScorePayload, type FluencyScoreSource } from '../../src/teamServer/fluencyScorePayload';
import { buildDesktopUploadEntries } from './teamServerUpload';
import { createTokenStore, parseUploadTokenInput, redactSecret, uploadFailureMessage, type TokenStore } from './teamServerToken';
import {
    normalizeTeamServerSettings, publicSettings, readSettingsFile, statusFromLastSync, validateEndpointUrl, writeSettingsFile,
    type StoredSettingsFile, type TeamServerSettings, type TeamServerSnapshot, type TeamServerStatus,
} from './teamServerSettings';
import { estimateTokensFromText, getModelFromRequest } from '../../src/tokenEstimation';
import { discoverSessionFiles, getSessionFileCacheForRollups, getSessionRepositoryForRollups } from '../../cli/src/helpers';
import { createSessionAttributesCache } from '../../src/sessionRepository';
import { modelPricing, statSessionFile, tokenEstimators } from '../../cli/src/sessionProcessing';

export {
    DEFAULT_TEAM_SERVER_SETTINGS, normalizeTeamServerSettings, validateEndpointUrl,
    type TeamServerProfile, type TeamServerSettings, type TeamServerStatus,
} from './teamServerSettings';

/**
 * GitHub OAuth App used for the device-flow sign-in. This is the *publisher's* app, registered
 * once and shipped in every build — the person installing the desktop app never sets it; they
 * only sign in, and uploads use their own token. OAuth client IDs are public (the device flow
 * has no client secret), so it lives in source. Register the app under
 * Settings → Developer settings → OAuth Apps with "Enable Device Flow" ticked, then paste its
 * client ID here. `AIEF_GITHUB_CLIENT_ID` overrides it for development only.
 */
const GITHUB_OAUTH_CLIENT_ID = 'Ov23liZGuYwV5TObqfPD';

/** A GitHub request that has not answered by then is abandoned, so sign-in cannot hang on it. */
const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

/** Same scope the extension requests: enough for the server to read the user's identity. */
const GITHUB_SCOPE = 'read:user';

/**
 * How often the desktop app uploads. Longer than the extension's 5-minute timer because the
 * desktop walks the session history on its main process.
 */
export const TEAM_SERVER_SYNC_INTERVAL_MS = 15 * 60 * 1000;
const INITIAL_SYNC_DELAY_MS = 60 * 1000;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function settingsPath(): string { return path.join(app.getPath('userData'), 'team-server.json'); }
function tokenPath(): string { return path.join(app.getPath('userData'), 'team-server-token.bin'); }
function uploadTokenPath(): string { return path.join(app.getPath('userData'), 'team-server-upload-token.bin'); }

// ---------------------------------------------------------------------------
// GitHub token (encrypted at rest with the OS credential store)
// ---------------------------------------------------------------------------

let tokenStore: TokenStore | undefined;

/** Created lazily: `app.getPath` and `safeStorage` need the app to be ready. */
function tokens(): TokenStore {
    tokenStore ??= createTokenStore(tokenPath(), safeStorage);
    return tokenStore;
}

function loadToken(): string | undefined { return tokens().load(); }

function storeToken(token: string | undefined): void { tokens().store(token); }

// The server-issued upload token (`aef_…`) the user pastes; same at-rest protection.
let uploadTokenStore: TokenStore | undefined;

function uploadTokens(): TokenStore {
    uploadTokenStore ??= createTokenStore(uploadTokenPath(), safeStorage, undefined, 'upload token');
    return uploadTokenStore;
}

function loadUploadToken(): string | undefined { return uploadTokens().load(); }

/** What to send as the bearer token: the upload token when one is set, else the GitHub token. */
function bearerToken(): string | undefined { return chooseTeamServerBearerToken(loadUploadToken(), loadToken()); }

// ---------------------------------------------------------------------------
// GitHub device flow
// ---------------------------------------------------------------------------

export interface DeviceCodePrompt {
    userCode: string;
    verificationUri: string;
    expiresInSec: number;
}

function githubClientId(): string {
    return (process.env.AIEF_GITHUB_CLIENT_ID ?? '').trim() || GITHUB_OAUTH_CLIENT_ID;
}

export function isGitHubSignInConfigured(): boolean {
    return githubClientId() !== '';
}

async function postForm(url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body).toString(),
        signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) { throw new Error(`GitHub returned HTTP ${response.status}`); }
    return await response.json() as Record<string, unknown>;
}

async function fetchGitHubLogin(token: string): Promise<string | undefined> {
    try {
        const response = await fetch('https://api.github.com/user', {
            headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'ai-engineering-fluency-desktop' },
            signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) { return undefined; }
        const user = await response.json() as { login?: unknown };
        return typeof user.login === 'string' ? user.login : undefined;
    } catch {
        return undefined;
    }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

export interface TeamServerSyncHooks {
    /** Called whenever the status changes, so the tray and settings page can update. */
    onStatusChange: (status: TeamServerStatus) => void;
    /** The fluency score the Fluency Score panel shows; uploaded to `/api/fluency-score` after the rollups. */
    getFluencyScore: () => Promise<FluencyScoreSource>;
    /** Optional: records the sync as main-process work, so a stall during it is attributed (see responsiveness.ts). */
    trackBusy?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
}

export class DesktopTeamServerSync {
    private file: StoredSettingsFile = readSettingsFile(settingsPath());
    /** Starts from the persisted last upload result, so it survives a restart. */
    private status: TeamServerStatus = statusFromLastSync(this.file.lastSync);
    private githubLogin: string | undefined;
    private inFlight: Promise<TeamServerStatus> | undefined;
    private initialTimer: NodeJS.Timeout | undefined;
    private intervalTimer: NodeJS.Timeout | undefined;
    private signInAbort: { aborted: boolean } | undefined;
    private readonly uploader = new SharingServerUploadService();

    constructor(private readonly hooks: TeamServerSyncHooks) {
        // Persist the generated machine id on first run so it stays stable.
        writeSettingsFile(settingsPath(), this.file);
    }

    getSettings(): TeamServerSettings { return publicSettings(this.file); }

    getStatus(): TeamServerStatus { return this.status; }

    isSignedIn(): boolean { return !!loadToken(); }

    hasUploadToken(): boolean { return isTeamServerUploadToken(loadUploadToken()); }

    /**
     * Store a pasted upload token (encrypted; never in the settings file). Returns an error, or a
     * notice when this system has no OS encryption and the token lasts only until restart.
     */
    setUploadToken(raw: unknown): { error?: string; notice?: string } {
        const parsed = parseUploadTokenInput(raw);
        if ('error' in parsed) { return { error: parsed.error }; }
        uploadTokens().store(parsed.token);
        this.reschedule();
        return uploadTokens().persists()
            ? {}
            : { notice: 'Saved for this session only: this system has no OS credential store, so paste it again after a restart.' };
    }

    clearUploadToken(): void {
        uploadTokens().store(undefined);
        this.reschedule();
    }

    /** Settings, status and sign-in state together, for the Diagnostics view. */
    getSnapshot(): TeamServerSnapshot {
        return { settings: this.getSettings(), status: this.status, signedIn: this.isSignedIn() };
    }

    /** Load the signed-in login (best-effort) and start the schedule. */
    async start(): Promise<void> {
        const token = loadToken();
        if (token) { this.githubLogin = await fetchGitHubLogin(token); }
        this.reschedule();
    }

    stop(): void {
        if (this.initialTimer) { clearTimeout(this.initialTimer); this.initialTimer = undefined; }
        if (this.intervalTimer) { clearInterval(this.intervalTimer); this.intervalTimer = undefined; }
        if (this.signInAbort) { this.signInAbort.aborted = true; }
    }

    /** Validate and save settings from the settings page. Returns an error message, or undefined. */
    saveSettings(raw: unknown): string | undefined {
        const next = normalizeTeamServerSettings(raw);
        if (next.enabled) {
            const urlError = validateEndpointUrl(next.endpointUrl);
            if (urlError) { return urlError; }
        }
        this.file = { ...next, machineId: this.file.machineId, ...(this.file.lastSync ? { lastSync: this.file.lastSync } : {}) };
        writeSettingsFile(settingsPath(), this.file);
        this.reschedule();
        return undefined;
    }

    /**
     * Start a GitHub device-flow sign-in. Resolves with the code to show once GitHub issued it;
     * polling for the token continues in the background and ends in a status change.
     */
    async beginSignIn(openUrl: (url: string) => void): Promise<DeviceCodePrompt> {
        const clientId = githubClientId();
        if (!clientId) { throw new Error('GitHub sign-in is not configured in this build.'); }
        if (this.signInAbort) { this.signInAbort.aborted = true; }
        const abort = { aborted: false };
        this.signInAbort = abort;
        const code = await postForm('https://github.com/login/device/code', { client_id: clientId, scope: GITHUB_SCOPE });
        const deviceCode = String(code.device_code ?? '');
        const userCode = String(code.user_code ?? '');
        const verificationUri = String(code.verification_uri ?? 'https://github.com/login/device');
        const expiresInSec = Number(code.expires_in) || 900;
        let intervalSec = Number(code.interval) || 5;
        if (!deviceCode || !userCode) { throw new Error('GitHub did not return a device code.'); }
        openUrl(verificationUri);
        void (async () => {
            const deadline = Date.now() + expiresInSec * 1000;
            while (!abort.aborted && Date.now() < deadline) {
                await sleep(intervalSec * 1000);
                if (abort.aborted) { return; }
                let result: Record<string, unknown>;
                try {
                    result = await postForm('https://github.com/login/oauth/access_token', {
                        client_id: clientId,
                        device_code: deviceCode,
                        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                    });
                } catch {
                    continue; // transient network error: keep polling until the code expires
                }
                if (typeof result.access_token === 'string' && result.access_token) {
                    storeToken(result.access_token);
                    this.githubLogin = await fetchGitHubLogin(result.access_token);
                    this.setStatus(this.baseStatus());
                    this.reschedule();
                    return;
                }
                if (result.error === 'authorization_pending') { continue; }
                if (result.error === 'slow_down') { intervalSec += 5; continue; }
                this.setStatus({ state: 'error', message: `GitHub sign-in failed: ${String(result.error_description ?? result.error ?? 'unknown error')}` });
                return;
            }
            if (!abort.aborted) { this.setStatus({ state: 'error', message: 'GitHub sign-in timed out. Try again.' }); }
        })();
        return { userCode, verificationUri, expiresInSec };
    }

    signOut(): void {
        if (this.signInAbort) { this.signInAbort.aborted = true; }
        storeToken(undefined);
        this.githubLogin = undefined;
        this.reschedule();
    }

    /** Upload now. A sync already running is joined rather than started twice. */
    syncNow(): Promise<TeamServerStatus> {
        if (this.inFlight) { return this.inFlight; }
        const run = (this.hooks.trackBusy ? this.hooks.trackBusy('team server sync', () => this.runSync()) : this.runSync()).finally(() => { this.inFlight = undefined; });
        this.inFlight = run;
        return run;
    }

    private baseStatus(): TeamServerStatus {
        // The last result's times stay on every state, so the settings page can always show them.
        const times = { lastSyncAt: this.status.lastSyncAt, lastAttemptAt: this.status.lastAttemptAt };
        if (!this.file.enabled || !this.file.endpointUrl) { return { state: 'disabled', ...times }; }
        if (!bearerToken()) { return { state: 'signed-out', message: 'Paste an upload token or sign in with GitHub to upload.', ...times }; }
        const keep = this.status.state === 'ok' || this.status.state === 'error' ? this.status : { state: 'idle' as const, ...times };
        return { ...keep, githubLogin: this.githubLogin };
    }

    private setStatus(next: TeamServerStatus): void {
        this.status = {
            ...next,
            githubLogin: next.githubLogin ?? this.githubLogin,
            // A status without upload times (a sign-in error, say) still keeps the last upload's.
            lastSyncAt: next.lastSyncAt ?? this.status.lastSyncAt,
            lastAttemptAt: next.lastAttemptAt ?? this.status.lastAttemptAt,
        };
        this.hooks.onStatusChange(this.status);
    }

    private reschedule(): void {
        this.stop();
        this.setStatus(this.baseStatus());
        if (this.status.state === 'disabled' || this.status.state === 'signed-out') { return; }
        this.initialTimer = setTimeout(() => { void this.syncNow(); }, INITIAL_SYNC_DELAY_MS);
        this.intervalTimer = setInterval(() => { void this.syncNow(); }, TEAM_SERVER_SYNC_INTERVAL_MS);
    }

    private async runSync(): Promise<TeamServerStatus> {
        const base = this.baseStatus();
        if (base.state === 'disabled' || base.state === 'signed-out') {
            this.setStatus(base);
            return this.status;
        }
        const token = bearerToken()!;
        const settings = this.file;
        this.setStatus({ ...this.status, state: 'syncing', message: 'Uploading…' });
        // The rollups and the fluency score are separate POSTs with separate outcomes, as in the
        // extension: a failing score must not hide a failing rollup upload, or the reverse.
        let rollupMessage: string | undefined;
        let rollupError: string | undefined;
        try {
            rollupMessage = await uploadToTeamServer(settings, token, this.uploader);
        } catch (err) {
            rollupError = redactSecret(err instanceof Error ? err.message : String(err), token);
        }
        const scoreError = await this.uploadFluencyScore(settings, token);
        const attemptAt = Date.now();
        if (rollupError || scoreError) {
            const message = [rollupError, scoreError && `Fluency score: ${scoreError}`].filter(Boolean).join(' ');
            this.setStatus({ state: 'error', message, lastSyncAt: this.status.lastSyncAt, lastAttemptAt: attemptAt });
        } else {
            this.setStatus({ state: 'ok', message: `${rollupMessage} Fluency score uploaded.`, lastSyncAt: attemptAt, lastAttemptAt: attemptAt });
        }
        this.persistLastSync();
        return this.status;
    }

    /** Keep the last result in the settings file, so it is still shown after a restart. */
    private persistLastSync(): void {
        const { state, message, lastAttemptAt, lastSyncAt } = this.status;
        if ((state !== 'ok' && state !== 'error') || !lastAttemptAt) { return; }
        this.file = { ...this.file, lastSync: { state, message: message ?? '', attemptAt: lastAttemptAt, ...(lastSyncAt ? { lastSuccessAt: lastSyncAt } : {}) } };
        try {
            writeSettingsFile(settingsPath(), this.file);
        } catch (err) {
            warn(`could not save the last upload result: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /** Upload the fluency score. Returns an error message, or undefined on success. */
    private async uploadFluencyScore(settings: StoredSettingsFile, token: string): Promise<string | undefined> {
        let payload;
        try {
            payload = buildFluencyScorePayload(await this.hooks.getFluencyScore());
        } catch (err) {
            return `could not compute it (${err instanceof Error ? err.message : String(err)})`;
        }
        const out = redactingLogger(token);
        const stored = await this.uploader.uploadFluencyScore(canonicalTeamServerUrl(settings.endpointUrl), token, payload, out.log, out.warn);
        return stored ? undefined : 'the server did not store it (see the log).';
    }
}

const log = (msg: string) => console.log(`[team-server] ${msg}`);
const warn = (msg: string) => console.warn(`[team-server] ${msg}`);

/** Log lines from the uploader can echo a server response body: keep the token out of them. */
function redactingLogger(token: string): { log: (msg: string) => void; warn: (msg: string) => void } {
    return { log: (msg) => log(redactSecret(msg, token)), warn: (msg) => warn(redactSecret(msg, token)) };
}

/**
 * One upload: build the rollups with the shared builder, shape them with the shared entry
 * builder, POST them. Throws on any failure so the caller records it.
 */
async function uploadToTeamServer(settings: StoredSettingsFile, token: string, uploader: SharingServerUploadService): Promise<string> {
    const walkCache = createSessionAttributesCache();
    const builder = new DailyRollupBuilder({
        logger: { log, warn },
        sessionHandlers: {
            getCopilotSessionFiles: discoverSessionFiles,
            estimateTokensFromText: (text, model) => estimateTokensFromText(text, model, tokenEstimators),
            getModelFromRequest: (request) => getModelFromRequest(request as Parameters<typeof getModelFromRequest>[0], modelPricing),
            getSessionFileDataCached: getSessionFileCacheForRollups,
            statSessionFile,
        },
        getSessionRepository: (file) => getSessionRepositoryForRollups(file, walkCache),
        getMachineId: () => settings.machineId,
    });
    const { rollups, workspaceNamesById, machineNamesById, practiceSources, filesFailed } = await builder.computeRollups({
        lookbackDays: settings.lookbackDays,
        includeEditorDimension: true,
        linkRepositories: true,
    });
    if (rollups.size === 0) {
        if (filesFailed > 0) { throw new Error(`Nothing to upload, but ${filesFailed} session file(s) could not be read.`); }
        return 'No usage in the lookback window — nothing to upload.';
    }
    // The entry payload (including the aggregate-only `practice` rollup of issue #2799) is
    // composed by the shared, Electron-free helper in teamServerUpload.ts, so the desktop
    // sends exactly what the VS Code extension sends.
    const entries = buildDesktopUploadEntries(
        { rollups, workspaceNamesById, machineNamesById, practiceSources },
        settings,
        `desktop-${app.getVersion()}`,
        modelPricing,
    );
    const out = redactingLogger(token);
    const result = await uploader.uploadRollups(canonicalTeamServerUrl(settings.endpointUrl), token, entries, out.log, out.warn);
    if (!result.success) {
        throw new Error(uploadFailureMessage(result.message, isTeamServerUploadToken(token)));
    }
    const failedNote = filesFailed > 0 ? ` (${filesFailed} session file(s) could not be read)` : '';
    return `${result.message}${failedNote}`;
}
