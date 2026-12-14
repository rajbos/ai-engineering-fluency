// Unit tests for the desktop Team Server token storage (teamServerToken.ts), security check DK-05.
// Bundled with esbuild and run with `node --test` by `pnpm test` in desktop/; no Electron.
// The OS credential store is replaced by a fake cipher and every file lives in a temp folder:
// the token is a synthetic sentinel, never a real credential.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SharingServerUploadService } from '../../../src/teamServer/sharingServerUploadService';
import { createTokenStore, hasOsEncryption, redactSecret, type TokenCipher } from '../teamServerToken';

const SENTINEL = 'gho_SENTINEL_dk05_not_a_real_token_0123456789';

/** A stand-in for safeStorage: reversible, and its output never contains the plaintext. */
function fakeCipher(opts: { available?: boolean; backend?: string; failDecrypt?: boolean } = {}): TokenCipher & { encrypted: number } {
    const cipher = {
        encrypted: 0,
        isEncryptionAvailable: () => opts.available ?? true,
        encryptString(plain: string): Buffer {
            cipher.encrypted++;
            return Buffer.concat([Buffer.from('ENC1'), Buffer.from(plain, 'utf-8').map(b => b ^ 0x5a)]);
        },
        decryptString(data: Buffer): string {
            if (opts.failDecrypt || data.subarray(0, 4).toString() !== 'ENC1') { throw new Error('Error while decrypting the ciphertext'); }
            return Buffer.from(data.subarray(4).map(b => b ^ 0x5a)).toString('utf-8');
        },
        ...(opts.backend !== undefined ? { getSelectedStorageBackend: () => opts.backend! } : {}),
    };
    return cipher;
}

function tempTokenPath(t: { after: (fn: () => void) => void }): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aief-dk05-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, 'userData', 'team-server-token.bin');
}

/** Every file under the token's folder, so a stray temp file is checked too. */
function filesNear(tokenPath: string): string[] {
    const dir = path.dirname(tokenPath);
    return fs.existsSync(dir) ? fs.readdirSync(dir).map(f => path.join(dir, f)) : [];
}

test('stores the token encrypted and reads it back after a restart', (t) => {
    const file = tempTokenPath(t);
    const cipher = fakeCipher();
    createTokenStore(file, cipher).store(SENTINEL);

    assert.equal(cipher.encrypted, 1);
    assert.deepEqual(filesNear(file), [file], 'no temp file is left behind');
    const onDisk = fs.readFileSync(file);
    assert.ok(!onDisk.includes(Buffer.from(SENTINEL)), 'the plaintext token is not on disk');
    assert.ok(!onDisk.toString('latin1').includes('SENTINEL'), 'no fragment of the token is on disk');

    // A new store is what the app sees after a restart: nothing in memory, only the file.
    assert.equal(createTokenStore(file, fakeCipher()).load(), SENTINEL);
});

test('without OS encryption the token is kept in memory only and never written', (t) => {
    const file = tempTokenPath(t);
    const store = createTokenStore(file, fakeCipher({ available: false }));
    store.store(SENTINEL);

    assert.equal(store.load(), SENTINEL, 'this run stays signed in');
    assert.equal(store.persists(), false);
    assert.deepEqual(filesNear(file), [], 'nothing is written');
    assert.equal(createTokenStore(file, fakeCipher({ available: false })).load(), undefined, 'after a restart the user signs in again');
});

test('the Linux basic_text backend (hard-coded key) counts as no encryption', (t) => {
    assert.equal(hasOsEncryption(fakeCipher({ backend: 'basic_text' })), false);
    assert.equal(hasOsEncryption(fakeCipher({ backend: 'gnome_libsecret' })), true);
    assert.equal(hasOsEncryption(fakeCipher({ backend: 'kwallet6' })), true);
    assert.equal(hasOsEncryption(fakeCipher()), true, 'Windows and macOS expose no backend');

    const file = tempTokenPath(t);
    const store = createTokenStore(file, fakeCipher({ backend: 'basic_text' }));
    store.store(SENTINEL);
    assert.deepEqual(filesNear(file), []);
    assert.equal(store.persists(), false);
});

test('an availability check that throws is treated as no encryption', () => {
    const cipher = { ...fakeCipher(), isEncryptionAvailable: () => { throw new Error('app not ready'); } };
    assert.equal(hasOsEncryption(cipher), false);
});

test('signing in while encryption is unavailable removes an older stored token', (t) => {
    const file = tempTokenPath(t);
    createTokenStore(file, fakeCipher()).store('gho_OLDER_sentinel');
    assert.ok(fs.existsSync(file));

    createTokenStore(file, fakeCipher({ available: false })).store(SENTINEL);
    assert.equal(fs.existsSync(file), false);
});

test('signing out clears memory and removes the file', (t) => {
    const file = tempTokenPath(t);
    const store = createTokenStore(file, fakeCipher());
    store.store(SENTINEL);
    store.store(undefined);

    assert.equal(store.load(), undefined);
    assert.equal(fs.existsSync(file), false);
    assert.equal(createTokenStore(file, fakeCipher()).load(), undefined);
});

test('a missing, corrupt or undecryptable file reads as signed out and is left in place', (t) => {
    const file = tempTokenPath(t);
    assert.equal(createTokenStore(file, fakeCipher()).load(), undefined, 'first run');

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'garbage');
    assert.equal(createTokenStore(file, fakeCipher()).load(), undefined);

    createTokenStore(file, fakeCipher()).store(SENTINEL);
    assert.equal(createTokenStore(file, fakeCipher({ failDecrypt: true })).load(), undefined);
    assert.equal(createTokenStore(file, fakeCipher()).load(), SENTINEL, 'the file was not deleted by the failed read');
});

test('a write failure is logged without the token', (t) => {
    const file = tempTokenPath(t);
    // A directory where the file should be makes the rename fail.
    fs.mkdirSync(file, { recursive: true });
    const warnings: string[] = [];
    const store = createTokenStore(file, fakeCipher(), (msg) => warnings.push(msg));
    store.store(SENTINEL);

    assert.equal(store.load(), SENTINEL, 'the token is still usable for this run');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /could not persist the GitHub token/);
    assert.ok(!warnings[0].includes(SENTINEL));
});

test('redactSecret replaces every occurrence and leaves text without a secret alone', () => {
    assert.equal(redactSecret(`a ${SENTINEL} b ${SENTINEL}`, SENTINEL), 'a [redacted] b [redacted]');
    assert.equal(redactSecret('HTTP 500: oops', SENTINEL), 'HTTP 500: oops');
    assert.equal(redactSecret('unchanged', undefined), 'unchanged');
    assert.equal(redactSecret('unchanged', ''), 'unchanged');
});

test('a server that echoes the Authorization header cannot put the token into the log', async (t) => {
    const realFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = realFetch; });
    globalThis.fetch = (async (_url: unknown, init?: { headers?: Record<string, string> }) =>
        new Response(`bad request, you sent ${init?.headers?.Authorization}`, { status: 500 })) as typeof fetch;

    const lines: string[] = [];
    // The same wrapping teamServer.ts applies to the uploader's log and warn callbacks.
    const log = (msg: string) => lines.push(redactSecret(msg, SENTINEL));
    const uploader = new SharingServerUploadService();
    const entry = { day: '2026-01-01', model: 'm', workspaceId: 'w', machineId: 'x', userId: 'u', datasetId: 'd', inputTokens: 1, outputTokens: 1, interactions: 1 };
    const result = await uploader.uploadRollups('https://team.example.test', SENTINEL, [entry] as never, log, log);
    const shown = redactSecret(result.message, SENTINEL);

    assert.equal(result.success, false);
    assert.ok(lines.length > 0);
    for (const text of [...lines, shown]) {
        assert.ok(!text.includes(SENTINEL), `token leaked into: ${text}`);
    }
    // The shared uploader redacts first ([REDACTED]); this wrapper is the second layer ([redacted]).
    assert.ok(lines.some(l => /\[redacted\]/i.test(l)), 'the echoed header was redacted, not dropped');
});
