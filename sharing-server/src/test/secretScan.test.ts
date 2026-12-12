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
 * Synthetic sentinels only (built at runtime so this file holds no token-shaped literal);
 * no network beyond an unparseable URL that fetch rejects locally, no production data.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { redactWebhookUrl, sendDigest, type WeeklyDigestPayload } from '../digest.js';

const SERVER_ROOT = join(__dirname, '..', '..');
const REPO_ROOT = join(SERVER_ROOT, '..');

const SECRET_VARS = ['GITHUB_CLIENT_SECRET', 'SESSION_SECRET', 'GITHUB_ORG_CHECK_TOKEN', 'DIGEST_WEBHOOK_URL'];

const SECRET_PATTERNS: Array<[string, RegExp]> = [
	['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/],
	['private key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
	['Azure storage key', /AccountKey=[A-Za-z0-9+/]{40,}={0,2}/],
];

/** A value is a placeholder when it is empty, a variable/command reference or obviously fake. */
function isPlaceholder(value: string): boolean {
	const v = value.replace(/^["']|["']$/g, '');
	return v === '' || v.startsWith('$') || v.startsWith('<') || /your_|example|xxx|changeme|placeholder|\.\.\./i.test(v);
}

/** Every finding in `text`: secret-shaped strings plus literal values assigned to secret vars. */
function findSecrets(text: string): string[] {
	const findings: string[] = [];
	for (const [name, pattern] of SECRET_PATTERNS) {
		if (pattern.test(text)) { findings.push(name); }
	}
	// Webhook URLs: parse each URL and compare the host exactly, then match the path shape.
	for (const m of text.matchAll(/https:\/\/[^\s'"`<>)\]]+/g)) {
		let parsed: URL;
		try { parsed = new URL(m[0]); } catch { continue; }
		if (parsed.hostname === 'hooks.slack.com' && /^\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}/.test(parsed.pathname)) {
			findings.push('Slack webhook URL');
		}
		if (parsed.hostname.endsWith('.webhook.office.com') && /^\/webhookb2\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@/i.test(parsed.pathname)) {
			findings.push('Teams webhook URL');
		}
	}
	const assignment = new RegExp(`^[ \\t>*-]*(${SECRET_VARS.join('|')})[ \\t]*[=:][ \\t]*(\\S*)`, 'gm');
	for (const m of text.matchAll(assignment)) {
		if (!isPlaceholder(m[2])) { findings.push(`literal ${m[1]} value`); }
	}
	return findings;
}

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
