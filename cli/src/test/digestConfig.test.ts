/**
 * Unit tests for the `digest` block of the CLI config file (cli-config.json) — the
 * weekly digest webhook settings (issue #2804 §4), mirroring the extension settings
 * `aiEngineeringFluency.digest.*`. See cli/src/config.ts.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { loadCliConfig, saveCliConfig, getDigestConfig, updateDigestConfig, CLI_CONFIG_VERSION } from '../config';

function tempConfigPath(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-digest-config-test-'));
	return path.join(dir, 'cli-config.json');
}

test('the digest block round-trips and survives alongside budget and unknown keys', () => {
	const file = tempConfigPath();
	saveCliConfig({
		version: CLI_CONFIG_VERSION,
		budget: { monthlyTokens: 1_000_000 },
		digest: { webhookUrl: 'https://hooks.slack.com/services/T/B/X', dayOfWeek: 1, includeAnomalies: true },
		futureKey: 1,
	}, file);
	const loaded = loadCliConfig(file);
	assert.deepEqual(loaded.digest, { webhookUrl: 'https://hooks.slack.com/services/T/B/X', dayOfWeek: 1, includeAnomalies: true });
	assert.deepEqual(loaded.budget, { monthlyTokens: 1_000_000 });
	assert.equal(loaded.futureKey, 1);
	assert.deepEqual(getDigestConfig(file), loaded.digest);
});

test('invalid digest sections and fields are dropped on load', () => {
	const file = tempConfigPath();
	fs.writeFileSync(file, JSON.stringify({ version: 1, digest: 42 }), 'utf-8');
	assert.equal(loadCliConfig(file).digest, undefined);

	fs.writeFileSync(file, JSON.stringify({
		version: 1,
		digest: { webhookUrl: 5, dayOfWeek: 9, includeAnomalies: 'yes', lastSentPeriod: '2026-11-23', extra: 'kept?' },
	}), 'utf-8');
	// Only the valid field survives; a section with no valid fields is dropped entirely.
	assert.deepEqual(loadCliConfig(file).digest, { lastSentPeriod: '2026-11-23' });

	fs.writeFileSync(file, JSON.stringify({ version: 1, digest: { dayOfWeek: 7 } }), 'utf-8');
	assert.equal(loadCliConfig(file).digest, undefined);
	assert.deepEqual(getDigestConfig(file), {});
});

test('updateDigestConfig merges patches and removes keys on undefined', () => {
	const file = tempConfigPath();
	let digest = updateDigestConfig({ webhookUrl: 'https://example.com/hook', dayOfWeek: 5 }, file);
	assert.deepEqual(digest, { webhookUrl: 'https://example.com/hook', dayOfWeek: 5 });

	digest = updateDigestConfig({ includeAnomalies: false, lastSentPeriod: '2026-11-23' }, file);
	assert.deepEqual(digest, { webhookUrl: 'https://example.com/hook', dayOfWeek: 5, includeAnomalies: false, lastSentPeriod: '2026-11-23' });

	// Clearing the last key removes the whole digest section, like the budget block.
	digest = updateDigestConfig({ webhookUrl: undefined, dayOfWeek: undefined, includeAnomalies: undefined, lastSentPeriod: undefined }, file);
	assert.deepEqual(digest, {});
	assert.equal(loadCliConfig(file).digest, undefined);
});
