#!/usr/bin/env node
'use strict';

/**
 * Unit tests for the window-isolation (DK-01) part of scripts/validate-desktop-preloads.js.
 *
 * Run with:  node --test scripts/validate-desktop-preloads.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { windowIsolationFindings, checkWindowIsolation, readWindowPreloads } = require('./validate-desktop-preloads.js');

const win = (prefs, ctor = 'BrowserWindow') => `
const w = new ${ctor}({
    width: 600,
    webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
${prefs}
    },
});`;

const ISOLATED = `        contextIsolation: true,\n        nodeIntegration: false,\n        sandbox: true,`;

test('an isolated window passes', () => {
  const { findings, windows } = windowIsolationFindings(win(ISOLATED), 'main.ts');
  assert.deepEqual(findings, []);
  assert.equal(windows, 1);
});

test('sandbox: false, a missing setting and nodeIntegration: true are each reported', () => {
  const sandboxOff = windowIsolationFindings(win(ISOLATED.replace('sandbox: true', 'sandbox: false')), 'main.ts');
  assert.equal(sandboxOff.findings.length, 1);
  assert.match(sandboxOff.findings[0], /main\.ts:2 \(BrowserWindow\): webPreferences must set sandbox: true \(found sandbox: false\)/);

  const missing = windowIsolationFindings(win(`        nodeIntegration: false,\n        sandbox: true,`), 'main.ts');
  assert.deepEqual(missing.findings.map((f) => /must set (\w+)/.exec(f)[1]), ['contextIsolation']);

  const node = windowIsolationFindings(win(ISOLATED.replace('nodeIntegration: false', 'nodeIntegration: true')), 'main.ts');
  assert.match(node.findings[0], /must set nodeIntegration: false \(found nodeIntegration: true\)/);
});

test('settings that re-open Node or weaken origin checks are reported', () => {
  for (const extra of ['nodeIntegrationInSubFrames: true', 'nodeIntegrationInWorker: true', 'webviewTag: true', 'webSecurity: false', 'allowRunningInsecureContent: true']) {
    const { findings } = windowIsolationFindings(win(`${ISOLATED}\n        ${extra},`), 'main.ts');
    assert.equal(findings.length, 1, extra);
    assert.match(findings[0], new RegExp(`must not set ${extra}`));
  }
});

test('preferences the check cannot read are reported, not assumed safe', () => {
  assert.match(windowIsolationFindings('const w = new BrowserWindow({ width: 1 });', 'a.ts').findings[0], /no inline webPreferences/);
  assert.match(windowIsolationFindings('const w = new BrowserWindow(options);', 'a.ts').findings[0], /not an inline object literal/);
  const spread = windowIsolationFindings(win(`${ISOLATED}\n        ...extraPrefs,`), 'a.ts');
  assert.match(spread.findings[0], /spreads another object/);
});

test('BrowserView and WebContentsView are held to the same settings', () => {
  for (const ctor of ['BrowserView', 'WebContentsView']) {
    assert.deepEqual(windowIsolationFindings(win(ISOLATED, ctor), 'a.ts').findings, []);
    assert.equal(windowIsolationFindings(win(ISOLATED.replace('sandbox: true', 'sandbox: false'), ctor), 'a.ts').findings.length, 1);
  }
});

test('the desktop app as checked in: every window is isolated and every preload runs sandboxed', () => {
  const desktopDir = path.join(__dirname, '..', 'desktop');
  const { findings, windows } = checkWindowIsolation(desktopDir);
  assert.deepEqual(findings, []);
  assert.ok(windows >= 2, `expected the panel and Team Server windows, found ${windows}`);
  const fs = require('node:fs');
  const preloads = readWindowPreloads(fs.readFileSync(path.join(desktopDir, 'src', 'main.ts'), 'utf8'));
  assert.ok(preloads.length >= 2);
  assert.ok(preloads.every((p) => p.sandboxed), JSON.stringify(preloads));
});
