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

test('every setting defaults to on, like the extension settings', () => {
    assert.deepEqual(DEFAULT_DISPLAY_SETTINGS, {
        compactNumbers: true,
        use24HourTime: true,
        hideAutomaticToolCalls: true,
    });
});

test('a file from before the 24-hour and tool-call settings keeps its choice and defaults the rest', () => {
    withTempDir((dir) => {
        const file = path.join(dir, 'display-settings.json');
        fs.writeFileSync(file, JSON.stringify({ compactNumbers: false }));
        assert.deepEqual(readDisplaySettings(file), { compactNumbers: false, use24HourTime: true, hideAutomaticToolCalls: true });
    });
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
        writeDisplaySettings(file, { ...DEFAULT_DISPLAY_SETTINGS, compactNumbers: false });
        assert.deepEqual(readDisplaySettings(file), { ...DEFAULT_DISPLAY_SETTINGS, compactNumbers: false });
        writeDisplaySettings(file, DEFAULT_DISPLAY_SETTINGS);
        assert.deepEqual(readDisplaySettings(file), DEFAULT_DISPLAY_SETTINGS);
        assert.equal(fs.existsSync(`${file}.tmp`), false, 'the temp file is renamed away');
    });
});

test('turning the 24-hour clock and hiding automatic tool calls off survives a restart, each on its own', () => {
    withTempDir((dir) => {
        const file = path.join(dir, 'display-settings.json');
        writeDisplaySettings(file, { ...DEFAULT_DISPLAY_SETTINGS, use24HourTime: false });
        assert.deepEqual(readDisplaySettings(file), { compactNumbers: true, use24HourTime: false, hideAutomaticToolCalls: true });
        writeDisplaySettings(file, { ...readDisplaySettings(file), hideAutomaticToolCalls: false });
        assert.deepEqual(readDisplaySettings(file), { compactNumbers: true, use24HourTime: false, hideAutomaticToolCalls: false });
    });
});

test('normalizeDisplaySettings keeps booleans and defaults anything else', () => {
    assert.deepEqual(normalizeDisplaySettings({ compactNumbers: false }), { ...DEFAULT_DISPLAY_SETTINGS, compactNumbers: false });
    assert.deepEqual(normalizeDisplaySettings({ compactNumbers: 'false' }), DEFAULT_DISPLAY_SETTINGS);
    assert.deepEqual(normalizeDisplaySettings({ use24HourTime: 0, hideAutomaticToolCalls: 'no' }), DEFAULT_DISPLAY_SETTINGS);
    assert.deepEqual(normalizeDisplaySettings({ unknown: false }), DEFAULT_DISPLAY_SETTINGS, 'unknown keys are dropped');
    assert.deepEqual(normalizeDisplaySettings(null), DEFAULT_DISPLAY_SETTINGS);
    assert.deepEqual(normalizeDisplaySettings([]), DEFAULT_DISPLAY_SETTINGS);
});
