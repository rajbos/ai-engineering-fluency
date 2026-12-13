/**
 * DA-01: the CLI config (can hold a digest webhook URL) and the CLI session cache are written
 * owner-only on POSIX. Temp home only; mode assertions are skipped on Windows.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getCachePath, saveCache, setCached, writeFileAtomic } from '../cliCache';
import { CLI_CONFIG_VERSION, loadCliConfig, saveCliConfig } from '../config';
import type { SessionData } from '../helpers';

const posixOnly = { skip: process.platform === 'win32' ? 'no POSIX mode bits on Windows' : false };
const WEBHOOK = 'https://hooks.example.test/DA01-SENTINEL-webhook-secret';

function modeOf(p: string): number {
	return fs.statSync(p).mode & 0o777;
}

function withTempHome(t: { after: (fn: () => void) => void }): string {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-private-files-'));
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	t.after(() => {
		process.env.HOME = saved.HOME;
		process.env.USERPROFILE = saved.USERPROFILE;
		fs.rmSync(home, { recursive: true, force: true });
	});
	return home;
}

test('saveCliConfig writes the webhook-bearing config 0o600 in a 0o700 directory', posixOnly, t => {
	const home = withTempHome(t);
	const configPath = path.join(home, 'new-config-dir', 'config.json');
	saveCliConfig({ version: CLI_CONFIG_VERSION, digest: { webhookUrl: WEBHOOK } }, configPath);
	assert.equal(modeOf(configPath), 0o600);
	assert.equal(modeOf(path.dirname(configPath)), 0o700);
	assert.equal(loadCliConfig(configPath).digest?.webhookUrl, WEBHOOK);
});

test('re-saving over a world-readable config narrows it to 0o600', posixOnly, t => {
	const home = withTempHome(t);
	const configPath = path.join(home, 'config.json');
	fs.writeFileSync(configPath, '{}');
	fs.chmodSync(configPath, 0o644);
	saveCliConfig({ version: CLI_CONFIG_VERSION, digest: { webhookUrl: WEBHOOK } }, configPath);
	assert.equal(modeOf(configPath), 0o600);
});

test('writeFileAtomic writes content and leaves no temp file', t => {
	const home = withTempHome(t);
	const target = path.join(home, 'out.json');
	writeFileAtomic(target, '{"a":1}');
	assert.equal(fs.readFileSync(target, 'utf8'), '{"a":1}');
	assert.deepEqual(fs.readdirSync(home), ['out.json']);
});

test('the CLI session cache is saved 0o600 in a 0o700 directory', posixOnly, t => {
	withTempHome(t);
	setCached('/sessions/da01.jsonl', 1, 1, { file: '/sessions/da01.jsonl' } as unknown as SessionData);
	saveCache();
	const cachePath = getCachePath();
	assert.ok(fs.existsSync(cachePath), 'cache was written');
	assert.equal(modeOf(cachePath), 0o600);
	assert.equal(modeOf(path.dirname(cachePath)), 0o700);
});
