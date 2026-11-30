import test from 'node:test';
import * as assert from 'node:assert/strict';
import { toBacklogJson } from '../commands/backlog';
import type { BacklogItem } from '../../../src/optimizationBacklog';

const item = (kind: BacklogItem['kind'], title: string): BacklogItem => ({ id: `${kind}-1`, kind, title, evidence: 'e', apply: () => ({ changes: [], notes: [] }) });

test('backlog --json withholds prompt-derived skill names unless --include-prompts', () => {
	const items = [item('create-skill', 'Create skill "secret-words"'), item('remove-unused-mcp', 'Remove unused MCP server "s"')];
	const redacted = toBacklogJson(items, false);
	assert.ok(!JSON.stringify(redacted).includes('secret-words'));
	assert.equal(redacted.items[1].title, 'Remove unused MCP server "s"');
	assert.ok(JSON.stringify(toBacklogJson(items, true)).includes('secret-words'));
});
