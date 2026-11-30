// Unit tests for the desktop display settings file (displaySettings.ts).
// Bundled with esbuild and run with `node --test` by `pnpm test` in desktop/; no Electron.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    DEFAULT_DISPLAY_SETTINGS,
    normalizeDisplaySettings,
    readDisplaySettings,
    writeDisplaySettings,
} from '../displaySettings';

function withTempDir(run: (dir: string) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aief-display-'));
    try { run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('compact numbers default to on, like the extension setting', () => {
    assert.equal(DEFAULT_DISPLAY_SETTINGS.compactNumbers, true);
});

test('a missing or corrupt file gives the defaults', () => {
    withTempDir((dir) => {
        const file = path.join(dir, 'display-settings.json');
        assert.deepEqual(readDisplaySettings(file), DEFAULT_DISPLAY_SETTINGS);
        fs.writeFileSync(file, '{ not json');
        assert.deepEqual(readDisplaySettings(file), DEFAULT_DISPLAY_SETTINGS);
    });
});

test('turning compact numbers off survives a write and read (an app restart)', () => {
    withTempDir((dir) => {
        const file = path.join(dir, 'nested', 'display-settings.json');
        writeDisplaySettings(file, { compactNumbers: false });
        assert.deepEqual(readDisplaySettings(file), { compactNumbers: false });
        writeDisplaySettings(file, { compactNumbers: true });
        assert.deepEqual(readDisplaySettings(file), { compactNumbers: true });
        assert.equal(fs.existsSync(`${file}.tmp`), false, 'the temp file is renamed away');
    });
});

test('normalizeDisplaySettings keeps booleans and defaults anything else', () => {
    assert.deepEqual(normalizeDisplaySettings({ compactNumbers: false }), { compactNumbers: false });
    assert.deepEqual(normalizeDisplaySettings({ compactNumbers: 'false' }), DEFAULT_DISPLAY_SETTINGS);
    assert.deepEqual(normalizeDisplaySettings(null), DEFAULT_DISPLAY_SETTINGS);
    assert.deepEqual(normalizeDisplaySettings([]), DEFAULT_DISPLAY_SETTINGS);
});
