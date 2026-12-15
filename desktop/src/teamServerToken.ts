/**
 * At-rest storage of the desktop's Team Server credentials (security check DK-05): the
 * server-issued upload token the user pastes, and the GitHub token from the device-flow
 * sign-in (a legacy fallback, accepted only by servers that still allow GitHub tokens).
 *
 * The token is only ever written encrypted with the OS credential store (Electron
 * `safeStorage`: DPAPI on Windows, Keychain on macOS, the Secret Service/KWallet on Linux).
 * When no real OS encryption is available the token lives in memory for this run only and the
 * user signs in again after a restart: there is no plaintext fallback.
 *
 * Kept free of `electron` imports so it can be unit-tested under plain Node: teamServer.ts
 * passes in `safeStorage` and the file path (under `app.getPath('userData')`).
 */

import * as fs from 'fs';
import * as path from 'path';
import { isTeamServerUploadToken } from '../../src/teamServer/uploadToken';

/** The subset of Electron's `safeStorage` this module uses. */
export interface TokenCipher {
    isEncryptionAvailable(): boolean;
    encryptString(plainText: string): Buffer;
    decryptString(encrypted: Buffer): string;
    /** Linux only in Electron; absent (or not a function) elsewhere. */
    getSelectedStorageBackend?: () => string;
}

/**
 * Whether the cipher gives real OS-backed protection. On Linux without a keyring Electron
 * reports encryption as available but uses the `basic_text` backend, whose key is hard-coded
 * in Chromium: that is obfuscation, not encryption, so it counts as unavailable here.
 */
export function hasOsEncryption(cipher: TokenCipher): boolean {
    try {
        if (!cipher.isEncryptionAvailable()) { return false; }
        if (typeof cipher.getSelectedStorageBackend === 'function') {
            if (cipher.getSelectedStorageBackend() === 'basic_text') { return false; }
        }
        return true;
    } catch {
        return false;
    }
}

export interface TokenStore {
    load(): string | undefined;
    /** Store the token, or clear it (memory and disk) when `undefined`. */
    store(token: string | undefined): void;
    /** Whether a stored token survives a restart (false when OS encryption is unavailable). */
    persists(): boolean;
}

export function createTokenStore(
    filePath: string,
    cipher: TokenCipher,
    warn: (msg: string) => void = (msg) => console.warn(msg),
    what = 'GitHub token',
): TokenStore {
    let inMemory: string | undefined;
    return {
        load() {
            if (inMemory) { return inMemory; }
            try {
                if (!hasOsEncryption(cipher)) { return undefined; }
                // Read-only: a file that cannot be decrypted (another OS user, a reset keyring)
                // is left alone. Signing in again overwrites it, signing out removes it.
                const token = cipher.decryptString(fs.readFileSync(filePath));
                inMemory = token || undefined;
                return inMemory;
            } catch {
                return undefined;
            }
        },
        store(token) {
            inMemory = token || undefined;
            try {
                if (!inMemory) { fs.rmSync(filePath, { force: true }); return; }
                if (!hasOsEncryption(cipher)) {
                    // Never write the token unencrypted. Remove any older copy too, so a stale
                    // token cannot outlive the one the user just signed in with.
                    fs.rmSync(filePath, { force: true });
                    return;
                }
                fs.mkdirSync(path.dirname(filePath), { recursive: true });
                const tmp = `${filePath}.tmp`;
                fs.writeFileSync(tmp, cipher.encryptString(inMemory), { mode: 0o600 });
                fs.renameSync(tmp, filePath);
            } catch (err) {
                // fs errors carry the path and code, never the file's contents.
                warn(`[team-server] could not persist the ${what}: ${err instanceof Error ? err.message : String(err)}`);
            }
        },
        persists() { return hasOsEncryption(cipher); },
    };
}

/**
 * Replace every occurrence of `secret` in `text`. Applied to log lines and status messages that
 * may echo a server response body, so a server or proxy that reflects the Authorization header
 * cannot put the token into the log or onto the screen.
 */
export function redactSecret(text: string, secret: string | undefined): string {
    if (!secret) { return text; }
    return text.split(secret).join('[redacted]');
}

/**
 * Check what the user pasted as an upload token. Surrounding whitespace (a copy from the
 * dashboard) is dropped; anything else that is not exactly an `aef_` token is refused, and the
 * error never repeats the input, so a mis-pasted secret is not echoed back onto the screen.
 */
export function parseUploadTokenInput(raw: unknown): { token: string } | { error: string } {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) { return { error: 'Paste an upload token first.' }; }
    if (!isTeamServerUploadToken(value)) {
        return { error: 'That is not an upload token. Copy the whole token (it starts with aef_) from the Upload tokens card on your team server\'s dashboard.' };
    }
    return { token: value };
}

/**
 * The status message for a failed upload, phrased for the credential that was sent. A server
 * that no longer accepts GitHub tokens says so (see describeTeamServerFailure in the shared
 * upload service); any other 401 means the token was refused.
 */
export function uploadFailureMessage(message: string, usedUploadToken: boolean): string {
    if (message.includes('requires an upload token')) {
        return 'The team server requires an upload token. Create one on the server\'s dashboard (Upload tokens) and paste it under Upload token.';
    }
    if (!message.startsWith('HTTP 401')) { return message; }
    return usedUploadToken
        ? 'The team server rejected the upload token (401). It may have been revoked or have expired: create a new one on the server\'s dashboard and paste it here.'
        : 'The team server rejected the GitHub token (401). Paste an upload token from the server\'s dashboard, or sign in again.';
}
