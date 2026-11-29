import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { HookManager } from '../../src/hookManager';

class TempHookManager extends HookManager {
	constructor(private readonly dir: string, state: Record<string, unknown>) {
		super({
			get: (key: string, fallback?: unknown) => (key in state ? state[key] : fallback),
			update: async (key: string, value: unknown) => { state[key] = value; },
			keys: () => Object.keys(state),
		} as never, () => undefined);
	}
	public override getHooksDirectory(): string { return this.dir; }
}

function withTempDir(fn: (dir: string) => Promise<void>): () => Promise<void> {
	return async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-manager-'));
		try { await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
	};
}

const readConfig = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'fluency-reminders.json'), 'utf8'));

test('installHook writes the Copilot hook format (version 1, camelCase events, bash/powershell)', withTempDir(async (dir) => {
	const manager = new TempHookManager(dir, {});
	await manager.installHook('missing-instructions');
	await manager.installHook('no-context-refs');

	const config = readConfig(dir);
	assert.equal(config.version, 1);
	assert.deepEqual(Object.keys(config.hooks).sort(), ['sessionStart', 'userPromptSubmitted']);
	const entry = config.hooks.sessionStart[0];
	assert.equal(entry.type, 'command');
	assert.match(entry.bash, /missing-instructions\.sh"$/);
	assert.match(entry.powershell, /missing-instructions\.ps1"$/);
	assert.equal(entry.command, undefined, 'deprecated Local `command` key must not be written');
	assert.equal(entry.windows, undefined, 'deprecated Local `windows` key must not be written');
}));

test('migrateConfig rewrites a legacy Local-format file for installed hooks', withTempDir(async (dir) => {
	const manager = new TempHookManager(dir, { installedCopilotHooks: ['no-mcp-config'] });
	fs.writeFileSync(path.join(dir, 'fluency-reminders.json'), JSON.stringify({
		hooks: { SessionStart: [{ type: 'command', command: 'bash x', windows: 'powershell y' }] },
	}));

	await manager.migrateConfig();

	const config = readConfig(dir);
	assert.equal(config.version, 1);
	assert.equal(config.hooks.SessionStart, undefined);
	assert.equal(config.hooks.sessionStart.length, 1);
}));

test('migrateConfig does nothing when no hooks are installed', withTempDir(async (dir) => {
	await new TempHookManager(dir, {}).migrateConfig();
	assert.equal(fs.existsSync(path.join(dir, 'fluency-reminders.json')), false);
}));

test('no-mcp-config emits top-level additionalContext, not hookSpecificOutput', withTempDir(async (dir) => {
	await new TempHookManager(dir, {}).installHook('no-mcp-config');
	for (const file of ['no-mcp-config.sh', 'no-mcp-config.ps1']) {
		const script = fs.readFileSync(path.join(dir, file), 'utf8');
		assert.match(script, /\{"additionalContext":/);
		assert.doesNotMatch(script, /hookSpecificOutput/);
	}
}));
