#!/usr/bin/env node
'use strict';

/**
 * Unit tests for scripts/dependency-audit.js (the lockfile-integrity part; the
 * pnpm audit itself needs the registry and is exercised by the workflow).
 *
 * Run with:  node --test scripts/dependency-audit.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findUnfrozenInstalls, checkLockfileIntegrity, listPnpmProjects } = require('./dependency-audit.js');

test('flags pnpm install without --frozen-lockfile', () => {
  const yml = ['steps:', '  - run: pnpm install --ignore-scripts', '  - run: pnpm i'].join('\n');
  assert.deepEqual(findUnfrozenInstalls(yml).map((h) => h.line), [2, 3]);
});

test('accepts --frozen-lockfile and --lockfile-only', () => {
  const yml = [
    '  - run: pnpm install --frozen-lockfile --ignore-scripts',
    '  - run: pnpm install --lockfile-only --ignore-scripts',
    '        (cd "$1" && pnpm install --frozen-lockfile --ignore-scripts)',
  ].join('\n');
  assert.deepEqual(findUnfrozenInstalls(yml), []);
});

test('reads backslash-continued commands as one line', () => {
  const ok = ['    run: pnpm install \\', '      --frozen-lockfile'].join('\n');
  const bad = ['    run: pnpm install \\', '      --ignore-scripts'].join('\n');
  assert.deepEqual(findUnfrozenInstalls(ok), []);
  assert.deepEqual(findUnfrozenInstalls(bad).map((h) => h.line), [1]);
});

test('ignores comments and other pnpm commands', () => {
  const yml = [
    '      # failing `pnpm install --frozen-lockfile` on a missing lockfile; pnpm install fallback',
    '      run: pnpm run install-hooks',
    '      run: pnpm audit --prod',
    '      run: npm ci --ignore-scripts',
  ].join('\n');
  assert.deepEqual(findUnfrozenInstalls(yml), []);
});

test('checkLockfileIntegrity scans workflows and composite actions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-audit-'));
  try {
    fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
    fs.mkdirSync(path.join(root, '.github/actions/setup'), { recursive: true });
    fs.writeFileSync(path.join(root, '.github/workflows/ok.yml'), 'run: pnpm install --frozen-lockfile\n');
    fs.writeFileSync(path.join(root, '.github/actions/setup/action.yml'), 'run: pnpm install\n');
    const errors = checkLockfileIntegrity(root);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^\.github\/actions\/setup\/action\.yml:1:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the repository itself passes the lockfile-integrity check', () => {
  assert.deepEqual(checkLockfileIntegrity(path.resolve(__dirname, '..')), []);
});

test('listPnpmProjects finds the tracked pnpm projects', () => {
  const projects = listPnpmProjects(path.resolve(__dirname, '..'));
  for (const dir of ['vscode-extension', 'cli', 'desktop', 'sharing-server']) {
    assert.ok(projects.includes(dir), `${dir} missing from ${projects.join(', ')}`);
  }
});
