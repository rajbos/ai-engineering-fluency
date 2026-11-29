/**
 * Unit tests for buildClaudeChatTurns — the turn grouping shared by the
 * Claude Code and Claude Desktop (Cowork) adapters.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { buildClaudeChatTurns, type ClaudeAssistantTurnData } from '../adapters/claudeTurns';
import { ClaudeToolOutcomeTracker } from '../adapters/claudeCodeAdapter';
import { createEmptySessionUsageAnalysis } from '../usageAnalysis';

const user = (content: unknown, extra: Record<string, unknown> = {}) =>
	({ type: 'user', timestamp: '2026-01-01T10:00:00Z', message: { role: 'user', content }, ...extra });
const assistant = (text: string, stop_reason: string | null = 'end_turn') =>
	({ type: 'assistant', message: { role: 'assistant', stop_reason, text } });

/** Joins the fake assistant events' text so tests can see which events a turn received. */
const joinText = (events: any[]): ClaudeAssistantTurnData => ({
	assistantText: events.map(e => e.message.text).join('|'),
	model: null,
	actualInputTokens: 0,
	actualOutputTokens: 0,
	toolCalls: [],
	mcpTools: [],
});
const charCount = (text: string) => text.length;

test('buildClaudeChatTurns: returns no turns when there are no human user events', () => {
	let calls = 0;
	const turns = buildClaudeChatTurns([assistant('orphan')], evs => { calls++; return joinText(evs); }, charCount);
	assert.deepEqual(turns, []);
	assert.equal(calls, 0, 'assistant events are only processed once a user turn exists');
});

test('buildClaudeChatTurns: groups assistant events under the preceding user turn', () => {
	const turns = buildClaudeChatTurns([
		user('first'),
		assistant('a1'),
		assistant('a2'),
		user('second'),
		assistant('b1'),
	], joinText, charCount);

	assert.equal(turns.length, 2);
	assert.deepEqual(turns.map(t => t.turnNumber), [1, 2]);
	assert.deepEqual(turns.map(t => t.userMessage), ['first', 'second']);
	assert.deepEqual(turns.map(t => t.assistantResponse), ['a1|a2', 'b1']);
	assert.equal(turns[0].timestamp, '2026-01-01T10:00:00.000Z');
	assert.equal(turns[0].mode, 'agent');
});

test('buildClaudeChatTurns: skips sidechain, tool-result and non-final events', () => {
	const turns = buildClaudeChatTurns([
		user('real'),
		user('side', { isSidechain: true }),
		user([{ type: 'tool_result', content: 'x' }]),
		assistant('streaming', null),
		assistant('final'),
	], joinText, charCount);

	assert.equal(turns.length, 1);
	assert.equal(turns[0].userMessage, 'real');
	assert.equal(turns[0].assistantResponse, 'final');
});

test('buildClaudeChatTurns: joins text blocks of array content into the user message', () => {
	const turns = buildClaudeChatTurns([
		user([{ type: 'text', text: 'line one' }, { type: 'image' }, { type: 'text', text: 'line two' }]),
	], joinText, charCount);
	assert.equal(turns[0].userMessage, 'line one\nline two');
});

test('buildClaudeChatTurns: viewer-only sidechain instructions are marked delegated and tool results do not create turns', () => {
	const events = [
		user('Inspect the module', { isSidechain: true }),
		assistant('Tool activity and response'),
		user([{ type: 'tool_result', content: 'file contents' }], { isSidechain: true }),
	];
	assert.equal(buildClaudeChatTurns(events, joinText, charCount).length, 0);
	const turns = buildClaudeChatTurns(events, joinText, charCount, true);
	assert.equal(turns.length, 1);
	assert.equal(turns[0].instructionSource, 'delegated');
	assert.equal(turns[0].userMessage, 'Inspect the module');
	assert.equal(turns[0].assistantResponse, 'Tool activity and response');
});

test('buildClaudeChatTurns: uses actual usage when present, else estimates with the default model', () => {
	const estimated = buildClaudeChatTurns([user('hello'), assistant('abc')], joinText, charCount)[0];
	assert.equal(estimated.model, 'claude-sonnet-4-6');
	assert.equal(estimated.inputTokensEstimate, 5);
	assert.equal(estimated.outputTokensEstimate, 3);
	assert.equal(estimated.actualUsage, undefined);

	const actual = buildClaudeChatTurns([user('hello'), assistant('abc')], evs => ({
		...joinText(evs), model: 'claude-opus-4-5', actualInputTokens: 120, actualOutputTokens: 40,
	}), charCount)[0];
	assert.equal(actual.model, 'claude-opus-4-5');
	assert.equal(actual.inputTokensEstimate, 120);
	assert.equal(actual.outputTokensEstimate, 40);
	assert.deepEqual(actual.actualUsage, { promptTokens: 120, completionTokens: 40 });
});

// ── Lines changed: measured vs not measured (#2779) ───────────────────────────


const toolUse = (id: string, name: string, input: unknown) =>
	({ type: 'assistant', timestamp: '2026-01-01T10:00:00Z', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id: string, isError = false) =>
	({ type: 'user', timestamp: '2026-01-01T10:00:01Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: 'x' }] } });

function runTracker(events: any[]) {
	const tracker = new ClaudeToolOutcomeTracker(() => undefined);
	const analysis = createEmptySessionUsageAnalysis();
	for (const event of events) {
		if (event.type === 'assistant') { for (const block of event.message.content) { tracker.noteToolUse(event, block); } }
		else { tracker.noteToolResults(event, analysis); }
	}
	return tracker.edits.toEditScope();
}

test('Claude tracker: counts lines of successful Edit/Write calls only, one failed edit adds nothing', () => {
	const scope = runTracker([
		toolUse('e1', 'Edit', { file_path: 'a.ts', old_string: 'a\nb', new_string: 'a\nb\nc' }), toolResult('e1'),
		toolUse('e2', 'Edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y\ny\ny' }), toolResult('e2', true),
		toolUse('w1', 'Write', { file_path: 'b.md', content: 'one\ntwo\n' }), toolResult('w1'),
	]);
	assert.equal(scope.linesAdded, 3 + 2);
	assert.equal(scope.linesRemoved, 2);
	assert.equal(scope.totalEditedFiles, 2);
	assert.deepEqual(scope.languageUsage, { ts: { linesAdded: 3, linesRemoved: 2 }, md: { linesAdded: 2, linesRemoved: 0 } });
});

test('Claude tracker: a session with no edit tools is measured zero (0), not unmeasured', () => {
	const scope = runTracker([toolUse('r1', 'Read', { file_path: 'a.ts' }), toolResult('r1')]);
	assert.equal(scope.linesAdded, 0);
	assert.equal(scope.linesRemoved, 0);
});

test('Claude tracker: an edit without a result (interrupted) is not counted and no text is retained', () => {
	const scope = runTracker([toolUse('e1', 'Edit', { file_path: 'a.ts', old_string: 'secret text', new_string: 'more secret' })]);
	assert.equal(scope.linesAdded, 0);
	assert.ok(!JSON.stringify(scope).includes('secret'));
});
