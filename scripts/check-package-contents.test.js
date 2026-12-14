#!/usr/bin/env node
'use strict';

/**
 * Unit tests for scripts/check-package-contents.js (DS-03).
 *
 * Run with:  node --test scripts/check-package-contents.test.js
 * Uses synthetic file lists and a throwaway temp package only.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findViolations, listNpmPackFiles, parseArgs, DEFAULT_MAX_FILE_BYTES } = require('./check-package-contents.js');

const SCRIPT = path.join(__dirname, 'check-package-contents.js');
const rules = (p, size = 10) => findViolations([{ path: p, size }]).map((v) => v.rule);

test('a typical shipped bundle passes', () => {
  const files = [
    'package.json', 'README.md', 'LICENSE', 'CHANGELOG.md', 'package.nls.json',
    'dist/extension.js', 'dist/sql-wasm.wasm', 'dist/webview/chart.js', 'dist/webview/codicons/codicon.css',
    'dist/lib/session.d.ts', 'dist/lib/session.d.mts', 'lib/index.d.ts', 'media/logo.png',
    'dist/badge-app/fluency/assets/sample.json', 'dist/latest.js', 'dist/contest.js', 'dist/testimonials.png',
  ].map((p) => ({ path: p, size: 1000 }));
  assert.deepEqual(findViolations(files), []);
});

test('secrets: .env files, keys, certificate stores and registry credentials', () => {
  for (const p of ['.env', 'config/.env', '.env.local', '.env.example', 'certs/server.pem', 'server.key',
    'signing.p12', 'cert.PFX', 'release.keystore', 'android.jks', 'putty.ppk', '.ssh/id_rsa', 'id_ed25519.pub',
    '.npmrc', 'sub/.yarnrc', '.netrc']) {
    assert.ok(rules(p).includes('secret'), p);
  }
  assert.ok(!rules('dist/environment.js').includes('secret'));
  assert.ok(!rules('docs/keyboard.md').includes('secret'));
});

test('source maps, including declaration maps', () => {
  assert.deepEqual(rules('dist/extension.js.map'), ['source-map']);
  assert.deepEqual(rules('lib/app.d.ts.map'), ['source-map']);
  assert.deepEqual(rules('dist/maps.js'), []);
});

test('TypeScript sources fail, declaration files pass', () => {
  for (const p of ['src/app.ts', 'x.tsx', 'y.mts', 'z.cts']) { assert.deepEqual(rules(p), ['typescript-source'], p); }
  for (const p of ['lib/app.d.ts', 'lib/app.d.mts', 'lib/app.d.cts']) { assert.deepEqual(rules(p), [], p); }
});

test('tests, fixtures and coverage output', () => {
  for (const p of ['lib/test/app.test.js', 'test/helper.js', 'tests/a.js', 'src/__tests__/a.js', '__mocks__/fs.js',
    'fixtures/session.json', 'a/__fixtures__/b.json', '.test-fixtures/x.json', '.vscode-test/user/x', 'coverage/lcov.info',
    '.nyc_output/a.json', 'dist/foo.test.js', 'dist/foo.spec.mjs']) {
    assert.ok(rules(p).includes('test'), p);
  }
  // A file merely named "test" or containing the word is not a test directory.
  assert.deepEqual(rules('dist/test'), []);
  assert.deepEqual(rules('dist/latest.js'), []);
});

test('development-only config', () => {
  for (const p of ['pnpm-workspace.yaml', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', '.node-version', '.nvmrc',
    'lint-baseline.json', 'tsconfig.json', 'tsconfig.lib.json', 'eslint.config.mjs', '.eslintrc.json',
    'stryker.config.mjs', 'stylelint.config.js', '.gitignore', '.npmignore', '.vscodeignore', 'Dockerfile', 'docker-compose.yml']) {
    assert.deepEqual(rules(p), ['dev-config'], p);
  }
});

test('repository, editor and OS junk, logs, databases and nested packages', () => {
  for (const p of ['node_modules/a/index.js', '.git/HEAD', '.github/workflows/x.yml', '.vscode/settings.json', '.idea/x.xml',
    '.DS_Store', 'media/Thumbs.db', 'debug.log', 'old.vsix', 'pkg-1.0.0.tgz', 'data.db', 'data.sqlite', 'data.db-wal']) {
    assert.ok(rules(p).includes('junk'), p);
  }
});

test('Windows separators and ./ prefixes are normalised', () => {
  assert.deepEqual(findViolations([{ path: '.\\lib\\test\\a.test.js', size: 1 }]).map((v) => v.path), ['lib/test/a.test.js']);
});

test('per-file size cap: at the cap passes, over it fails, and the cap is configurable', () => {
  assert.deepEqual(rules('dist/extension.js', DEFAULT_MAX_FILE_BYTES), []);
  assert.deepEqual(rules('dist/extension.js', DEFAULT_MAX_FILE_BYTES + 1), ['size']);
  assert.deepEqual(findViolations([{ path: 'a.js', size: 2048 }], { maxFileBytes: 1024 }).map((v) => v.rule), ['size']);
});

test('a file can break several rules and results are sorted by path, then rule', () => {
  const v = findViolations([{ path: 'z/.env', size: 1 }, { path: 'test/a.test.ts', size: 1 }]);
  assert.deepEqual(v.map((x) => `${x.path}:${x.rule}`), ['test/a.test.ts:test', 'test/a.test.ts:typescript-source', 'z/.env:secret']);
});

test('parseArgs requires a known mode', () => {
  assert.equal(parseArgs(['npm']).mode, 'npm');
  assert.equal(parseArgs(['vscode', '--json']).json, true);
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(['zip']), /usage/);
  assert.throws(() => parseArgs(['npm', 'extra']), /unexpected/);
});

function makeTempPackage(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds03-pkg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ds03-fixture', version: '0.0.0', files: ['dist'] }));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

test('npm mode lists what npm pack would ship and fails the CLI on a planted sentinel', (t) => {
  const dir = makeTempPackage(t, {
    'dist/index.js': 'module.exports = 1;\n',
    'dist/index.js.map': '{}',
    'dist/test/index.test.js': '',
    'src/index.ts': 'export {};\n', // outside "files": must not be listed
  });
  const listed = listNpmPackFiles(dir).map((f) => f.path).sort();
  assert.deepEqual(listed, ['dist/index.js', 'dist/index.js.map', 'dist/test/index.test.js', 'package.json']);

  const bad = spawnSync(process.execPath, [SCRIPT, 'npm', '--dir', dir, '--json'], { encoding: 'utf8' });
  assert.equal(bad.status, 1, bad.stderr);
  assert.deepEqual(JSON.parse(bad.stdout).violations.map((v) => v.path), ['dist/index.js.map', 'dist/test/index.test.js']);

  fs.rmSync(path.join(dir, 'dist', 'index.js.map'));
  fs.rmSync(path.join(dir, 'dist', 'test'), { recursive: true });
  const good = spawnSync(process.execPath, [SCRIPT, 'npm', '--dir', dir], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /2 file\(s\).*none forbidden/);
});

test('a usage error exits 2', () => {
  const r = spawnSync(process.execPath, [SCRIPT, 'zip'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
});
