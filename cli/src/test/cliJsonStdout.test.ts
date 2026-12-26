/**
 * `--json` stdout is parsed as one document by the Visual Studio and JetBrains CLI bridges (and
 * promised in docs/cli/README.md), so diagnostics must not land on it. In Node console.debug and
 * console.info write to stdout, and the shared src/ modules log through console.debug when they
 * skip an oversized file. These tests run the built dist/cli.js (`npm test` builds it first)
 * against a fake home holding only a sparse, over-the-cap session file.
 */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { encode } from '@msgpack/msgpack';
import { MAX_SESSION_FILE_BYTES } from '../../../src/utils/safeFileRead';
import { VS_SESSION_DECODE_BUDGET } from '../../../src/visualstudio';

const execFileAsync = promisify(execFile);
const CLI_ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(CLI_ROOT, 'dist', 'cli.js');
const SKIP_MESSAGE = '[processSessionFile] Skipping oversized file';

// Not under os.tmpdir(): the shared safe file reader refuses to read session files there.
const fakeHome = fs.mkdtempSync(path.join(CLI_ROOT, 'out', 'json-stdout-home-'));
after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

// .vscode-server is discovered on every platform. truncate keeps the file sparse.
const oversizedFile = path.join(fakeHome, '.vscode-server', 'data', 'User', 'workspaceStorage', 'hash', 'chatSessions', 'oversized.jsonl');
fs.mkdirSync(path.dirname(oversizedFile), { recursive: true });
fs.closeSync(fs.openSync(oversizedFile, 'w'));
fs.truncateSync(oversizedFile, MAX_SESSION_FILE_BYTES + 1);

/** Only what Node needs, plus the fake home, so a run can never see the machine's real sessions. */
const childEnv = (home: string): NodeJS.ProcessEnv => ({
	HOME: home,
	USERPROFILE: home,
	APPDATA: path.join(home, 'AppData', 'Roaming'),
	LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
	XDG_CONFIG_HOME: path.join(home, '.config'),
	XDG_DATA_HOME: path.join(home, '.local', 'share'),
	...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
	...(process.env.PATH ? { PATH: process.env.PATH } : {}),
});

function runCli(args: string[], home = fakeHome): Promise<{ stdout: string; stderr: string }> {
	return execFileAsync(process.execPath, [CLI_PATH, ...args], { cwd: home, env: childEnv(home), maxBuffer: 64 * 1024 * 1024 });
}

// Every command that takes --json and parses session files.
for (const command of ['all', 'backlog', 'budget', 'chart', 'curation', 'diagnostics', 'efficiency', 'fluency', 'segment', 'skill-suggestions', 'stats', 'usage', 'usage-analysis']) {
	test(`${command} --json leaves stdout parseable when an oversized session file is skipped`, async () => {
		const { stdout, stderr } = await runCli([command, '--json']);
		assert.doesNotThrow(() => JSON.parse(stdout), `stdout is not JSON: ${stdout.slice(0, 200)}`);
		assert.ok(stderr.includes(SKIP_MESSAGE), `the skip should still be reported on stderr, got: ${stderr.slice(0, 200)}`);
	});
}

test('the skip message stays off stdout in human-readable output too', async () => {
	const { stdout, stderr } = await runCli(['usage']);
	assert.ok(!stdout.includes(SKIP_MESSAGE));
	assert.ok(stderr.includes(SKIP_MESSAGE));
});

/**
 * A home with one over-limit and one normal Visual Studio session. Both are found through Visual
 * Studio's chat log, which every platform reads.
 */
function visualStudioHome(): string {
	const home = path.join(fakeHome, 'visual-studio');
	const sessionsDir = path.join(home, 'App', '.vs', 'App', 'copilot-chat', 'abc', 'sessions');
	const logDir = path.join(home, 'AppData', 'Local', 'Temp', 'VSGitHubCopilotLogs');
	for (const dir of [sessionsDir, logDir]) { fs.mkdirSync(dir, { recursive: true }); }
	const overLimit = path.join(sessionsDir, 'over-limit');
	fs.writeFileSync(overLimit, Buffer.concat([Buffer.from([1]), Buffer.alloc(VS_SESSION_DECODE_BUDGET.maxObjects + 1, 0x80)]));
	const normal = path.join(sessionsDir, 'normal');
	const now = new Date().toISOString();
	fs.writeFileSync(normal, Buffer.concat([
		Buffer.from([1]),
		encode({ TimeCreated: now, TimeUpdated: now }),
		encode([0, { Content: [[0, { Content: 'a question about this code' }]], Model: { ModelId: 'gpt-4o' } }]),
		encode([0, { Content: [[0, { Content: 'an answer about that code' }]], Model: [0, { Id: 'gpt-4o' }] }]),
	]));
	fs.writeFileSync(path.join(logDir, 'vs.chat.log'), [overLimit, normal].map(file => `[PersistedCopilotSessionRepository V] Updating session file '${file}'\n`).join(''));
	return home;
}

test('an over-limit Visual Studio session is reported on stderr and leaves JSON and CSV on stdout intact', async () => {
	const home = visualStudioHome();
	const skipped = 'Skipping session file over the decode limits';
	const run = async (...args: string[]) => {
		const { stdout, stderr } = await runCli([...args, '--no-cache'], home);
		assert.ok(stderr.includes(skipped), `${args.join(' ')}: the skip is reported on stderr, got: ${stderr.slice(0, 300)}`);
		return stdout;
	};
	for (const command of ['usage', 'usage-analysis', 'all']) {
		const stdout = await run(command, '--json');
		assert.doesNotThrow(() => JSON.parse(stdout), `${command}: stdout is not JSON: ${stdout.slice(0, 200)}`);
	}
	const report = JSON.parse(await run('cost-by-repo', '--json'));
	assert.ok(report.rows.length > 0, 'the normal session next to it is still reported');
	const csv = await run('cost-by-repo', '--csv', '-');
	assert.ok(csv.startsWith('bucket,repository,'), `only the CSV is on stdout, got: ${csv.slice(0, 200)}`);
	const lines = csv.trimEnd().split('\n');
	assert.ok(lines.length > 1);
	assert.ok(lines.every(line => line.split(',').length === lines[0].split(',').length), lines.join('\n'));
});
