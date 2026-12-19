import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    EMPTY_HOST_STATE,
    normalizeHostState,
    readHostState,
    sanitizeDetailsSortSettings,
    sanitizeInsightStateBag,
    sanitizeSessionColumnSettings,
    withDismissedTip,
    writeHostState,
} from '../hostState';

const WHEN = '2026-12-18T10:00:00.000Z';

test('a missing, torn or non-object file reads as nothing remembered', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-state-'));
    try {
        const file = path.join(dir, 'view-state.json');
        assert.deepEqual(readHostState(file), EMPTY_HOST_STATE);
        fs.writeFileSync(file, '{"insightStates": {');
        assert.deepEqual(readHostState(file), EMPTY_HOST_STATE);
        fs.writeFileSync(file, '[1,2]');
        assert.deepEqual(readHostState(file), EMPTY_HOST_STATE);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('write then read round-trips through a temporary file and leaves no temp file behind', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-state-'));
    try {
        const file = path.join(dir, 'nested', 'view-state.json');
        const state = normalizeHostState({
            insightStates: { 'long-context': { status: 'dismissed', firstSurfacedAt: WHEN, lastSurfacedAt: WHEN } },
            dismissedFluencyTips: ['Prompt Engineering'],
            detailsSortSettings: { editor: { key: 'tokens', dir: 'asc' }, model: { key: 'cost', dir: 'desc' }, modelOtherExpanded: true, excludedProviders: ['OpenAI'] },
            sessionColumnSettings: { enabledColumns: ['title', 'cost'] },
            unknownMcpOpenCount: 8,
            unknownMcpDismissedVersion: '1.2.3',
        });
        writeHostState(file, state);
        assert.equal(fs.existsSync(`${file}.tmp`), false);
        assert.deepEqual(readHostState(file), state);
        assert.equal(readHostState(file).detailsSortSettings?.editor.dir, 'asc');
        assert.equal(readHostState(file).unknownMcpOpenCount, 8);
        assert.equal(readHostState(file).unknownMcpDismissedVersion, '1.2.3');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('an oversized file is not read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-state-'));
    try {
        const file = path.join(dir, 'view-state.json');
        fs.writeFileSync(file, JSON.stringify({ dismissedFluencyTips: ['x'], padding: 'p'.repeat(1_100_000) }));
        assert.deepEqual(readHostState(file), EMPTY_HOST_STATE);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('insight states: only well-formed entries with a known status and real timestamps survive', () => {
    const bag = sanitizeInsightStateBag({
        ok: { status: 'snoozed', firstSurfacedAt: WHEN, lastSurfacedAt: WHEN, snoozeUntil: '2026-12-25T10:00:00.000Z', extra: 'dropped' },
        badStatus: { status: 'deleted', firstSurfacedAt: WHEN, lastSurfacedAt: WHEN },
        badTime: { status: 'seen', firstSurfacedAt: 'yesterday-ish', lastSurfacedAt: WHEN },
        notObject: 'seen',
        '': { status: 'seen', firstSurfacedAt: WHEN, lastSurfacedAt: WHEN },
    });
    assert.deepEqual(Object.keys(bag), ['ok']);
    assert.deepEqual(bag.ok, { status: 'snoozed', firstSurfacedAt: WHEN, lastSurfacedAt: WHEN, snoozeUntil: '2026-12-25T10:00:00.000Z' });
    assert.deepEqual(sanitizeInsightStateBag(['a']), {});
    assert.deepEqual(sanitizeInsightStateBag(null), {});
});

test('insight states: a __proto__ id is never stored as a key that changes every bag', () => {
    const bag = sanitizeInsightStateBag(JSON.parse(`{"__proto__": {"status": "seen", "firstSurfacedAt": "${WHEN}", "lastSurfacedAt": "${WHEN}"}}`));
    assert.deepEqual(Object.keys(bag), []);
    assert.equal(({} as Record<string, unknown>).status, undefined);
});

test('insight states: constructor and prototype ids are dropped too', () => {
    const entry = { status: 'seen', firstSurfacedAt: WHEN, lastSurfacedAt: WHEN };
    assert.deepEqual(Object.keys(sanitizeInsightStateBag({ constructor: entry, prototype: entry, ok: entry })), ['ok']);
});

test('insight states are capped, so a page cannot grow the file without bound', () => {
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 800; i++) { many[`insight-${i}`] = { status: 'seen', firstSurfacedAt: WHEN, lastSurfacedAt: WHEN }; }
    assert.equal(Object.keys(sanitizeInsightStateBag(many)).length, 500);
});

test('details sort settings: unknown directions and keys fall back to the view defaults, lists are bounded and deduplicated', () => {
    const settings = sanitizeDetailsSortSettings({
        editor: { key: 42, dir: 'sideways' },
        model: { key: 'cost', dir: 'asc' },
        modelOtherExpanded: 'yes',
        editorSectionCollapsed: true,
        excludedProviders: ['A', 'A', 7, '', 'B'],
    });
    assert.deepEqual(settings, {
        editor: { key: 'last30Days', dir: 'desc' },
        model: { key: 'cost', dir: 'asc' },
        modelOtherExpanded: false,
        editorOtherExpanded: false,
        editorSectionCollapsed: true,
        excludedProviders: ['A', 'B'],
    });
    assert.equal(sanitizeDetailsSortSettings('x'), undefined);
    assert.equal(sanitizeDetailsSortSettings(null), undefined);
    assert.equal(sanitizeDetailsSortSettings([]), undefined);
    assert.equal(sanitizeDetailsSortSettings({ excludedProviders: Array.from({ length: 300 }, (_, i) => `p${i}`) })?.excludedProviders.length, 100);
});

test('session column settings need a list; entries are short strings', () => {
    assert.deepEqual(sanitizeSessionColumnSettings({ enabledColumns: ['title', 3, 'x'.repeat(200), 'cost'] }), { enabledColumns: ['title', 'cost'] });
    assert.equal(sanitizeSessionColumnSettings({ enabledColumns: 'title' }), undefined);
    assert.equal(sanitizeSessionColumnSettings({}), undefined);
    assert.equal(sanitizeSessionColumnSettings(null), undefined);
});

test('dismissed tips: a category is added once; an unusable one is ignored', () => {
    assert.deepEqual(withDismissedTip([], 'Prompt Engineering'), ['Prompt Engineering']);
    assert.deepEqual(withDismissedTip(['Prompt Engineering'], 'Prompt Engineering'), ['Prompt Engineering']);
    assert.deepEqual(withDismissedTip(['a'], undefined), ['a']);
    assert.deepEqual(withDismissedTip(['a'], 'x'.repeat(500)), ['a']);
    assert.deepEqual(withDismissedTip(['a'], { category: 'b' }), ['a']);
    const full = Array.from({ length: 100 }, (_, i) => `c${i}`);
    assert.equal(withDismissedTip(full, 'one-more').length, 100);
});

test('the input list is never modified by withDismissedTip', () => {
    const tips = ['a'];
    withDismissedTip(tips, 'b');
    assert.deepEqual(tips, ['a']);
});

test('unknown-tool notification state is normalized on read', () => {
    const invalid = normalizeHostState({ unknownMcpOpenCount: -4, unknownMcpDismissedVersion: 42 });
    assert.equal(invalid.unknownMcpOpenCount, 0);
    assert.equal(invalid.unknownMcpDismissedVersion, undefined);
    const valid = normalizeHostState({ unknownMcpOpenCount: 8.9, unknownMcpDismissedVersion: '1.2.3' });
    assert.equal(valid.unknownMcpOpenCount, 8);
    assert.equal(valid.unknownMcpDismissedVersion, '1.2.3');
});
