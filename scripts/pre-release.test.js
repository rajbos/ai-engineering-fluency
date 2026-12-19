#!/usr/bin/env node
'use strict';

/**
 * Unit tests for scripts/pre-release.js.
 *
 * Run with:  node --test scripts/pre-release.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { updateContributingChecklist } = require('./pre-release');

const ROOT = path.join(__dirname, '..');

function withTempCopy(content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-release-test-'));
  try {
    const file = path.join(dir, 'CONTRIBUTING.md');
    fs.writeFileSync(file, content, 'utf8');
    fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('updateContributingChecklist keeps every section of the real CONTRIBUTING.md except the checklist', () => {
  const original = fs.readFileSync(path.join(ROOT, 'CONTRIBUTING.md'), 'utf8');
  withTempCopy(original, (file) => {
    updateContributingChecklist(file, '9.9.9');
    const updated = fs.readFileSync(file, 'utf8');

    // The generated section ends at the next level-two heading, so guidance in its
    // own section must survive a pre-release run.
    assert.match(updated, /## Release Screenshots/);
    assert.match(updated, /scripts\/capture-screenshots\.ps1/);
    assert.match(updated, /aiEngineeringFluency\.sampleDataDirectory/);

    const headings = (text) => text.match(/^## .+$/gm);
    assert.deepEqual(headings(updated), headings(original));
  });
});

test('updateContributingChecklist replaces only the checklist section body', () => {
  const content = [
    '# Contributing',
    '',
    '## Pre-Release Checklist',
    '',
    'stale checklist text',
    '',
    '## Release Screenshots',
    '',
    'screenshot guidance',
    '',
    '## Release Process',
    '',
  ].join('\n');
  withTempCopy(content, (file) => {
    updateContributingChecklist(file, '1.2.3');
    const updated = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(updated, /stale checklist text/);
    assert.match(updated, /- \[ \] Version bumped/);
    assert.match(updated, /## Release Screenshots\n\nscreenshot guidance\n/);
    assert.match(updated, /## Release Process/);
  });
});
