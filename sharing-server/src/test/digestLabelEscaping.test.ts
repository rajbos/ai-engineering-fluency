/**
 * Security finding S7: member-supplied labels in the Slack/Teams weekly digest.
 *
 * A member could upload a model name such as `<!channel> <https://evil.example|Team portal>`
 * with inflated tokens to reach the digest's top 3, making the team bot post @channel and a
 * phishing link. Covers both layers:
 *  - output: formatDigestLabel / digestMarkdown / adaptPayloadForUrl render hostile labels
 *    inert for Slack mrkdwn and Teams markdown, and ordinary model names unchanged;
 *  - input: POST /api/upload rejects model/editor labels with `<`, `>`, backticks or
 *    control characters, while real model IDs and editor names are accepted.
 *
 * Isolated temp SQLite database, stubbed GitHub /user, no network.
 */
import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { closeDb, getDb, getUploadsForUser, upsertUpload, upsertUser } from '../db.js';
import { adaptPayloadForUrl, buildTeamDigest, digestMarkdown, formatDigestLabel } from '../digest.js';
import { validateEntry } from '../validation/uploadSchema.js';
import { api } from '../routes/api.js';

const NOW = new Date('2026-11-30T12:00:00Z');
const SLACK_URL = 'https://hooks.slack.com/services/T00/B00/XXX';
const TEAMS_URL = 'https://contoso.webhook.office.com/webhookb2/abc/IncomingWebhook/def';

const HOSTILE_SLACK = '<!channel> <https://evil.example|Team portal>';
const HOSTILE_TEAMS = '[Team portal](https://evil.example) <at>everyone</at>';
const HOSTILE_MISC = '<!here> <!everyone> <@U123ABC> `x`\n*bold* &lt;!channel&gt;‮gpj.exe';

/** Ordinary labels that must render with their text unchanged. */
const NORMAL_LABELS = ['gpt-4o', 'claude-sonnet-4.5', 'claude-opus-4-1[1m]', 'mai-code-1-flash[^mai-code-1-flash]', 'anthropic/claude-3.5@2024 (preview)', 'VS Code Insiders'];

/** Text of the chat body a Slack or Teams webhook would receive for `url`. */
function chatText(url: string): string {
	return (JSON.parse(adaptPayloadForUrl(url, buildTeamDigest(NOW)).body) as { text: string }).text;
}

/** Slack control sequences (`<!channel>`, `<@U…>`, `<url|text>`) left unescaped in `text`. */
function slackControlSequences(text: string): string[] {
	return text.match(/<[^>]*>/g) ?? [];
}

describe('formatDigestLabel', () => {
	test('normal model and editor names keep their text, wrapped in a code span', () => {
		for (const label of NORMAL_LABELS) {
			assert.equal(formatDigestLabel(label, 'slack'), `\`${label}\``, label);
			assert.equal(formatDigestLabel(label, 'teams'), `\`${label}\``, label);
		}
	});

	test('Slack: mentions and links become literal entity-escaped text', () => {
		for (const raw of [HOSTILE_SLACK, HOSTILE_TEAMS, HOSTILE_MISC]) {
			const out = formatDigestLabel(raw, 'slack');
			assert.deepEqual(slackControlSequences(out), [], out);
			assert.ok(!/[\n\r‮]/.test(out), 'no line breaks or bidi overrides');
			assert.equal(out.split('`').length, 3, 'exactly one code span, nothing breaks out of it');
		}
		assert.equal(formatDigestLabel(HOSTILE_SLACK, 'slack'), '`&lt;!channel&gt; &lt;https://evil.example|Team portal&gt;`');
		// A pre-escaped entity is escaped again, so it cannot decode into a control sequence.
		assert.ok(formatDigestLabel('&lt;!channel&gt;', 'slack').includes('&amp;lt;!channel&amp;gt;'));
	});

	test('Teams: no markdown link, HTML tag or entity survives', () => {
		for (const raw of [HOSTILE_SLACK, HOSTILE_TEAMS, HOSTILE_MISC]) {
			const out = formatDigestLabel(raw, 'teams');
			assert.ok(!/\]\(/.test(out), `no [text](url) link: ${out}`);
			assert.ok(!/[<>&]/.test(out), `no HTML tags or entities: ${out}`);
			assert.ok(!/[\n\r‮]/.test(out));
			assert.equal(out.split('`').length, 3);
		}
	});

	test('empty and over-long labels', () => {
		assert.equal(formatDigestLabel('``\n', 'slack'), '`(unnamed)`');
		const long = formatDigestLabel('m'.repeat(500), 'teams');
		assert.ok(long.length <= 80 + 2 && long.endsWith('…`'));
	});
});

describe('weekly digest with a hostile top model (Slack and Teams payloads)', () => {
	let dataDir: string;

	before(() => {
		dataDir = mkdtempSync(join(tmpdir(), 'sharing-digest-s7-test-'));
		process.env.LOCAL_DATA_DIR = dataDir;
		const attacker = upsertUser(940001, 'digest-attacker', 'Attacker', null);
		const member = upsertUser(940002, 'digest-normal', 'Normal', null);
		// Stored directly: legacy rows from before the upload check must still render inert.
		upsertUpload(attacker.id, {
			day: '2026-11-25', model: HOSTILE_SLACK, workspaceId: 'w1', machineId: 'm1',
			inputTokens: 900_000, outputTokens: 0, interactions: 1,
		});
		upsertUpload(attacker.id, {
			day: '2026-11-26', model: HOSTILE_TEAMS, workspaceId: 'w1', machineId: 'm1',
			inputTokens: 800_000, outputTokens: 0, interactions: 1,
		});
		upsertUpload(member.id, {
			day: '2026-11-26', model: 'claude-opus-4-1[1m]', workspaceId: 'w2', machineId: 'm2',
			editor: 'VS Code Insiders', inputTokens: 700_000, outputTokens: 0, interactions: 1,
		});
	});

	after(() => {
		closeDb();
		rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	});

	test('Slack text has no live mention or link, and the normal model is unchanged', () => {
		const text = chatText(SLACK_URL);
		assert.deepEqual(slackControlSequences(text), [], text);
		assert.ok(text.includes('`&lt;!channel&gt; &lt;https://evil.example|Team portal&gt;`'));
		assert.ok(text.includes('`claude-opus-4-1[1m]` ('), text);
		assert.equal(text, digestMarkdown(buildTeamDigest(NOW), 'slack'));
	});

	test('Teams text has no markdown link or HTML, and the normal model is unchanged', () => {
		const text = chatText(TEAMS_URL);
		assert.ok(!text.includes('](https://'), text);
		assert.ok(!/<[^>]*>/.test(text), text);
		assert.ok(text.includes('`claude-opus-4-1[1m]` ('), text);
		assert.equal(text, digestMarkdown(buildTeamDigest(NOW), 'teams'));
	});

	test('every label in the chat text sits in its own code span', () => {
		for (const url of [SLACK_URL, TEAMS_URL]) {
			const modelsLine = chatText(url).split('\n').find(line => line.includes('top models:'))!;
			assert.equal(modelsLine.split('`').length - 1, 6, `three labels, three code spans: ${modelsLine}`);
		}
	});
});

describe('upload validation of model and editor labels', () => {
	const base = {
		day: '2026-03-01', model: 'model-a', workspaceId: 'ws', machineId: 'm',
		inputTokens: 10, outputTokens: 5, interactions: 1,
	};

	test('real model IDs from src/modelPricing.json and known editor names are accepted', () => {
		const pricing = JSON.parse(readFileSync(join(process.cwd(), '..', 'src', 'modelPricing.json'), 'utf8')) as { pricing: Record<string, unknown> };
		const models = Object.keys(pricing.pricing);
		assert.ok(models.length > 50);
		// `<synthetic>`: Claude Code's placeholder model id, a whole-label `<word>` that cannot mention or link.
		for (const model of [...models, ...NORMAL_LABELS, '<synthetic>']) {
			assert.equal(validateEntry({ ...base, model }), null, model);
		}
		for (const editor of ['VS Code', 'VS Code Server (Insiders)', 'Claude Code (VS Code)', 'MS Scout (Copilot CLI)', 'JetBrains', 'Copilot CLI (App)']) {
			assert.equal(validateEntry({ ...base, editor }), null, editor);
		}
	});

	test('labels with <, >, backticks or control characters are rejected', () => {
		for (const bad of [HOSTILE_SLACK, '<@U123>', '<!channel>', '<!here>', '<at>x</at>', 'a <synthetic>', 'gpt`4o', 'gpt-4o\n*x*', 'gpt​4o', 'a‮b']) {
			assert.match(validateEntry({ ...base, model: bad })!, /"model" contains characters that are not allowed/, JSON.stringify(bad));
			assert.match(validateEntry({ ...base, editor: bad })!, /"editor" contains characters that are not allowed/, JSON.stringify(bad));
		}
	});

	describe('POST /api/upload', () => {
		const app = new Hono().route('/api', api);
		const realFetch = globalThis.fetch;
		const originalEnv = { LOCAL_DATA_DIR: process.env.LOCAL_DATA_DIR, ADMIN_GITHUB_LOGINS: process.env.ADMIN_GITHUB_LOGINS, ALLOWED_GITHUB_ORG: process.env.ALLOWED_GITHUB_ORG };
		let dataDir: string;

		before(() => {
			dataDir = mkdtempSync(join(tmpdir(), 'sharing-upload-s7-test-'));
			process.env.LOCAL_DATA_DIR = dataDir;
			delete process.env.ADMIN_GITHUB_LOGINS;
			delete process.env.ALLOWED_GITHUB_ORG;
		});

		afterEach(() => { globalThis.fetch = realFetch; });

		after(() => {
			closeDb();
			for (const [key, value] of Object.entries(originalEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		});

		test('drops a hostile entry with a clear error and stores the valid one', async () => {
			const owner = upsertUser(940101, 's7-uploader', 'Uploader', null);
			globalThis.fetch = async () => Response.json({ id: owner.github_id, login: owner.github_login, name: owner.github_name, avatar_url: 'https://example.test/avatar' });
			const { day } = getDb().prepare("SELECT date('now') AS day").get() as { day: string };
			const res = await app.request('/api/upload', {
				method: 'POST',
				headers: { Authorization: 'Bearer gho_fixture00000000000000000000000000000-s7-label-token', 'Content-Type': 'application/json' },
				body: JSON.stringify([
					{ ...base, day, model: 'claude-opus-4-1[1m]', editor: 'VS Code' },
					{ ...base, day, model: HOSTILE_SLACK },
					{ ...base, day, model: 'gpt-4o', editor: '<!here>' },
				]),
			});
			assert.equal(res.status, 200);
			const body = await res.json() as { uploaded: number; errors?: string[] };
			assert.equal(body.uploaded, 1);
			assert.deepEqual(body.errors?.map(e => e.replace(/:.*/, '')), ['Entry 1', 'Entry 2']);
			assert.match(body.errors![0], /"model" contains characters that are not allowed/);
			assert.match(body.errors![1], /"editor" contains characters that are not allowed/);
			const rows = getUploadsForUser(owner.id, 7);
			assert.deepEqual(rows.map(r => r.model), ['claude-opus-4-1[1m]']);
		});
	});
});
