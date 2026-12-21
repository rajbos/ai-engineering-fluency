import test from 'node:test';
import * as assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { summarizeRuns, type DreamingInsights, type DreamingRepositoryInsight } from '../../../src/copilotDreams';
import { setFormatLocale } from '../../src/webview/shared/formatUtils';
import { initializeWebviewLocalization } from '../../src/webview/shared/localization';
import {
	buildCopilotDreamingSectionHtml,
	dreamingHeadline,
	dreamingMessageForClick,
	handleCopilotDreamingMessage,
	resetCopilotDreamingForTest,
	sanitizeDreamingState,
	wireCopilotDreaming,
	type DreamingMessage,
} from '../../src/webview/usage/dreaming';

setFormatLocale('en-US');
initializeWebviewLocalization({});

function repo(slug: string, overrides: Partial<DreamingRepositoryInsight> = {}): DreamingRepositoryInsight {
	return { ...summarizeRuns([]), slug, owner: slug.split('/')[0], ...overrides };
}

const FAILING = repo('octo/failing', {
	status: 'all-failed', runCount: 8, failedCount: 8, failedStreak: 8, firstRunAt: '2026-11-28T03:00:00Z',
	failureReason: 'Model <X> is not available to this account.', types: ['repository_customization'], cadenceDays: 7,
	lastRun: { createdAt: '2026-12-19T03:00:00Z', executionStatus: 'failed' },
});

function insights(overrides: Partial<DreamingInsights> = {}): DreamingInsights {
	return {
		checkedAt: '2026-12-21T09:00:00Z',
		account: 'octocat',
		scope: 'all',
		memory: { enabled: true, userEnabled: true, httpStatus: 200 },
		personal: { ...summarizeRuns([]), status: 'healthy', runCount: 3, memoryCounts: { added: 2, updated: 1, deleted: 0 } },
		repoPermission: 'granted',
		repositories: [
			FAILING,
			repo('sso-org/repo', { status: 'sso', ssoOrg: 'sso-org', httpStatus: 403 }),
			repo('octo/hidden', { status: 'not-found', httpStatus: 404 }),
			repo('beta/idle', { status: 'no-runs' }),
			repo('octo/good', { status: 'healthy', runCount: 2, pullRequests: [{ url: 'https://github.com/octo/good/pull/5', number: 5, title: 'Refresh guidance' }] }),
		],
		failureGroups: [{ reason: 'Model <X> is not available to this account.', scopes: ['octo/failing', 'beta/other', ''], runCount: 10 }],
		organizations: ['beta', 'octo', 'sso-org'],
		truncated: false,
		...overrides,
	};
}

function render(): Document {
	return new JSDOM(`<body>${buildCopilotDreamingSectionHtml()}</body>`).window.document;
}

test('dreaming section: hidden until the host answers, so other hosts show no dead buttons', () => {
	resetCopilotDreamingForTest({}, '', false);
	assert.equal(render().getElementById('section-copilot-dreaming')?.getAttribute('style'), 'display:none');
	resetCopilotDreamingForTest();
	assert.equal(render().getElementById('section-copilot-dreaming')?.getAttribute('style'), null);
});

test('dreaming section: before any check, three buttons and no data', () => {
	resetCopilotDreamingForTest();
	const doc = render();
	const buttons = Array.from(doc.querySelectorAll('.dreaming-check-btn'));
	assert.deepEqual(buttons.map(b => [b.getAttribute('data-scope'), b.textContent]), [
		['personal', 'Check my Dreaming'], ['workspace', 'Check this repository'], ['all', 'Check all my repositories'],
	]);
	assert.match(doc.body.textContent ?? '', /Nothing is fetched until you click a button/);
	assert.equal(doc.querySelector('.dreaming-scope'), null);
});

test('dreaming section: one-line status, worst first, grouped by organization', () => {
	resetCopilotDreamingForTest({ result: insights() });
	const doc = render();
	const headline = doc.querySelector('[data-owner="octo"] .dreaming-headline')?.textContent;
	assert.equal(headline, 'All 8 runs since Nov 28, 2026 failed: Model <X> is not available to this account.');
	assert.ok(!doc.body.innerHTML.includes('<X>'), 'the reason is escaped');
	assert.deepEqual(Array.from(doc.querySelectorAll('.dreaming-org')).map(o => o.getAttribute('data-org')), ['octo', 'sso-org', 'beta']);
	assert.match(doc.querySelector('.dreaming-org[data-org="octo"]')?.textContent ?? '', /octo · 3 repositories/);
	assert.match(doc.querySelector('.dreaming-org[data-org="beta"]')?.textContent ?? '', /beta · 1 repository\b/);
	assert.match(doc.body.textContent ?? '', /Run types: repository_customization · Last run Dec 19, 2026 \(failed\) · Runs weekly/);
	assert.match(doc.querySelector('.dreaming-last-checked')?.textContent ?? '', /Last checked Dec 21, 2026 .* for octocat\./);
	assert.match(doc.querySelector('.dreaming-memory')?.textContent ?? '', /Copilot Memory is on/);
});

test('dreaming section: access problems become actions, never the SSO request URL', () => {
	resetCopilotDreamingForTest({ result: insights() });
	const doc = render();
	const links = Array.from(doc.querySelectorAll('a')).map(a => [a.textContent, a.getAttribute('href')]);
	assert.ok(links.some(([text, href]) => text === 'Authorize SSO for sso-org' && href === 'https://github.com/orgs/sso-org/sso'));
	assert.ok(links.some(([text, href]) => text === 'How to set up Copilot Dreaming' && href?.startsWith('https://docs.github.com/')));
	assert.ok(links.some(([text, href]) => text === '#5 Refresh guidance' && href === 'https://github.com/octo/good/pull/5'));
	assert.ok(!doc.body.innerHTML.includes('authorization_request'));
	assert.match(doc.querySelector('[data-owner="octo"][data-status="not-found"]')?.textContent ?? '', /Not visible to this sign-in \(404\)/);
});

test('dreaming section: failure reasons are grouped once with where they happened', () => {
	resetCopilotDreamingForTest({ result: insights() });
	const groups = render().querySelectorAll('.dreaming-failure-groups li');
	assert.equal(groups.length, 1);
	assert.match(groups[0].textContent ?? '', /10 failed runs in octo\/failing, beta\/other, your personal runs/);
});

test('dreaming section: the organization filter narrows the list', () => {
	resetCopilotDreamingForTest({ result: insights() }, 'beta');
	const doc = render();
	assert.equal((doc.getElementById('copilot-dreaming-org-filter') as HTMLSelectElement | null)?.value, 'beta');
	assert.deepEqual(Array.from(doc.querySelectorAll('[data-owner]')).map(r => r.getAttribute('data-owner')), ['beta']);
});

test('dreaming section: declined permission and running state', () => {
	resetCopilotDreamingForTest({ running: 'all', result: insights({ repoPermission: 'declined', repositories: [], organizations: [] }) });
	const doc = render();
	assert.match(doc.querySelector('.dreaming-repo-note')?.textContent ?? '', /repo permission, which was not granted/);
	const buttons = Array.from(doc.querySelectorAll<HTMLButtonElement>('.dreaming-check-btn'));
	assert.ok(buttons.every(b => b.disabled));
	assert.equal(buttons.find(b => b.getAttribute('data-scope') === 'all')?.textContent, 'Checking…');
	assert.equal(doc.querySelector('.dreaming-check-now'), null);
});

test('dreaming section: headlines for the other statuses', () => {
	const base = summarizeRuns([]);
	assert.equal(dreamingHeadline({ ...base, status: 'latest-failed', failedStreak: 2, runCount: 5, failingSince: '2026-12-01T00:00:00Z', failureReason: 'r' }), 'The last 2 of 5 runs failed, since Dec 1, 2026: r');
	assert.equal(dreamingHeadline({ ...base, status: 'some-failed', failedCount: 1, runCount: 4 }), '1 of 4 runs failed; the latest succeeded');
	assert.equal(dreamingHeadline({ ...base, status: 'no-access' }), 'GitHub refused the Dreaming runs for this repository (422).');
	assert.equal(dreamingHeadline({ ...base, status: 'error', httpStatus: 500, message: 'boom' }), 'Could not be checked (HTTP 500): boom');
	assert.equal(dreamingHeadline({ ...base, status: 'not-found' }, true), 'The Dreaming route is not enabled for this sign-in (404).');
	assert.equal(dreamingHeadline({ ...base, status: 'no-runs' }, true), 'No personal Dreaming runs yet.');
});

test('dreaming section: sanitizing drops unsafe links, bad organizations and unknown values', () => {
	const state = sanitizeDreamingState({
		running: 'everything',
		notice: 'hacked',
		result: {
			...insights(),
			repositories: [{ ...FAILING, ssoOrg: 'x"><script>', pullRequests: [{ url: 'javascript:alert(1)' }, { url: 'https://github.com/o/r/pull/1', number: 1 }], status: 'bogus' }],
		},
	});
	assert.equal(state.running, undefined);
	assert.equal(state.notice, undefined);
	const sanitizedRepo = state.result?.repositories[0];
	assert.equal(sanitizedRepo?.ssoOrg, undefined);
	assert.equal(sanitizedRepo?.status, 'error');
	assert.deepEqual(sanitizedRepo?.pullRequests.map(p => p.url), ['https://github.com/o/r/pull/1']);
	assert.deepEqual(state.result?.organizations, ['octo']);
	assert.equal(sanitizeDreamingState(null).result, undefined);
	assert.equal(sanitizeDreamingState({ result: { account: 1 } }).result, null);
});

test('dreaming section: clicks map to checks; disabled buttons and other clicks do not', () => {
	resetCopilotDreamingForTest({ result: insights({ scope: 'workspace' }) });
	const doc = render();
	const button = doc.querySelector('.dreaming-check-btn[data-scope="all"]');
	assert.deepEqual(dreamingMessageForClick(button?.firstChild ?? null), { command: 'checkCopilotDreaming', scope: 'all' });
	assert.deepEqual(dreamingMessageForClick(doc.querySelector('.dreaming-check-now')), { command: 'checkCopilotDreaming', scope: 'workspace' });
	(button as HTMLButtonElement).disabled = true;
	assert.equal(dreamingMessageForClick(button), null);
	assert.equal(dreamingMessageForClick(doc.body), null);
	assert.equal(dreamingMessageForClick(null), null);
});

test('dreaming section: wiring asks for the stored result once, posts a check, and updates in place', () => {
	resetCopilotDreamingForTest({}, '', false);
	const dom = new JSDOM(`<body><div id="root">${buildCopilotDreamingSectionHtml()}</div></body>`);
	const g = globalThis as unknown as { document?: Document };
	const previous = g.document;
	g.document = dom.window.document;
	try {
		const posted: DreamingMessage[] = [];
		wireCopilotDreaming(m => posted.push(m));
		wireCopilotDreaming(m => posted.push(m));
		assert.deepEqual(posted, [{ command: 'loadCopilotDreaming' }], 'loaded once, wired once');

		const section = dom.window.document.getElementById('section-copilot-dreaming');
		assert.equal(section?.style.display, 'none', 'hidden until the host answers');
		handleCopilotDreamingMessage({ command: 'copilotDreaming', state: { result: null } });
		assert.equal(section?.style.display, '', 'shown once the host answers');
		(section?.querySelector('.dreaming-check-btn[data-scope="personal"]') as HTMLElement).click();
		assert.deepEqual(posted[1], { command: 'checkCopilotDreaming', scope: 'personal' });
		assert.equal(posted.length, 2, 'one listener only');
		assert.ok((Array.from(dom.window.document.querySelectorAll('.dreaming-check-btn')) as HTMLButtonElement[]).every(b => b.disabled), 'shown as running at once');

		assert.equal(handleCopilotDreamingMessage({ command: 'other' }), false);
		assert.equal(handleCopilotDreamingMessage({ command: 'copilotDreaming', state: { result: insights() } }), true);
		assert.equal(dom.window.document.getElementById('section-copilot-dreaming'), section, 'the wired element is kept');
		assert.equal(section?.querySelectorAll('[data-owner]').length, 5);

		const select = dom.window.document.getElementById('copilot-dreaming-org-filter') as HTMLSelectElement;
		select.value = 'sso-org';
		select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
		assert.deepEqual((Array.from(section!.querySelectorAll('[data-owner]')) as Element[]).map((r: Element) => r.getAttribute('data-owner')), ['sso-org']);

		handleCopilotDreamingMessage({ command: 'copilotDreaming', state: { result: insights(), notice: 'signed-out' } });
		assert.match(section?.querySelector('.dreaming-notice')?.textContent ?? '', /The check stopped/);
	} finally {
		g.document = previous;
	}
});
