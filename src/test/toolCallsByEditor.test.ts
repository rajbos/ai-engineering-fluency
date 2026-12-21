import test from 'node:test';
import * as assert from 'node:assert/strict';
import { accumulateToolCallsByEditor, formatToolEditors, sanitizeToolCallsByEditor, toolCallsByEditorToRecord } from '../toolCallsByEditor';

test('sanitizeToolCallsByEditor: keeps positive finite counts and drops malformed entries', () => {
    const out = sanitizeToolCallsByEditor({
        a: { 'VS Code': 3, Bad: -1, Nan: Number.NaN, Str: 'x' },
        b: 'nope',
        c: { Zero: 0 },
    });
    assert.deepEqual(out, { a: { 'VS Code': 3 } });
});

test('sanitizeToolCallsByEditor: non-object input yields undefined', () => {
    assert.equal(sanitizeToolCallsByEditor(null), undefined);
    assert.equal(sanitizeToolCallsByEditor('x'), undefined);
});

test('formatToolEditors: lists editors most-used first', () => {
    const data = { t: { 'VS Code': 2, 'Claude Code (CLI)': 9 } };
    assert.equal(formatToolEditors('t', data), 'Claude Code (CLI), VS Code');
});

test('formatToolEditors: empty for unknown tool or missing data', () => {
    assert.equal(formatToolEditors('t', {}), '');
    assert.equal(formatToolEditors('t', undefined), '');
});

test('sanitizeToolCallsByEditor: __proto__ / constructor keys stay own data and never pollute prototypes', () => {
    const raw = JSON.parse('{"__proto__":{"VS Code":3},"constructor":{"VS Code":2},"ok":{"__proto__":4}}');
    const out = sanitizeToolCallsByEditor(raw)!;
    assert.deepEqual(Object.keys(out).sort(), ['__proto__', 'constructor', 'ok']);
    assert.equal(Object.getOwnPropertyDescriptor(out, '__proto__')?.value['VS Code'], 3);
    assert.equal(Object.getOwnPropertyDescriptor(out, 'constructor')?.value['VS Code'], 2);
    assert.equal(Object.getOwnPropertyDescriptor(out.ok, '__proto__')?.value, 4);
    assert.equal(({} as Record<string, unknown>)['VS Code'], undefined);
    assert.equal(typeof (Object as unknown as Record<string, unknown>)['VS Code'], 'undefined');
});

test('formatToolEditors: ignores inherited properties like constructor', () => {
    assert.equal(formatToolEditors('constructor', {}), '');
    assert.equal(formatToolEditors('__proto__', {}), '');
});

test('toolCallsByEditorToRecord: __proto__ tool survives a JSON round trip', () => {
    const accum = new Map([['__proto__', new Map([['VS Code', 3]])], ['t', new Map([['CLI', 1]])]]);
    const record = toolCallsByEditorToRecord(accum);
    const roundTripped = JSON.parse(JSON.stringify(record));
    assert.deepEqual(Object.keys(roundTripped).sort(), ['__proto__', 't']);
    assert.equal(sanitizeToolCallsByEditor(roundTripped) !== undefined, true);
    assert.equal(Object.getOwnPropertyDescriptor(sanitizeToolCallsByEditor(roundTripped), '__proto__')?.value['VS Code'], 3);
});

test('accumulateToolCallsByEditor: combines general, MCP tool and server counts by editor', () => {
    const accum = new Map<string, Map<string, number>>();
    const analysis = {
        toolCalls: { byTool: { read_file: 2 } },
        mcpTools: { byTool: { 'mcp__unknown__tool': 3 }, byServer: { unknown_server: 4 } },
    } as unknown as Parameters<typeof accumulateToolCallsByEditor>[1];
    accumulateToolCallsByEditor(accum, analysis, 'VS Code');
    accumulateToolCallsByEditor(accum, analysis, 'Claude Code (CLI)');
    accumulateToolCallsByEditor(accum, analysis, 'Unknown');
    assert.deepEqual(toolCallsByEditorToRecord(accum), {
        read_file: { 'VS Code': 2, 'Claude Code (CLI)': 2 },
        'mcp__unknown__tool': { 'VS Code': 3, 'Claude Code (CLI)': 3 },
        unknown_server: { 'VS Code': 4, 'Claude Code (CLI)': 4 },
    });
});
