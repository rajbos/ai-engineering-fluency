import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MAX_PANEL_SNAPSHOT_BYTES, parsePanelSnapshot, readPanelSnapshot, serializePanelSnapshot, writePanelSnapshot } from '../panelSnapshot';

const EXPECTED = { appVersion: '0.3.1', today: '2026-12-14' };
const FULL = {
    stats: { today: { tokens: 5 }, lastUpdated: new Date('2026-12-14T08:00:00Z') },
    usageStats: { today: { sessions: 2 }, lastUpdated: new Date('2026-12-14T08:01:00Z') },
    customizationMatrix: { value: undefined },
    chartPayload: { labels: ['2026-12-13'] },
    efficiencyPayload: { trends: [] },
};

test('a same-day snapshot from this app version restores every slot, with lastUpdated as a Date again', () => {
    const data = parsePanelSnapshot(serializePanelSnapshot('0.3.1', '2026-12-14', FULL), EXPECTED);
    assert.ok(data);
    assert.deepEqual(data.chartPayload, FULL.chartPayload);
    assert.deepEqual(data.efficiencyPayload, FULL.efficiencyPayload);
    assert.deepEqual(data.customizationMatrix, { value: undefined });
    assert.ok((data.stats as { lastUpdated: unknown }).lastUpdated instanceof Date);
    assert.equal(((data.usageStats as { lastUpdated: Date }).lastUpdated).toISOString(), '2026-12-14T08:01:00.000Z');
});

test('from an earlier day only the Chart and Efficiency history is kept: the rest would show yesterday as today', () => {
    const data = parsePanelSnapshot(serializePanelSnapshot('0.3.1', '2026-12-13', FULL), EXPECTED);
    assert.ok(data);
    assert.deepEqual(Object.keys(data).sort(), ['chartPayload', 'efficiencyPayload']);
});

test('a snapshot from another app version, another format version or a torn file is not used', () => {
    assert.equal(parsePanelSnapshot(serializePanelSnapshot('0.3.0', '2026-12-14', FULL), EXPECTED), undefined);
    const text = serializePanelSnapshot('0.3.1', '2026-12-14', FULL);
    assert.equal(parsePanelSnapshot(text.replace('"version":1', '"version":999'), EXPECTED), undefined);
    assert.equal(parsePanelSnapshot(text.slice(0, text.length / 2), EXPECTED), undefined);
    assert.equal(parsePanelSnapshot('[]', EXPECTED), undefined);
});

test('slots of the wrong shape are skipped, not passed on to a view', () => {
    const data = parsePanelSnapshot(serializePanelSnapshot('0.3.1', '2026-12-14', { chartPayload: 'x' as unknown as object, stats: [1] }), EXPECTED);
    assert.deepEqual(data, {});
});

test('write then read round-trips through a temporary file; missing and oversized files read as nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-snapshot-'));
    try {
        const file = path.join(dir, 'panel-snapshot.json');
        assert.equal(await readPanelSnapshot(file, EXPECTED), undefined);
        await writePanelSnapshot(file, serializePanelSnapshot('0.3.1', '2026-12-14', FULL));
        assert.equal(fs.existsSync(`${file}.tmp`), false);
        assert.deepEqual((await readPanelSnapshot(file, EXPECTED))?.chartPayload, FULL.chartPayload);
        fs.truncateSync(file, MAX_PANEL_SNAPSHOT_BYTES + 1);
        assert.equal(await readPanelSnapshot(file, EXPECTED), undefined);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
