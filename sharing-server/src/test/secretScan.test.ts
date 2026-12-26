/**
 * SS-16 (docs/SECURITY-TESTING.md): secrets — the OAuth client secret, SESSION_SECRET,
 * GITHUB_ORG_CHECK_TOKEN, the digest webhook URL, the database — must not leak through
 * config docs, the image or the logs.
 *
 *  - Config docs and infra files carry placeholders only: no GitHub tokens, Slack/Teams
 *    webhook URLs with real-looking ids, private keys, storage keys, or a literal value
 *    assigned to a secret variable.
 *  - The image: the Dockerfile bakes no secret ENV/ARG, .dockerignore keeps .env and
 *    database files out of the build context, and the shipped bundle (dist/, the only
 *    repo content in the runtime image) has no secret-shaped strings.
 *  - Logs: no console.* call in server source interpolates a secret-holding variable, and
 *    a failed digest delivery never records or logs the webhook URL.
 *
 *  - The published image (weekly, sharing-server-image-scan.yml): scripts/secret-scan.cjs
 *    walks the exported filesystem and the image config/history; tested here on a fake rootfs.
 *
 * Synthetic sentinels only (built at runtime so this file holds no token-shaped literal);
 * no network beyond an unparseable URL that fetch rejects locally, no production data.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { redactWebhookUrl, sendDigest, type WeeklyDigestPayload } from '../digest.js';
import { findSecrets, scanRootfs, scanImageMetadata } from '../../scripts/secret-scan.cjs';

const SERVER_ROOT = join(__dirname, '..', '..');
const REPO_ROOT = join(SERVER_ROOT, '..');

function filesIn(dir: string, keep: (name: string) => boolean): string[] {
	if (!existsSync(dir)) { return []; }
	return readdirSync(dir).flatMap((name) => {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) { return name.startsWith('.') ? [] : filesIn(full, keep); }
		return keep(name) ? [full] : [];
	});
}

describe('SS-16 secret scan: scanner self-check', () => {
	test('flags synthetic sentinels of every kind', () => {
		const sentinels = [
			'gh' + 'p_' + 'A'.repeat(36),
			'github' + '_pat_' + 'B'.repeat(60),
			'https://hooks.slack.com/services/T' + 'ABCDEFGH1' + '/B' + 'ABCDEFGH2' + '/' + 'c'.repeat(24),
			'https://contoso.webhook.office.com/webhookb2/' + '12345678-1234-1234-1234-123456789abc' + '@tenant/IncomingWebhook/x',
			'-----BEGIN ' + 'PRIVATE KEY-----',
			'GITHUB_CLIENT_SECRET=' + 'd'.repeat(40),
			'- SESSION_SECRET=' + 'e'.repeat(64),
		];
		for (const s of sentinels) {
			assert.ok(findSecrets(s).length > 0, `scanner missed a sentinel of length ${s.length}`);
		}
	});

	test('flags legacy and stateless (ghs_<APPID>_<JWT>) GitHub installation tokens', () => {
		// The app id is followed by `_`, so a pattern limited to letters and digits stops there.
		const stateless = 'gh' + 's_123456_' + 'eyJ' + 'a'.repeat(33) + '.' + 'eyJ' + 'b-_'.repeat(43) + '.' + 'c-_D'.repeat(85) + 'e';
		const legacy = 'gh' + 's_' + 'A1'.repeat(18);
		for (const token of [legacy, stateless]) {
			for (const text of [token, `const t = "${token}";`, `GH_TOKEN=${token}\n`]) {
				assert.deepEqual(findSecrets(text), ['GitHub token'], `scanner missed a token of length ${token.length}`);
			}
		}
	});

	test('does not flag short or merely token-prefixed text', () => {
		for (const ok of ['gh' + 's_123456_short.value-x', 'the gh' + 'p_, gh' + 'o_ and gh' + 's_ prefixes', 'high' + 's_' + 'a'.repeat(40)]) {
			assert.deepEqual(findSecrets(ok), [], ok);
		}
	});

	test('accepts the placeholders the docs use', () => {
		for (const ok of [
			'GITHUB_CLIENT_SECRET=your_github_client_secret_here',
			'SESSION_SECRET=',
			'- GITHUB_CLIENT_SECRET=${GITHUB_CLIENT_SECRET:?Missing GITHUB_CLIENT_SECRET}',
			'# Example: DIGEST_WEBHOOK_URL=https://hooks.slack.com/services/T00/B00/XXXX',
		]) {
			assert.deepEqual(findSecrets(ok), [], ok);
		}
	});
});

describe('SS-16 secret scan: config docs and infra', () => {
	const files = [
		...['.env.example', 'docker-compose.yml', 'Dockerfile', 'README.md', 'CHANGELOG.md', 'AGENTS.md']
			.map((f) => join(SERVER_ROOT, f)),
		...filesIn(join(SERVER_ROOT, 'infra'), (n) => /\.(tf|tfvars|md|json|ya?ml)$/.test(n) && !n.endsWith('.tfstate')),
		...filesIn(join(REPO_ROOT, 'docs', 'sharing-server'), (n) => n.endsWith('.md')),
		join(REPO_ROOT, 'docs', 'features', 'WEEKLY-DIGEST.md'),
	].filter((f) => existsSync(f));

	test('the scan covers the server config docs', () => {
		assert.ok(files.some((f) => f.endsWith('.env.example')), '.env.example not found');
		assert.ok(files.some((f) => f.endsWith('main.tf')), 'infra/main.tf not found');
	});

	for (const file of files) {
		test(`no secrets in ${relative(REPO_ROOT, file).replace(/\\/g, '/')}`, () => {
			assert.deepEqual(findSecrets(readFileSync(file, 'utf-8')), []);
		});
	}
});

describe('SS-16 secret scan: image', () => {
	test('the Dockerfile bakes no secret into ENV or ARG', () => {
		const dockerfile = readFileSync(join(SERVER_ROOT, 'Dockerfile'), 'utf-8');
		const baked = dockerfile.split('\n').filter((l) => /^\s*(ENV|ARG)\b/.test(l) || /^\s+[A-Z_]+=/.test(l))
			.filter((l) => /SECRET|TOKEN|PASSWORD|WEBHOOK|CLIENT_ID/.test(l));
		assert.deepEqual(baked, []);
	});

	test('.dockerignore keeps local secrets and databases out of the build context', () => {
		const ignored = readFileSync(join(SERVER_ROOT, '.dockerignore'), 'utf-8')
			.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
		for (const entry of ['.env', '.env.*', '*.db', 'data/']) {
			assert.ok(ignored.includes(entry), `.dockerignore is missing ${entry}`);
		}
	});

	test('the shipped bundle (dist/) has no secret-shaped strings', (t) => {
		const dist = filesIn(join(SERVER_ROOT, 'dist'), (n) => /\.(js|map|json|html|css)$/.test(n));
		if (dist.length === 0) { t.skip('dist/ not built; run pnpm run build first'); return; }
		for (const file of dist) {
			assert.deepEqual(findSecrets(readFileSync(file, 'utf-8')), [], relative(SERVER_ROOT, file));
		}
	});
});

describe('SS-16 secret scan: logs', () => {
	/** Names that hold a credential at runtime; interpolating one into a log leaks it. */
	const SECRET_IDENTIFIER = /\b(?:accessToken|userToken|checkToken|token|clientSecret|GITHUB_CLIENT_SECRET|sessionSecret|secret|webhookUrl|rawUrl|url|password)\b|process\.env\.[A-Z_]*(?:SECRET|TOKEN|WEBHOOK|PASSWORD)/;

	function consoleCalls(source: string): string[] {
		const calls: string[] = [];
		for (const m of source.matchAll(/console\.(?:log|info|warn|error|debug)\(/g)) {
			let depth = 0;
			let i = m.index! + m[0].length - 1;
			for (; i < source.length; i++) {
				if (source[i] === '(') { depth++; }
				else if (source[i] === ')' && --depth === 0) { break; }
			}
			calls.push(source.slice(m.index, i + 1));
		}
		return calls;
	}

	/** The code (not the string text) a console call evaluates: ${...} parts and bare arguments. */
	function evaluatedCode(call: string): string {
		const interpolations = [...call.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]);
		const withoutStrings = call.replace(/`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, '""');
		return [...interpolations.map((s) => s.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, '""')), withoutStrings].join(' ');
	}

	test('no console call in server source interpolates a secret-holding variable', () => {
		const sources = filesIn(join(SERVER_ROOT, 'src'), (n) => n.endsWith('.ts'))
			.filter((f) => !/[\\/]test[\\/]/.test(f));
		assert.ok(sources.length > 10, 'server sources not found');
		const leaks: string[] = [];
		for (const file of sources) {
			for (const call of consoleCalls(readFileSync(file, 'utf-8'))) {
				if (SECRET_IDENTIFIER.test(evaluatedCode(call))) {
					leaks.push(`${relative(SERVER_ROOT, file)}: ${call.slice(0, 120)}`);
				}
			}
		}
		assert.deepEqual(leaks, []);
	});

	test('the log check catches an interpolated secret', () => {
		const sample = 'console.error(`[auth] failed with ${checkToken}`);';
		assert.ok(SECRET_IDENTIFIER.test(evaluatedCode(consoleCalls(sample)[0])));
		const safe = "console.log(`using ${usingServerToken ? 'GITHUB_ORG_CHECK_TOKEN' : 'own token'}`);";
		assert.ok(!SECRET_IDENTIFIER.test(evaluatedCode(consoleCalls(safe)[0])));
	});

	test('redactWebhookUrl strips the configured URL and any other URL', () => {
		const url = 'https://hooks.slack.com/services/T0/B0/SS16-SENTINEL';
		assert.equal(redactWebhookUrl(`Failed to parse URL from ${url}`, url), 'Failed to parse URL from <DIGEST_WEBHOOK_URL>');
		assert.ok(!redactWebhookUrl('connect to http://other.example/SS16-SENTINEL failed', url).includes('SS16-SENTINEL'));
	});

	test('a failed digest delivery never carries the webhook URL in its error', async () => {
		// An unparseable host makes Node's fetch reject locally with the URL in its message.
		const url = 'https://hooks slack.invalid/services/T0/B0/SS16-SENTINEL';
		const result = await sendDigest(url, {} as WeeklyDigestPayload, { backoffMs: [0, 0] });
		assert.equal(result.ok, false);
		assert.ok(result.error, 'expected an error message');
		assert.ok(!result.error.includes('SS16-SENTINEL'), `webhook URL leaked: ${result.error}`);
	});
});

describe('SS-16 secret scan: published image (scripts/secret-scan.cjs)', () => {
	const GH_TOKEN = 'gh' + 'p_' + 'F'.repeat(36);
	let root: string;
	let work: string;

	function put(rel: string, content: string): void {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}

	function cleanImage(): void {
		root = mkdtempSync(join(tmpdir(), 'ss16-rootfs-'));
		put('app/dist/server.js', 'console.log("listening");');
		put('app/dist/images/icon.png', '\u0000PNG binary');
		put('etc/ssl/certs/ca.pem', '-----BEGIN CERTIFICATE-----');
		put('usr/local/lib/node_modules/npm/docs/config.md', `token example ${GH_TOKEN}`);
		put('data/.keep', '');
	}

	test('a clean image has no findings, and base-image files are name-checked only', () => {
		cleanImage();
		try {
			const { findings, files } = scanRootfs(root);
			assert.deepEqual(findings, []);
			assert.equal(files, 5);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test('flags secret content in /app and secret or database files anywhere', () => {
		cleanImage();
		try {
			put('app/dist/server.js', `const t = "${GH_TOKEN}";`);
			put('app/.env', 'SESSION_SECRET=');
			put('data/sharing.db', 'SQLite format 3');
			put('usr/share/backup/sharing.sqlite-wal', '');
			put('root/.git-credentials', '');
			put('home/node/.ssh/id_ed25519', '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----');
			const found = scanRootfs(root).findings.map((f) => `${f.file}: ${f.finding}`).sort();
			assert.deepEqual(found, [
				'app/.env: .env file',
				'app/dist/server.js: GitHub token',
				'data/sharing.db: database file',
				'home/node/.ssh/id_ed25519: SSH private key',
				'home/node/.ssh/id_ed25519: private key',
				'root/.git-credentials: git credentials',
				'usr/share/backup/sharing.sqlite-wal: database file',
			]);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test('does not follow symlinks out of the image', (t) => {
		cleanImage();
		const outside = mkdtempSync(join(tmpdir(), 'ss16-outside-'));
		try {
			writeFileSync(join(outside, 'leak.txt'), GH_TOKEN);
			try { symlinkSync(outside, join(root, 'app', 'link'), 'junction'); } catch { t.skip('symlinks not permitted here'); return; }
			assert.deepEqual(scanRootfs(root).findings, []);
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test('image config and history must not set a secret variable', () => {
		work = mkdtempSync(join(tmpdir(), 'ss16-meta-'));
		try {
			const config = join(work, 'image-config.json');
			writeFileSync(config, JSON.stringify([{ Config: { Env: ['NODE_ENV=production', 'DEPLOY_SHA=abc'] } }], null, 2));
			assert.deepEqual(scanImageMetadata(config), []);
			const history = join(work, 'image-history.txt');
			writeFileSync(history, 'ENV NODE_ENV=production SESSION_SECRET=\n');
			assert.deepEqual(scanImageMetadata(history).map((f) => f.finding), ['image sets SESSION_SECRET']);
		} finally { rmSync(work, { recursive: true, force: true }); }
	});

	test('the CLI exits 1 on a finding, never prints the secret, and 0 when clean', () => {
		cleanImage();
		const script = join(SERVER_ROOT, 'scripts', 'secret-scan.cjs');
		const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
		try {
			const clean = spawnSync(process.execPath, [script, root], { encoding: 'utf-8', env });
			assert.equal(clean.status, 0, clean.stdout + clean.stderr);
			put('app/dist/server.js', `const t = "${GH_TOKEN}";`);
			const dirty = spawnSync(process.execPath, [script, root], { encoding: 'utf-8', env });
			assert.equal(dirty.status, 1);
			assert.match(dirty.stdout, /app\/dist\/server\.js.*GitHub token/);
			assert.ok(!dirty.stdout.includes(GH_TOKEN) && !dirty.stderr.includes(GH_TOKEN), 'the secret value was printed');
			assert.equal(spawnSync(process.execPath, [script, join(root, 'missing')], { env }).status, 2);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
});
