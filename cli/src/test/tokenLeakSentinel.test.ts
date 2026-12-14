/**
 * CL-02 (docs/SECURITY-TESTING.md): the CLI's credentials never reach its stdout, stderr or
 * the files it writes.
 *
 * Runs the built dist/cli.js (`npm test` builds it first) against a fake home, with synthetic
 * sentinel tokens: `serve --token`, and `segment` in API mode against a loopback stub that
 * reflects the Authorization header into error and non-JSON bodies. No real credential,
 * session data or network is used. The `memory-files --server` token path is covered in the
 * shared src/test/tokenLeakSentinel.test.ts.
 */
import test, { after, before } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

const CLI_ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(CLI_ROOT, 'dist', 'cli.js');
// Built at runtime so no token-shaped literal sits in the source.
const SENTINEL = ['aef', 'SENTINEL', 'cl02', 'cli'.repeat(8)].join('_');

// Not under os.tmpdir(), like cliJsonStdout.test.ts: the shared safe file reader refuses it.
const fakeHome = fs.mkdtempSync(path.join(CLI_ROOT, 'out', 'token-leak-home-'));
let reflector: http.Server;
let reflectorUrl = '';
const seenAuth: string[] = [];

before(async () => {
	reflector = http.createServer((req, res) => {
		const auth = req.headers.authorization ?? '';
		seenAuth.push(auth);
		// /ok/* answers 200 with a body that is not JSON; everything else is an error.
		res.writeHead(req.url?.startsWith('/ok/') ? 200 : 403, { 'Content-Type': 'text/plain' });
		res.end(`${auth} rejected ${auth}`);
	});
	await new Promise<void>(resolve => reflector.listen(0, '127.0.0.1', resolve));
	reflectorUrl = `http://127.0.0.1:${(reflector.address() as { port: number }).port}`;
});

after(() => {
	reflector?.close();
	fs.rmSync(fakeHome, { recursive: true, force: true });
});

function childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return {
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
		LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
		XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
		XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
		...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
		...(process.env.PATH ? { PATH: process.env.PATH } : {}),
		...extra,
	};
}

/** Every file the CLI wrote under the fake home, concatenated. */
function writtenFiles(dir = fakeHome): string {
	let out = '';
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		out += entry.isDirectory() ? writtenFiles(full) : `${fs.readFileSync(full, 'utf8')}\n`;
	}
	return out;
}

function assertNoSentinel(text: string, label: string): void {
	assert.ok(!text.includes(SENTINEL), `${label}: the token reached the output:\n${text}`);
	const secretPart = SENTINEL.slice('aef_'.length);
	for (let i = 0; i + 8 <= secretPart.length; i++) {
		assert.ok(!text.includes(secretPart.slice(i, i + 8)), `${label}: a token fragment reached the output:\n${text}`);
	}
}

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise(resolve => {
		const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd: fakeHome, env });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', d => { stdout += d; });
		child.stderr.on('data', d => { stderr += d; });
		child.on('close', code => resolve({ code, stdout, stderr }));
	});
}

test('serve --token does not print the token it was given, and the token still works', async () => {
	const child = spawn(process.execPath, [CLI_PATH, 'serve', '--port', '0', '--token', SENTINEL, '--watch-interval', '0'], { cwd: fakeHome, env: childEnv() });
	let stdout = '';
	let stderr = '';
	child.stderr.on('data', d => { stderr += d; });
	try {
		const url = await new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`serve did not start: ${stdout}${stderr}`)), 30_000);
			child.stdout.on('data', d => {
				stdout += d;
				const match = /http:\/\/127\.0\.0\.1:\d+/.exec(stdout);
				// Wait for the line after the URL, so the whole banner has been written.
				if (match && /Endpoints|GET \/health/.test(stdout)) { clearTimeout(timer); resolve(match[0]); }
			});
			child.on('exit', code => reject(new Error(`serve exited with ${code}: ${stderr}`)));
		});
		const ok = await fetch(`${url}/health`, { headers: { Authorization: `Bearer ${SENTINEL}` } });
		assert.equal(ok.status, 200, 'the --token value is the one the server accepts');
		await ok.body?.cancel();
		const denied = await fetch(`${url}/health`, { headers: { Authorization: 'Bearer wrong' } });
		assertNoSentinel(await denied.text(), 'a 401 body');
	} finally {
		child.kill();
	}
	assertNoSentinel(`${stdout}\n${stderr}`, 'serve output');
	assertNoSentinel(writtenFiles(), 'files under the home');
});

for (const [name, apiPath] of [['an error response', ''], ['a 200 body that is not JSON', '/ok']] as const) {
	for (const json of [false, true]) {
		test(`segment${json ? ' --json' : ''} in API mode keeps the token out of its output on ${name}`, async () => {
			seenAuth.length = 0;
			const env = childEnv({
				AI_ENGINEERING_FLUENCY_API_URL: `${reflectorUrl}${apiPath}`,
				AI_ENGINEERING_FLUENCY_API_TOKEN: SENTINEL,
			});
			const run = await runCli(json ? ['segment', '--json'] : ['segment'], env);
			assert.ok(seenAuth.includes(`Bearer ${SENTINEL}`), 'the stub received the token');
			assert.equal(run.code, 0, run.stderr);
			assertNoSentinel(`${run.stdout}\n${run.stderr}`, 'segment output');
			assertNoSentinel(writtenFiles(), 'files under the home');
		});
	}
}
