import test from 'node:test';
import * as assert from 'node:assert/strict';
import { PANEL_UPDATE_COMMANDS, canPushPanelUpdate, panelPageUrl } from '../panelUpdate';

test('the panels whose views handle an update message, and the message each handles', () => {
    assert.deepEqual(PANEL_UPDATE_COMMANDS, {
        details: 'updateStats',
        environmental: 'updateStats',
        chart: 'updateChartData',
        usage: 'updateStats',
    });
});

test('an update is pushed only while the window shows that panel\'s own page', () => {
    assert.equal(canPushPanelUpdate('chart', panelPageUrl('chart')), true);
    assert.equal(canPushPanelUpdate('details', 'app://panel/details'), true);
});

test('not pushed to the loading screen, an error page or another panel: the message would be lost there', () => {
    assert.equal(canPushPanelUpdate('chart', 'data:text/html;charset=utf-8,%3Chtml%3E'), false);
    assert.equal(canPushPanelUpdate('chart', 'app://panel/details'), false);
    assert.equal(canPushPanelUpdate('chart', ''), false);
    assert.equal(canPushPanelUpdate('chart', 'app://panel/chart/extra'), false);
});

test('panels with no update handler are never pushed to, so they are reloaded instead', () => {
    for (const panel of ['efficiency', 'diagnostics', 'maturity', 'fluency-level-viewer']) {
        assert.equal(canPushPanelUpdate(panel, panelPageUrl(panel)), false, panel);
    }
});

test('object prototype names are not mistaken for panels', () => {
    assert.equal(canPushPanelUpdate('constructor', 'app://panel/constructor'), false);
    assert.equal(canPushPanelUpdate('__proto__', 'app://panel/__proto__'), false);
});
