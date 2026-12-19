import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { VSCODE_ONLY_INSIGHT_COMMANDS, canDeliverUsageTabImmediately, insightCommandTarget, usageTabMessage } from '../insightCommands';

test('insight card commands that move between the app\'s own views have a target', () => {
    assert.deepEqual(insightCommandTarget('aiEngineeringFluency.showEfficiency'), { kind: 'panel', panel: 'efficiency' });
    const corrections = insightCommandTarget('aiEngineeringFluency.openCorrectionsTab');
    assert.equal(corrections?.kind, 'usageTab');
    assert.deepEqual(usageTabMessage(corrections as Parameters<typeof usageTabMessage>[0]), { command: 'switchTab', tab: 'corrections' });
});

test('a section link and a sessions filter travel with the tab message', () => {
    const tool = insightCommandTarget('aiEngineeringFluency.openToolCuration');
    assert.deepEqual(usageTabMessage(tool as Parameters<typeof usageTabMessage>[0]), { command: 'switchTab', tab: 'health', anchor: 'section-tool-curation' });
    const pressure = insightCommandTarget('aiEngineeringFluency.showContextPressureSessions');
    assert.deepEqual(usageTabMessage(pressure as Parameters<typeof usageTabMessage>[0]), {
        command: 'switchTab', tab: 'sessions', sessionsPreset: { filter: 'nearContextLimit', lookback: 'last30' },
    });
});

test('other command names, including inherited object keys, have no target', () => {
    for (const other of ['workbench.action.chat.open', 'constructor', '__proto__', 'toString', '', undefined, 7, null]) {
        assert.equal(insightCommandTarget(other), undefined, String(other));
    }
});

test('Usage tab deep links wait for a visible, fully loaded page', () => {
    const ready = {
        currentPanel: 'usage',
        url: 'app://panel/usage',
        expectedUrl: 'app://panel/usage',
        visible: true,
        ready: true,
        loading: false,
    };
    assert.equal(canDeliverUsageTabImmediately(ready), true);
    assert.equal(canDeliverUsageTabImmediately({ ...ready, visible: false }), false);
    assert.equal(canDeliverUsageTabImmediately({ ...ready, loading: true }), false);
    assert.equal(canDeliverUsageTabImmediately({ ...ready, ready: false }), false);
    assert.equal(canDeliverUsageTabImmediately({ ...ready, url: 'data:text/html,loading' }), false);
    assert.equal(canDeliverUsageTabImmediately({ ...ready, currentPanel: 'details' }), false);
});

test('every command an insight card can carry is answered or hidden: no dead button is left', () => {
    // The catalog lives in shared src/; read its source for every command id it can put on a card
    // (some are chosen by a function, so the exported definitions alone would miss them).
    const source = fs.readFileSync(path.resolve(process.cwd(), '..', 'src', 'insightsEngine.ts'), 'utf8');
    const commands = new Set([...source.matchAll(/'(aiEngineeringFluency\.\w+|workbench\.[\w.]+|searchMcpExtensions)'/g)].map(match => match[1]));
    assert.ok(commands.size >= 8, 'the scan found too few commands: it is broken');
    for (const command of commands) {
        assert.ok(insightCommandTarget(command) || VSCODE_ONLY_INSIGHT_COMMANDS.includes(command), `${command} is neither handled nor hidden in the desktop app`);
    }
});
