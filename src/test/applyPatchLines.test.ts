import test from 'node:test';
import * as assert from 'node:assert/strict';
import { applyPatchText, countApplyPatchLines, EditScopeAccumulator } from '../editScopeFromToolCall';
import { analyzeSessionUsage, type UsageAnalysisDeps } from '../usageAnalysis';

// All patches below are synthetic.
const patch = (...lines: string[]) => ['*** Begin Patch', ...lines, '*** End Patch', ''].join('\n');

test('countApplyPatchLines: update with mixed +/-/context and @@ lines', () => {
	const p = patch(
		'*** Update File: src/a.ts',
		'@@ function a() {',
		' keep',
		'-old one',
		'-old two',
		'+new one',
		' keep too',
		'@@',
		'+added',
	);
	assert.deepEqual(countApplyPatchLines(p), [{ filePath: 'src/a.ts', linesAdded: 2, linesRemoved: 2 }]);
});

test('countApplyPatchLines: add file counts every + line', () => {
	const p = patch('*** Add File: docs/new.md', '+# Title', '+', '+text');
	assert.deepEqual(countApplyPatchLines(p), [{ filePath: 'docs/new.md', linesAdded: 3, linesRemoved: 0 }]);
});

test('countApplyPatchLines: delete file carries no lines, so it is a measured 0', () => {
	const p = patch('*** Delete File: old.py');
	assert.deepEqual(countApplyPatchLines(p), [{ filePath: 'old.py', linesAdded: 0, linesRemoved: 0 }]);
});

test('countApplyPatchLines: a moved file counts against its destination path', () => {
	const p = patch('*** Update File: a/old.ts', '*** Move to: b/new.ts', '@@', '-x', '+y', '+z');
	assert.deepEqual(countApplyPatchLines(p), [{ filePath: 'b/new.ts', linesAdded: 2, linesRemoved: 1 }]);
});

test('countApplyPatchLines: several files in one patch, same file twice merged', () => {
	const p = patch(
		'*** Update File: a.ts', '@@', '-1', '+2',
		'*** Add File: b.css', '+x {}',
		'*** Delete File: c.js',
		'*** Update File: a.ts', '@@', '+3',
	);
	assert.deepEqual(countApplyPatchLines(p), [
		{ filePath: 'a.ts', linesAdded: 2, linesRemoved: 1 },
		{ filePath: 'b.css', linesAdded: 1, linesRemoved: 0 },
		{ filePath: 'c.js', linesAdded: 0, linesRemoved: 0 },
	]);
});

test('countApplyPatchLines: CRLF line endings', () => {
	const p = patch('*** Update File: w.cs', '@@', '-a', '+b', '+c').replace(/\n/g, '\r\n');
	assert.deepEqual(countApplyPatchLines(p), [{ filePath: 'w.cs', linesAdded: 2, linesRemoved: 1 }]);
});

test('countApplyPatchLines: empty, non-string and malformed input yield no entries', () => {
	assert.deepEqual(countApplyPatchLines(''), []);
	assert.deepEqual(countApplyPatchLines(undefined), []);
	assert.deepEqual(countApplyPatchLines({ input: 'x' }), []);
	assert.deepEqual(countApplyPatchLines('+not in a file section\n-neither'), []);
	assert.deepEqual(countApplyPatchLines(patch('+orphan line', '-orphan line')), []);
});

test('countApplyPatchLines: content lines starting with +++/--- or *** markers are still content', () => {
	const p = patch('*** Update File: notes.md', '@@', '----', '+++ heading', '+---', '+*** bold', ' *** context');
	assert.deepEqual(countApplyPatchLines(p), [{ filePath: 'notes.md', linesAdded: 3, linesRemoved: 1 }]);
});

test('applyPatchText: raw string, object input/patch field, JSON-encoded object', () => {
	const p = patch('*** Add File: a.ts', '+x');
	assert.equal(applyPatchText(p), p);
	assert.equal(applyPatchText({ input: p }), p);
	assert.equal(applyPatchText({ patch: p }), p);
	assert.equal(applyPatchText(JSON.stringify({ input: p })), p);
	assert.equal(applyPatchText(42), '');
	assert.equal(applyPatchText(null), '');
});

test('EditScopeAccumulator: apply_patch counts per file and per language', () => {
	const acc = new EditScopeAccumulator();
	assert.equal(acc.addSuccessfulCall('apply_patch', { input: patch('*** Update File: a.ts', '-1', '+2', '+3', '*** Add File: b.py', '+x') }), true);
	const scope = acc.toEditScope();
	assert.equal(scope.linesAdded, 3);
	assert.equal(scope.linesRemoved, 1);
	assert.equal(scope.totalEditedFiles, 2);
	assert.deepEqual(scope.languageUsage, { ts: { linesAdded: 2, linesRemoved: 1 }, py: { linesAdded: 1, linesRemoved: 0 } });
});

function makeDeps(): UsageAnalysisDeps {
	return {
		warn: () => { /* ignore */ },
		modelPricing: {},
		tokenEstimators: {},
		toolNameMap: {},
		ecosystems: [],
	} as unknown as UsageAnalysisDeps;
}

test('analyzeSessionUsage: Copilot CLI apply_patch adds lines, languages and files; a failed call adds nothing', async () => {
	const okPatch = patch(
		'*** Update File: /repo/src/a.ts', '@@', ' ctx', '-old', '+new', '+more',
		'*** Add File: /repo/docs/b.md', '+one', '+two', '+three',
	);
	const failedPatch = patch('*** Add File: /repo/never.ts', '+a', '+b', '+c', '+d');
	const events = [
		{ type: 'session.start', data: { selectedModel: 'gpt-5' }, timestamp: '2026-05-01T10:00:00Z' },
		{ type: 'tool.execution_start', data: { toolCallId: 'p1', toolName: 'apply_patch', arguments: okPatch } },
		{ type: 'tool.execution_complete', data: { toolCallId: 'p1', success: true } },
		{ type: 'tool.execution_start', data: { toolCallId: 'p2', toolName: 'apply_patch', arguments: failedPatch } },
		{ type: 'tool.execution_complete', data: { toolCallId: 'p2', success: false } },
		{ type: 'tool.execution_start', data: { toolCallId: 'e1', toolName: 'edit', arguments: { path: '/repo/src/a.ts', old_str: 'x', new_str: 'y' } } },
		{ type: 'tool.execution_complete', data: { toolCallId: 'e1', success: true } },
	];
	const content = events.map(e => JSON.stringify(e)).join('\n');
	const result = await analyzeSessionUsage(makeDeps(), '/home/user/.copilot/session-state/abc/events.jsonl', content);
	assert.equal(result.editScope?.linesAdded, 6, 'patch 5 added + edit 1');
	assert.equal(result.editScope?.linesRemoved, 2, 'patch 1 removed + edit 1');
	assert.equal(result.editScope?.totalEditedFiles, 2, 'a.ts and b.md; the failed patch file is not counted');
	assert.deepEqual(result.editScope?.languageUsage?.['ts'], { linesAdded: 3, linesRemoved: 2 });
	assert.deepEqual(result.editScope?.languageUsage?.['md'], { linesAdded: 3, linesRemoved: 0 });
	assert.ok(!JSON.stringify(result).includes('*** Begin Patch'), 'patch text is never kept');
});

test('analyzeSessionUsage: Copilot CLI session whose only apply_patch failed adds no lines', async () => {
	const events = [
		{ type: 'tool.execution_start', data: { toolCallId: 'p1', toolName: 'apply_patch', arguments: patch('*** Add File: a.ts', '+x') } },
		{ type: 'tool.execution_complete', data: { toolCallId: 'p1', success: false } },
	];
	const content = events.map(e => JSON.stringify(e)).join('\n');
	const result = await analyzeSessionUsage(makeDeps(), '/home/user/.copilot/session-state/abc/events.jsonl', content);
	assert.equal(result.editScope?.linesAdded, 0, 'a Copilot CLI session is measured: the failed patch adds nothing');
	assert.equal(result.editScope?.totalEditedFiles ?? 0, 0);
});
