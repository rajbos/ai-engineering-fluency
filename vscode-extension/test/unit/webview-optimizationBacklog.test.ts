/**
 * Tests for the Usage Analysis webview's Optimization backlog section
 * (vscode-extension/src/webview/usage/optimizationBacklog.ts): payload
 * sanitizing, section rendering + HTML escaping, the empty state, delegated
 * Preview/Apply click wiring, and rendering the host's preview/apply results.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { initializeWebviewLocalization } from '../../src/webview/shared/localization';
import {
	OPTIMIZATION_BACKLOG_SECTION_ID,
	buildOptimizationBacklogSectionHtml,
	handleBacklogResult,
	sanitizeOptimizationBacklog,
	wireOptimizationBacklog,
	type OptimizationBacklogMessage,
} from '../../src/webview/usage/optimizationBacklog';
import type { OptimizationBacklogView } from '../../../src/types';

initializeWebviewLocalization({});

function makeView(items: Array<[string, string, string, string]>): OptimizationBacklogView {
	return {
		items: items.map(([id, kind, title, evidence]) => ({
			id,
			kind: kind as OptimizationBacklogView['items'][number]['kind'],
			title,
			evidence,
		})),
	};
}

const SAMPLE = makeView([
	['create-skill-abc12345', 'create-skill', 'Create skill "release-notes"', '3 sessions across a/b'],
	['remove-unused-mcp-def67890', 'remove-unused-mcp', 'Remove unused MCP server "old"', 'No tool called in 30 days'],
]);

function render(view: OptimizationBacklogView | null): Document {
	return new JSDOM(`<div id="root">${buildOptimizationBacklogSectionHtml(view)}</div>`).window.document;
}

/** Swap in the JSDOM globals the wiring module reads (document/Element), like the other usage-view tests. */
function withDom<T>(dom: JSDOM, fn: () => T): T {
	const globals = globalThis as unknown as Record<string, unknown>;
	const previous = { document: globals.document, Element: globals.Element, HTMLElement: globals.HTMLElement };
	Object.assign(globals, { document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
	try {
		return fn();
	} finally {
		Object.assign(globals, previous);
	}
}

test('sanitizeOptimizationBacklog: allowlists kinds and string fields only', () => {
	assert.equal(sanitizeOptimizationBacklog(null), null);
	assert.equal(sanitizeOptimizationBacklog({}), null);
	assert.equal(sanitizeOptimizationBacklog({ items: 'nope' }), null);
	const view = sanitizeOptimizationBacklog({
		items: [
			{ id: 'a', kind: 'create-skill', title: 't', evidence: 'e' },
			{ id: 'b', kind: 'bogus-kind', title: 't', evidence: 'e' },
			{ id: '', kind: 'create-skill', title: 't', evidence: 'e' },
			{ id: 'c', kind: 'promote-memory', title: 42, evidence: 'e' },
			{ id: 'd', kind: 'remove-unused-skill', title: 't', evidence: 'e', extra: 'dropped' },
			'garbage',
		],
	});
	assert.deepEqual(view, { items: [
		{ id: 'a', kind: 'create-skill', title: 't', evidence: 'e' },
		{ id: 'd', kind: 'remove-unused-skill', title: 't', evidence: 'e' },
	] });
});

test('section: null view renders nothing; empty backlog renders the friendly empty state', () => {
	assert.equal(buildOptimizationBacklogSectionHtml(null), '');
	const empty = render({ items: [] });
	assert.ok(empty.getElementById(OPTIMIZATION_BACKLOG_SECTION_ID));
	assert.match(empty.body.textContent!, /Nothing actionable right now/);
});

test('section: renders one card per item with kind badge, escaped text and both buttons', () => {
	const hostile = makeView([['x-1', 'create-skill', '<script>alert(1)</script>', 'evil "quote" & <b>']]);
	const doc = render(hostile);
	const card = doc.querySelector('.backlog-item')!;
	assert.equal(card.getAttribute('data-id'), 'x-1');
	assert.match(doc.querySelector('.backlog-kind-badge')!.textContent!, /create skill/);
	assert.equal(doc.querySelectorAll('.backlog-item').length, 1);
	assert.ok(!card.innerHTML.includes('<script>alert(1)</script>'), 'title must be escaped');
	assert.ok(card.innerHTML.includes('&lt;script&gt;'));
	assert.ok(doc.querySelector('button.backlog-preview-btn')!.getAttribute('data-id') === 'x-1');
	assert.ok(doc.querySelector('button.backlog-apply-btn')!.getAttribute('data-id') === 'x-1');
	const sample = render(SAMPLE);
	assert.equal(sample.querySelectorAll('.backlog-item').length, 2);
	assert.match(sample.querySelector('.section-title')!.textContent!, /Optimization backlog \(2\)/);
	assert.match(sample.querySelectorAll('.backlog-kind-badge')[1].textContent!, /remove unused MCP server/);
});

test('wiring: delegated clicks post backlogPreview/backlogApply with the item id, once per render', () => {
	const dom = new JSDOM(`<div id="root">${buildOptimizationBacklogSectionHtml(SAMPLE)}</div>`);
	const posted: OptimizationBacklogMessage[] = [];
	withDom(dom, () => {
		const wiring = { postMessage: (m: OptimizationBacklogMessage) => posted.push(m) };
		wireOptimizationBacklog(wiring);
		wireOptimizationBacklog(wiring); // idempotent: must not double-post
		const doc = dom.window.document;
		(doc.querySelector('button.backlog-preview-btn[data-id="create-skill-abc12345"]') as HTMLElement).click();
		(doc.querySelector('button.backlog-apply-btn[data-id="remove-unused-mcp-def67890"]') as HTMLElement).click();
	});
	assert.deepEqual(posted, [
		{ command: 'backlogPreview', id: 'create-skill-abc12345' },
		{ command: 'backlogApply', id: 'remove-unused-mcp-def67890' },
	]);
});

test('handleBacklogResult: preview result renders escaped +/- lines; apply result notices and disables Apply', () => {
	const dom = new JSDOM(`<div id="root">${buildOptimizationBacklogSectionHtml(SAMPLE)}</div>`);
	withDom(dom, () => {
		const doc = dom.window.document;
		handleBacklogResult({
			command: 'backlogPreviewResult',
			id: 'create-skill-abc12345',
			ok: true,
			changes: [{ action: 'create', path: '/ws/.github/skills/x/SKILL.md', lines: ['create /ws/.github/skills/x/SKILL.md', '+ <b>bold</b>', '- old'] }],
			notes: ['note: hi'],
		});
		const preview = doc.querySelector('.backlog-item[data-id="create-skill-abc12345"] .backlog-preview') as HTMLElement;
		assert.notEqual(preview.style.display, 'none', 'preview container becomes visible');
		assert.match(preview.textContent!, /Planned changes \(dry run\)/);
		assert.match(preview.textContent!, /\+ <b>bold<\/b>/);
		assert.ok(!preview.innerHTML.includes('<b>bold</b>'), 'preview lines must be escaped');
		assert.ok(preview.querySelector('.backlog-diff-add'));
		assert.ok(preview.querySelector('.backlog-diff-del'));

		handleBacklogResult({ command: 'backlogApplyResult', id: 'create-skill-abc12345', ok: true, appliedCount: 1, skipped: [] });
		const notice = doc.querySelector('.backlog-item[data-id="create-skill-abc12345"] .backlog-notice')!;
		assert.match(notice.textContent!, /Applied 1 change/);
		assert.equal(notice.getAttribute('role'), 'status');
		assert.ok((doc.querySelector('.backlog-item[data-id="create-skill-abc12345"] button.backlog-apply-btn') as HTMLButtonElement).disabled);

		handleBacklogResult({ command: 'backlogApplyResult', id: 'remove-unused-mcp-def67890', ok: false, error: 'outside the workspace' });
		const notice2 = doc.querySelector('.backlog-item[data-id="remove-unused-mcp-def67890"] .backlog-notice')!;
		assert.match(notice2.textContent!, /Apply failed: outside the workspace/);
	});
});

test('handleBacklogResult: unknown ids and missing section are ignored', () => {
	const dom = new JSDOM(`<div id="root">${buildOptimizationBacklogSectionHtml(SAMPLE)}</div>`);
	withDom(dom, () => {
		handleBacklogResult({ command: 'backlogPreviewResult', id: 'nope', ok: true, changes: [], notes: [] });
		handleBacklogResult({ command: 'backlogPreviewResult', ok: true, changes: [], notes: [] });
		handleBacklogResult(null);
		const previews = Array.from(dom.window.document.querySelectorAll('.backlog-preview') as NodeListOf<HTMLElement>);
		assert.equal(previews.length, 2);
		assert.ok(previews.every(p => p.style.display === 'none'), 'unrelated results must not reveal previews');
	});
});
