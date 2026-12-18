import test from 'node:test';
import * as assert from 'node:assert/strict';
import { createDiagnosticsPayload } from '../diagnosticsView';
import { DIAGNOSTICS_VIEW_KEYS } from '../../../src/diagnosticsViewBuilder';
import { diagnosticsCommand } from '../commands/diagnostics';

test('diagnostics --json payload carries every field of the shared Diagnostics view payload', async () => {
	const payload = await createDiagnosticsPayload([], null, 'report', []) as unknown as Record<string, unknown>;
	for (const key of DIAGNOSTICS_VIEW_KEYS) {
		assert.ok(key in payload, `missing ${key}`);
	}
	assert.ok('diagnosticPaths' in payload);
	// VS Code-only state takes the builder's documented "not available in this host" values.
	assert.equal(payload.backendStorageInfo, null);
	assert.equal(payload.backendConfigured, false);
	assert.equal(payload.quotaEntitlements, null);
	assert.deepEqual(payload.accountBudgets, []);
	assert.ok(Array.isArray(payload.skippedSessionFiles));
	assert.equal(payload.skillCallsByEditor, null);
	assert.deepEqual(payload.detailedSessionFiles, []);
	assert.equal(payload.toolCallStats, null);
});

test('diagnostics --json keeps the usage fields scripts read, though the Diagnostics view no longer does', async () => {
	const payload = await createDiagnosticsPayload([], null, 'report', []) as unknown as Record<string, unknown>;
	for (const key of ['toolCallStats', 'skillCallStats', 'skillCallsByEditor', 'skillDescriptions', 'toolFamilies']) {
		assert.ok(key in payload, `missing ${key}`);
	}
	assert.ok(Array.isArray(payload.toolFamilies) && payload.toolFamilies.length > 0, 'expected the default tool families');
});

test('diagnostics --no-usage is opt-out: usage fields are computed unless it is passed', () => {
	// The Visual Studio host passes --no-usage (it only feeds the Diagnostics view, which does not
	// read the usage fields); scripts that run plain `diagnostics --json` must keep getting them.
	const option = diagnosticsCommand.options.find(o => o.long === '--no-usage');
	assert.ok(option, 'expected a --no-usage option');
	assert.equal(option.negate, true);
	// Commander's convention for a --no-x flag: x is on until the flag is passed.
	assert.notEqual(diagnosticsCommand.getOptionValue('usage'), false);
});
