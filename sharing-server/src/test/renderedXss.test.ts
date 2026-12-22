/**
 * SS-10 (docs/SECURITY-TESTING.md): XSS escaping and CSP coverage on the server-rendered pages.
 *
 * Two layers are checked against real HTTP responses:
 *
 * 1. The Content-Security-Policy header passes the checks a CSP evaluator (e.g. Google's CSP
 *    Evaluator) runs: script-src is nonce-only with no unsafe keywords, wildcards or scheme
 *    sources; object-src and base-uri are locked down; the nonce has at least 128 bits.
 * 2. Every rendered page escapes the GitHub profile fields it shows (login, display name, avatar
 *    URL), which the user controls on GitHub. The seeded values are markup-breaking sentinels: the
 *    full HTML, embedded scripts included, must never contain them unescaped, and the markup must
 *    carry no inline event-handler attributes or `javascript:` URLs (a nonce CSP blocks both, so
 *    their presence would also mean a broken page).
 *
 * Uploaded strings (model, editor, workspace names, fluency tips) are SS-04's sentinel tests.
 * Uses an isolated temporary SQLite database; no network access, no real GitHub.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { closeDb, getDb, upsertUpload, upsertUser, type UserRow } from '../db.js';
import { COOKIE_NAME, encodeSession, makeClaims } from '../session.js';

/** Raw tag breakout: must never appear anywhere in the HTML, scripts included. */
const TAG = '<ss10x';
/** Attribute breakout: must never appear in markup outside script bodies. */
const QUOTE_DOUBLE = '"ss10q';
const QUOTE_SINGLE = "'ss10q";
/** Fits in every profile field; closes a script, opens a tag, and leaves both quote styles. */
const PAYLOAD = `</script>${TAG} onerror=alert(1) data-x>${QUOTE_DOUBLE}=1 ${QUOTE_SINGLE}=1`;

const app = createApp();
let dataDir: string;
let viewer: UserRow;
let peer: UserRow;
let admin: UserRow;
const previousDataDir = process.env.LOCAL_DATA_DIR;

function as(user: UserRow | null): RequestInit {
	return user ? { headers: { Cookie: `${COOKIE_NAME}=${encodeSession(makeClaims(user.id))}` } } : {};
}

function hostileUser(githubId: number, tag: string): UserRow {
	return upsertUser(
		githubId,
		`${tag}${PAYLOAD}`,
		`${tag} name ${PAYLOAD}`,
		`https://avatars.githubusercontent.com/u/${githubId}?v=4&x=${encodeURIComponent('"')}${PAYLOAD}`,
	);
}

/** Parse a CSP header into directive -> source list. */
function parseCsp(header: string): Map<string, string[]> {
	const directives = new Map<string, string[]>();
	for (const part of header.split(';')) {
		const [name, ...sources] = part.trim().split(/\s+/);
		if (name) directives.set(name.toLowerCase(), sources);
	}
	return directives;
}

/**
 * The checks a CSP evaluator flags as high severity, applied to this server's policy.
 * Returns the request nonce.
 */
function assertCspPassesEvaluator(res: Response, label: string): string {
	const header = res.headers.get('content-security-policy');
	assert.ok(header, `${label}: missing Content-Security-Policy`);
	const csp = parseCsp(header);

	const scriptSrc = csp.get('script-src');
	assert.ok(scriptSrc && scriptSrc.length > 0, `${label}: script-src must be set explicitly, got ${header}`);
	for (const source of scriptSrc) {
		assert.match(source, /^'nonce-[A-Za-z0-9+/_-]+=*'$/, `${label}: script-src allows ${source}; only the request nonce is allowed`);
	}
	const nonce = /^'nonce-(.+)'$/.exec(scriptSrc[0])![1];
	assert.ok(Buffer.from(nonce, 'base64').length >= 16, `${label}: nonce must carry at least 128 bits, got ${nonce}`);

	const unsafeKeywords = ["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", "'wasm-unsafe-eval'"];
	for (const [name, sources] of csp) {
		for (const source of sources) {
			assert.notEqual(source, '*', `${label}: ${name} allows any origin`);
			assert.ok(!/^(https?|data|blob|filesystem):$/.test(source) || (name === 'img-src' && source === 'data:'),
				`${label}: ${name} allows the whole ${source} scheme`);
			assert.ok(!/^https?:\/\/\*/.test(source), `${label}: ${name} allows a wildcard host ${source}`);
			// Inline style attributes are deliberately allowed (style-src-attr); nothing else may be unsafe.
			if (name !== 'style-src-attr') {
				assert.ok(!unsafeKeywords.includes(source), `${label}: ${name} allows ${source}`);
			}
		}
	}

	assert.deepEqual(csp.get('default-src'), ["'self'"], `${label}: default-src`);
	assert.deepEqual(csp.get('object-src'), ["'none'"], `${label}: object-src`);
	assert.deepEqual(csp.get('base-uri'), ["'none'"], `${label}: base-uri`);
	assert.deepEqual(csp.get('frame-ancestors'), ["'none'"], `${label}: frame-ancestors`);
	assert.deepEqual(csp.get('form-action'), ["'self'"], `${label}: form-action`);
	assert.deepEqual(csp.get('style-src'), ["'self'", `'nonce-${nonce}'`], `${label}: style-src`);
	return nonce;
}

/** The HTML with every <script> body removed, leaving the markup a browser parses as HTML. */
function markupOnly(html: string): string {
	return html.replace(/(<script\b[^>]*>)[\s\S]*?(<\/script\b[^>]*>)/gi, '$1$2');
}

/** No sentinel survives unescaped, and the markup carries no inline handlers or script URLs. */
function assertEscaped(html: string, nonce: string, label: string): void {
	assert.ok(!html.includes(TAG), `${label}: unescaped ${TAG} in the HTML`);
	const opens = html.match(/<script\b/gi)?.length ?? 0;
	const closes = html.match(/<\/script/gi)?.length ?? 0;
	assert.equal(closes, opens, `${label}: a </script> inside a script body ends it early`);

	const markup = markupOnly(html);
	assert.ok(!markup.includes(QUOTE_DOUBLE), `${label}: unescaped " breaks out of an attribute`);
	assert.ok(!markup.includes(QUOTE_SINGLE), `${label}: unescaped ' breaks out of an attribute`);

	// Walks attributes one by one, so escaped text inside a quoted value cannot match.
	const handler = /<[a-z][a-z0-9-]*(?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*?\s+on[a-z]+\s*=/i.exec(markup);
	assert.equal(handler, null, `${label}: inline event handler (blocked by the CSP): ${handler?.[0]}`);
	const scriptUrl = /\b(?:href|src|action|formaction)\s*=\s*["']?\s*javascript:/i.exec(markup);
	assert.equal(scriptUrl, null, `${label}: javascript: URL: ${scriptUrl?.[0]}`);

	for (const tag of html.match(/<(script|style)\b[^>]*>/gi) ?? []) {
		assert.ok(tag.includes(`nonce="${nonce}"`), `${label}: ${tag} lacks the request nonce`);
	}
}

before(() => {
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-rendered-xss-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	viewer = hostileUser(931001, 'ss10-viewer');
	peer = hostileUser(931002, 'ss10-peer');
	admin = hostileUser(931003, 'ss10-admin');
	getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(admin.id);
	const day = new Date().toISOString().slice(0, 10);
	for (const [user, tokens] of [[viewer, 100], [peer, 200], [admin, 300]] as const) {
		upsertUpload(user.id, {
			day, model: 'm', workspaceId: 'w', machineId: 'x',
			inputTokens: tokens, outputTokens: tokens / 2, interactions: 3,
		});
	}
});

after(() => {
	closeDb();
	if (previousDataDir === undefined) delete process.env.LOCAL_DATA_DIR;
	else process.env.LOCAL_DATA_DIR = previousDataDir;
	rmSync(dataDir, { recursive: true, force: true });
});

describe('SS-10: rendered pages escape profile fields under an evaluator-clean CSP', () => {
	// [path, signed-in user, the profile names the page must show (escaped)]
	const pages: Array<[string, () => UserRow | null, () => UserRow[]]> = [
		['/dashboard', () => viewer, () => [viewer]],
		['/team', () => viewer, () => [viewer]],
		['/team?days=7', () => viewer, () => [viewer]],
		['/ai-spend', () => viewer, () => [viewer]],
		['/admin', () => admin, () => [viewer, peer, admin]],
		['/dashboard', () => null, () => []],                                 // sign-in page
		['/auth/github', () => null, () => []],                               // OAuth unset: error page
		[`/auth/github/callback?code=x&state=${encodeURIComponent(PAYLOAD)}`, () => null, () => []],
	];
	for (const [path, user, shown] of pages) {
		const label = `${path.split('?')[0]} (${user() ? 'signed in' : 'signed out'})`;
		test(`${label}: evaluator-clean CSP, every profile field escaped`, async () => {
			const res = await app.request(path, as(user()));
			assert.match(res.headers.get('content-type') ?? '', /text\/html/, `${label}: content type`);
			const nonce = assertCspPassesEvaluator(res, label);
			const html = await res.text();
			assertEscaped(html, nonce, label);
			// Not vacuous: the sentinel reached the page and was rendered as text.
			for (const u of shown()) {
				const tag = u.github_login.slice(0, u.github_login.indexOf('<'));
				assert.ok(html.includes(tag), `${label}: expected ${tag}'s profile in the page`);
			}
			if (shown().length > 0) assert.ok(html.includes('&lt;ss10x'), `${label}: expected the escaped sentinel`);
		});
	}
});

describe('uploaded fluency score', () => {
	test('the dashboard escapes the category icon and name', async () => {
		const score = {
			overallStage: 2, overallLabel: 'AI Explorer', computedAt: new Date().toISOString(),
			categories: [{ category: `cat ${PAYLOAD}`.slice(0, 64), icon: PAYLOAD.slice(0, 64), stage: 2, tips: [] }],
		};
		getDb().prepare('UPDATE users SET fluency_score_json = ? WHERE id = ?').run(JSON.stringify(score), viewer.id);
		try {
			const res = await app.request('/dashboard', as(viewer));
			const nonce = assertCspPassesEvaluator(res, 'fluency');
			const html = await res.text();
			assertEscaped(html, nonce, 'fluency');
			assert.ok(html.includes('<span class="fluency-cat-icon">&lt;/script&gt;'), 'the icon is rendered as text');
		} finally {
			getDb().prepare('UPDATE users SET fluency_score_json = NULL WHERE id = ?').run(viewer.id);
		}
	});
});
