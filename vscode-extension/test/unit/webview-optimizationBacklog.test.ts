import test from 'node:test';
import * as assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { initializeWebviewLocalization } from '../../src/webview/shared/localization';
import {
	OPTIMIZATION_BACKLOG_SECTION_ID,
	buildOptimizationBacklogSectionHtml,
	handleOptimizationBacklogMessage,
	sanitizeBacklogPayload,
	sanitizePreviewChangeSet,
	wireOptimizationBacklog,
	type BacklogJson,
	type OptimizationBacklogMessage,
} from '../../src/webview/usage/optimizationBacklog';

initializeWebviewLocalization({});

const item = (id: string, over: Partial<BacklogJson['items'][number]> = {}) => ({
	id, kind: 'create-skill' as const, title: `Title ${id}`, evidence: '3 sessions', ...over,
});

const payload = (items: BacklogJson['items'], promptsIncluded = false): BacklogJson => ({ promptsIncluded, items });

function render(html: string): JSDOM {
	return new JSDOM(`<div id="root">${html}</div>`);
}

/** Run `fn` with the JSDOM globals installed, restoring the previous ones afterwards. */
function withDom(dom: JSDOM, fn: () => void): void {
	const globals = globalThis as unknown as Record<string, unknown>;
	const previous = { document: globals.document, Element: globals.Element, HTMLElement: globals.HTMLElement };
	Object.assign(globals, { document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
	try {
		fn();
	} finally {
		Object.assign(globals, previous);
	}
}

function click(document: Document, selector: string): void {
	const el = document.querySelector(selector);
	assert.ok(el, `expected ${selector} to exist`);
	const view = el.ownerDocument.defaultView;
	assert.ok(view, 'expected a window on the element owner document');
	el.dispatchEvent(new view.MouseEvent('click', { bubbles: true }));
}

test('optimizationBacklog: sanitize keeps only allowlisted fields and valid kinds', () => {
	assert.equal(sanitizeBacklogPayload(null), null);
	assert.equal(sanitizeBacklogPayload('x'), null);
	assert.equal(sanitizeBacklogPayload({}), null);
	const sanitized = sanitizeBacklogPayload({
		promptsIncluded: true,
		items: [
			item('a'),
			{ id: '', kind: 'create-skill', title: 't', evidence: 'e' },
			{ id: 'b', kind: 'hack', title: 't', evidence: 'e' },
			{ id: 'c', kind: 'remove-unused-mcp', title: 't' },
			{ id: 'd', kind: 'promote-memory', title: 't', evidence: 'e', extra: 'dropped' },
			null,
		],
		extraTopLevel: 'dropped',
	});
	assert.ok(sanitized);
	assert.equal(sanitized.promptsIncluded, true);
	assert.deepEqual(sanitized.items.map(i => i.id), ['a', 'd']);
	assert.deepEqual(Object.keys(sanitized.items[1]), ['id', 'kind', 'title', 'evidence']);
});

test('optimizationBacklog: sanitizePreviewChangeSet allowlists actions and string fields', () => {
	assert.equal(sanitizePreviewChangeSet(null), null);
	const cs = sanitizePreviewChangeSet({
		changes: [
			{ action: 'create', path: '/p', after: 'x' },
			{ action: 'delete', path: '/p' },
			{ action: 'rename', path: '/a', renameTo: '/a.bak', before: 5 },
		],
		notes: ['n1', 42],
	});
	assert.ok(cs);
	assert.equal(cs.changes.length, 2);
	assert.equal(cs.changes[0].after, 'x');
	assert.deepEqual(cs.changes[1], { action: 'rename', path: '/a', renameTo: '/a.bak' });
	assert.deepEqual(cs.notes, ['n1']);
});

test('optimizationBacklog: null payload renders nothing, empty payload renders the empty state', () => {
	assert.equal(buildOptimizationBacklogSectionHtml(null), '');
	assert.equal(buildOptimizationBacklogSectionHtml(undefined), '');
	const empty = buildOptimizationBacklogSectionHtml(payload([]));
	assert.ok(empty.includes(OPTIMIZATION_BACKLOG_SECTION_ID));
	assert.ok(empty.includes('Nothing actionable right now'));
});

test('optimizationBacklog: items render with kind badge, escaped text and preview/apply buttons', () => {
	const html = buildOptimizationBacklogSectionHtml(payload([
		item('create-skill-abc', { title: '<script>alert(1)</script>', evidence: 'evil<b>' }),
		item('remove-unused-mcp-def', { kind: 'remove-unused-mcp', title: 'Remove server "old"' }),
	]));
	assert.ok(!html.includes('<script>alert(1)</script>'), 'title is escaped');
	assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
	assert.ok(!html.includes('evil<b>'), 'evidence is escaped');
	assert.ok(html.includes('Create skill'));
	assert.ok(html.includes('Remove unused MCP server'));
	assert.ok(html.includes('class="backlog-preview-btn" data-id="create-skill-abc"'));
	assert.ok(html.includes('class="backlog-apply-btn" data-id="remove-unused-mcp-def"'));
});

test('optimizationBacklog: preview button posts backlogPreview, apply button posts a preview first', () => {
	const dom = render(buildOptimizationBacklogSectionHtml(payload([item('i-1')])));
	withDom(dom, () => {
		const document = dom.window.document;
		const posted: OptimizationBacklogMessage[] = [];
		wireOptimizationBacklog({ postMessage: m => posted.push(m) });
		click(document, 'button.backlog-preview-btn');
		assert.deepEqual(posted, [{ command: 'backlogPreview', id: 'i-1' }]);
		// Apply always follows the preview: the click asks for the dry-run preview first.
		click(document, 'button.backlog-apply-btn');
		assert.deepEqual(posted[1], { command: 'backlogPreview', id: 'i-1' });
	});
});

test('optimizationBacklog: preview result renders the dry-run summary, diff and confirm button after Apply', () => {
	const dom = render(buildOptimizationBacklogSectionHtml(payload([item('i-2')])));
	withDom(dom, () => {
		const document = dom.window.document;
		const posted: OptimizationBacklogMessage[] = [];
		wireOptimizationBacklog({ postMessage: m => posted.push(m) });
		click(document, 'button.backlog-apply-btn');
		const handled = handleOptimizationBacklogMessage({
			command: 'backlogPreviewResult',
			id: 'i-2',
			ok: true,
			promptsIncluded: false,
			changeSet: { changes: [{ action: 'create', path: '/ws/.github/skills/x/SKILL.md', after: '<redacted 42 chars, sha256:abc123>' }], notes: [] },
			description: 'create /ws/.github/skills/x/SKILL.md\n+ <redacted 42 chars, sha256:abc123>',
			dryRun: { applied: 1, skipped: [] },
		});
		assert.equal(handled, true);
		const card = document.querySelector('.backlog-item[data-id="i-2"]');
		assert.ok(card);
		const body = card.querySelector('.backlog-preview-body');
		assert.ok(body);
		assert.ok(body.textContent?.includes('1 change(s) would be written, 0 would be skipped.'));
		assert.ok(body.textContent?.includes('create /ws/.github/skills/x/SKILL.md'));
		const details = card.querySelector('details.backlog-preview-details') as HTMLDetailsElement | null;
		assert.equal(details?.open, true, 'preview opens after the result arrives');
		// The Apply click marked this item pending, so the preview offers the confirm button.
		const confirm = card.querySelector('button.backlog-confirm-btn');
		assert.ok(confirm, 'confirm button rendered for the pending apply');
		click(document, 'button.backlog-confirm-btn');
		assert.deepEqual(posted[posted.length - 1], { command: 'backlogApply', id: 'i-2' });
	});
});

test('optimizationBacklog: preview-only click renders no confirm button; host diff text is escaped', () => {
	const dom = render(buildOptimizationBacklogSectionHtml(payload([item('i-3')])));
	withDom(dom, () => {
		const document = dom.window.document;
		wireOptimizationBacklog({ postMessage: () => undefined });
		click(document, 'button.backlog-preview-btn');
		handleOptimizationBacklogMessage({
			command: 'backlogPreviewResult', id: 'i-3', ok: true, promptsIncluded: true,
			changeSet: { changes: [{ action: 'modify', path: '/ws/mcp.json', before: 'a', after: 'b' }], notes: [] },
			description: 'modify /ws/mcp.json\n- <img src=x onerror=alert(1)>\n+ b',
			dryRun: { applied: 1, skipped: [] },
		});
		const card = document.querySelector('.backlog-item[data-id="i-3"]');
		assert.ok(card);
		assert.equal(card.querySelector('button.backlog-confirm-btn'), null);
		const pre = card.querySelector('pre.backlog-diff');
		assert.ok(pre);
		assert.ok(!pre.innerHTML.includes('<img src=x'), 'diff text is escaped');
		assert.ok(pre.innerHTML.includes('&lt;img src=x'));
	});
});

test('optimizationBacklog: backlogApplied ok shows the result and disables the buttons; not-found is explained', () => {
	const dom = render(buildOptimizationBacklogSectionHtml(payload([item('i-4'), item('i-5')])));
	withDom(dom, () => {
		const document = dom.window.document;
		wireOptimizationBacklog({ postMessage: () => undefined });
		assert.equal(handleOptimizationBacklogMessage({ command: 'backlogApplied', id: 'i-4', ok: true, applied: [{ action: 'create', path: '/p' }], skipped: [] }), true);
		const card = document.querySelector('.backlog-item[data-id="i-4"]');
		assert.ok(card);
		assert.ok(card.querySelector('.backlog-status')?.textContent?.includes('Applied 1 change(s)'));
		assert.equal((card.querySelector('button.backlog-apply-btn') as HTMLButtonElement | null)?.disabled, true);
		assert.equal(handleOptimizationBacklogMessage({ command: 'backlogApplied', id: 'i-5', ok: false, error: 'not-found', applied: [], skipped: [] }), true);
		const stale = document.querySelector('.backlog-item[data-id="i-5"] .backlog-status');
		assert.ok(stale?.textContent?.includes('no longer in the backlog'));
		assert.equal(handleOptimizationBacklogMessage({ command: 'somethingElse' }), false);
	});
});

test('optimizationBacklog: preview failure renders the error, unknown item ids render not-found', () => {
	const dom = render(buildOptimizationBacklogSectionHtml(payload([item('i-6')])));
	withDom(dom, () => {
		const document = dom.window.document;
		wireOptimizationBacklog({ postMessage: () => undefined });
		handleOptimizationBacklogMessage({ command: 'backlogPreviewResult', id: 'ghost', ok: false, error: 'not-found' });
		assert.equal(document.querySelector('.backlog-item[data-id="ghost"]'), null, 'no card for an unknown id — nothing to render into');
		handleOptimizationBacklogMessage({ command: 'backlogPreviewResult', id: 'i-6', ok: false, error: 'boom' });
		const body = document.querySelector('.backlog-item[data-id="i-6"] .backlog-preview-body');
		assert.ok(body?.textContent?.includes('Could not plan this change: boom'));
	});
});
