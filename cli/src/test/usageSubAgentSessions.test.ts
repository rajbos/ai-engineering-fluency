/**
 * `usage --json` reports `subAgentSessions` per period (it used to be filled only by the VS Code
 * extension, so every other host showed 0). Runs the built dist/cli.js against a fake home holding
 * one Claude Code session that spawned a sub-agent and one that did not.
 */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CLI_ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(CLI_ROOT, 'dist', 'cli.js');

// Not under os.tmpdir(): the shared safe file reader refuses to read session files there.
const fakeHome = fs.mkdtempSync(path.join(CLI_ROOT, 'out', 'subagent-home-'));
after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

function writeSession(id: string, withSubAgent: boolean): void {
	const now = new Date();
	const ts = (offsetSeconds: number) => new Date(now.getTime() - 60_000 + offsetSeconds * 1000).toISOString();
	const base = { sessionId: id, cwd: '/work/demo', isSidechain: false };
	const lines = [
		{ ...base, type: 'user', timestamp: ts(0), message: { role: 'user', content: 'Do the thing' } },
		{
			...base, type: 'assistant', timestamp: ts(5), requestId: `req_${id}`,
			message: {
				id: `msg_${id}`, role: 'assistant', model: 'claude-sonnet-4.5',
				content: withSubAgent
					? [{ type: 'tool_use', id: 'toolu_1', name: 'Task', input: { description: 'Explore', prompt: 'Look around' } }]
					: [{ type: 'text', text: 'Done.' }],
				usage: { input_tokens: 100, output_tokens: 50 },
			},
		},
	];
	const file = path.join(fakeHome, '.claude', 'projects', '-work-demo', `${id}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
}

test('usage --json counts sessions that delegated to sub-agents', async () => {
	writeSession('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
	writeSession('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', false);
	const env: NodeJS.ProcessEnv = {
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
		LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
		XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
		XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
		...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
		...(process.env.PATH ? { PATH: process.env.PATH } : {}),
	};
	const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, 'usage', '--json'], { cwd: fakeHome, env, maxBuffer: 64 * 1024 * 1024 });
	const stats = JSON.parse(stdout);
	assert.equal(stats.last30Days.sessions, 2);
	assert.equal(stats.last30Days.subAgentSessions, 1);
});
