import test from 'node:test';
import * as assert from 'node:assert/strict';
import { editScopeFromToolCall, EditScopeAccumulator } from '../editScopeFromToolCall';

test('editScopeFromToolCall: Claude Edit / Write / MultiEdit / NotebookEdit', () => {
	assert.deepEqual(editScopeFromToolCall('Edit', { file_path: 'a.ts', old_string: '1\n2', new_string: '1\n2\n3' }), { filePath: 'a.ts', linesAdded: 3, linesRemoved: 2 });
	assert.deepEqual(editScopeFromToolCall('Write', { file_path: 'a.ts', content: 'x\ny\n' }), { filePath: 'a.ts', linesAdded: 2, linesRemoved: 0 });
	assert.deepEqual(editScopeFromToolCall('MultiEdit', { file_path: 'a.ts', edits: [{ old_string: 'a', new_string: 'b\nc' }, { old_string: 'd', new_string: 'e' }] }), { filePath: 'a.ts', linesAdded: 3, linesRemoved: 2 });
	assert.deepEqual(editScopeFromToolCall('NotebookEdit', { notebook_path: 'n.ipynb', new_source: 'print(1)' }), { filePath: 'n.ipynb', linesAdded: 1, linesRemoved: 0 });
});

test('editScopeFromToolCall: Mistral search_replace blocks and write_file, OpenCode/Kilo camelCase keys', () => {
	const content = '<<<<<<< SEARCH\nold1\nold2\n=======\nnew1\n>>>>>>> REPLACE';
	assert.deepEqual(editScopeFromToolCall('search_replace', { file_path: 'a.py', content }), { filePath: 'a.py', linesAdded: 1, linesRemoved: 2 });
	assert.deepEqual(editScopeFromToolCall('search_replace', JSON.stringify({ file_path: 'a.py', content })), { filePath: 'a.py', linesAdded: 1, linesRemoved: 2 }, 'arguments may arrive as a JSON string');
	assert.deepEqual(editScopeFromToolCall('write_file', { path: 'b.py', content: 'a\nb' }), { filePath: 'b.py', linesAdded: 2, linesRemoved: 0 });
	assert.deepEqual(editScopeFromToolCall('edit', { filePath: 'c.ts', oldString: 'a', newString: 'b\nc' }), { filePath: 'c.ts', linesAdded: 2, linesRemoved: 1 });
	assert.deepEqual(editScopeFromToolCall('write', { filePath: 'c.ts', content: 'z' }), { filePath: 'c.ts', linesAdded: 1, linesRemoved: 0 });
});

test('editScopeFromToolCall: read-only and unknown tools are not edits', () => {
	assert.equal(editScopeFromToolCall('Read', { file_path: 'a.ts' }), null);
	assert.equal(editScopeFromToolCall('Bash', { command: 'ls' }), null);
});

test('EditScopeAccumulator: no calls is a measured zero with zero files', () => {
	const scope = new EditScopeAccumulator().toEditScope();
	assert.equal(scope.linesAdded, 0);
	assert.equal(scope.linesRemoved, 0);
	assert.equal(scope.totalEditedFiles, 0);
});
