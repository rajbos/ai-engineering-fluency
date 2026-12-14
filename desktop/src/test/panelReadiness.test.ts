import test from 'node:test';
import * as assert from 'node:assert/strict';
import { panelDataSlots, panelReadiness, slotStateOf, type DataSlot, type SlotState } from '../panelReadiness';

function states(map: Partial<Record<DataSlot, SlotState>>): (slot: DataSlot) => SlotState {
    return (slot) => map[slot] ?? 'none';
}

test('a slot is fresh with a current value, held with only a held one, none with neither', () => {
    assert.equal(slotStateOf({}, null), 'fresh');
    assert.equal(slotStateOf({}, {}), 'fresh');
    assert.equal(slotStateOf(null, {}), 'held');
    assert.equal(slotStateOf(null, null), 'none');
    // The customization matrix's `{ value: undefined }` is a result, not a missing one.
    assert.equal(slotStateOf({ value: undefined }, null), 'fresh');
});

test('after a refresh, Chart, Efficiency and Usage Analysis open on held data instead of the loader', () => {
    for (const [panel, slot] of [['chart', 'chart'], ['efficiency', 'efficiency'], ['usage', 'usage']] as const) {
        assert.equal(panelReadiness(panel, states({ [slot]: 'held' })), 'held', panel);
        assert.equal(panelReadiness(panel, states({ [slot]: 'fresh' })), 'fresh', panel);
        assert.equal(panelReadiness(panel, states({})), 'none', panel);
    }
});

test('Fluency Score needs both usage and customization data, and is as ready as the less ready one', () => {
    assert.deepEqual(panelDataSlots('maturity'), ['usage', 'customization']);
    assert.equal(panelReadiness('maturity', states({ usage: 'fresh', customization: 'fresh' })), 'fresh');
    assert.equal(panelReadiness('maturity', states({ usage: 'fresh', customization: 'held' })), 'held');
    assert.equal(panelReadiness('maturity', states({ usage: 'held', customization: 'fresh' })), 'held');
    assert.equal(panelReadiness('maturity', states({ usage: 'held' })), 'none');
});

test('panels that read no session data are always ready', () => {
    assert.equal(panelReadiness('fluency-level-viewer', states({})), 'fresh');
    assert.deepEqual(panelDataSlots('not-a-panel'), []);
});
