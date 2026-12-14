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
const {
  findViolations, listNpmPackFiles, listAsarFiles, asarHeaderFiles, findPackagedAsar, listGitFiles, parseArgs,
  MODE_EXEMPT_RULES, DEFAULT_MAX_FILE_BYTES,
} = require('./check-package-contents.js');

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
  for (const p of ['.git/HEAD', '.github/workflows/x.yml', '.vscode/settings.json', '.idea/x.xml',
    '.DS_Store', 'media/Thumbs.db', 'debug.log', 'old.vsix', 'pkg-1.0.0.tgz', 'data.db', 'data.sqlite', 'data.db-wal']) {
    assert.ok(rules(p).includes('junk'), p);
  }
});

test('bundled node_modules is its own rule', () => {
  assert.deepEqual(rules('node_modules/a/index.js'), ['node-modules']);
  assert.deepEqual(rules('dist/node_modules.txt'), []);
});

test('exemptRules skips only the named rules', () => {
  const files = [{ path: 'node_modules/a/index.js', size: 1 }, { path: 'node_modules/a/index.js.map', size: 1 }];
  assert.deepEqual(findViolations(files, { exemptRules: ['node-modules'] }).map((v) => `${v.path}:${v.rule}`),
    ['node_modules/a/index.js.map:source-map']);
});

test('per-mode exemptions: desktop ships its production node_modules, copilot-app its tests, nothing else', () => {
  assert.deepEqual(MODE_EXEMPT_RULES, { vscode: [], npm: [], desktop: ['node-modules'], 'copilot-app': ['test'] });
  // A secret or source map still fails in every mode.
  for (const exemptRules of Object.values(MODE_EXEMPT_RULES)) {
    assert.equal(findViolations([{ path: 'node_modules/x/.env', size: 1 }, { path: 'test/a.js.map', size: 1 }], { exemptRules })
      .filter((v) => v.rule === 'secret' || v.rule === 'source-map').length, 2);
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
  assert.equal(parseArgs(['desktop']).mode, 'desktop');
  assert.equal(parseArgs(['copilot-app']).mode, 'copilot-app');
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

/** A minimal asar archive: the 16-byte prefix, the JSON header, then the file bytes. */
function writeAsar(file, header, payload = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(json.length + 8, 4);
  head.writeUInt32LE(json.length + 4, 8);
  head.writeUInt32LE(json.length, 12);
  fs.writeFileSync(file, Buffer.concat([head, json, payload]));
}

const ASAR_HEADER = {
  files: {
    'package.json': { size: 20, offset: '0' },
    dist: { files: { 'main.js': { size: 900, offset: '20' }, 'main.js.map': { size: 30, offset: '920' } } },
    node_modules: { files: { 'electron-updater': { files: { 'out': { files: { 'main.js': { size: 50, offset: '950' } } } } } } },
    'link.js': { link: 'dist/main.js' },
  },
};

test('asarHeaderFiles flattens nested directories and lists links with size 0', () => {
  assert.deepEqual(asarHeaderFiles(ASAR_HEADER), [
    { path: 'package.json', size: 20 },
    { path: 'dist/main.js', size: 900 },
    { path: 'dist/main.js.map', size: 30 },
    { path: 'node_modules/electron-updater/out/main.js', size: 50 },
    { path: 'link.js', size: 0 },
  ]);
});

test('desktop mode finds the packed app.asar and fails the CLI on a planted source map', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds03-desktop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => findPackagedAsar(dir), /expected one/);
  const resources = path.join(dir, 'release', 'win-unpacked', 'resources');
  fs.mkdirSync(resources, { recursive: true });
  const asar = path.join(resources, 'app.asar');
  writeAsar(asar, ASAR_HEADER, Buffer.alloc(1000));
  assert.equal(findPackagedAsar(dir), asar);
  assert.equal(listAsarFiles(asar).length, 5);

  const bad = spawnSync(process.execPath, [SCRIPT, 'desktop', '--dir', dir, '--json'], { encoding: 'utf8' });
  assert.equal(bad.status, 1, bad.stderr);
  // node_modules is expected in the desktop app; the map is not.
  assert.deepEqual(JSON.parse(bad.stdout).violations.map((v) => `${v.path}:${v.rule}`), ['dist/main.js.map:source-map']);

  const clean = structuredClone(ASAR_HEADER);
  delete clean.files.dist.files['main.js.map'];
  writeAsar(asar, clean);
  const good = spawnSync(process.execPath, [SCRIPT, 'desktop', '--dir', dir], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);
});

test('listAsarFiles rejects a file that is not an asar archive', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds03-asar-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'app.asar');
  fs.writeFileSync(file, 'not an archive at all');
  assert.throws(() => listAsarFiles(file), /not an asar archive/);
});

test('copilot-app mode lists only git-tracked files and allows tests, not secrets', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds03-plugin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'plugin.json'), '{}');
  fs.writeFileSync(path.join(dir, 'test', 'a.test.mjs'), '');
  fs.writeFileSync(path.join(dir, 'untracked.log'), 'never committed, never shipped');
  git('add', 'plugin.json', 'test/a.test.mjs');
  assert.deepEqual(listGitFiles(dir).map((f) => f.path).sort(), ['plugin.json', 'test/a.test.mjs']);

  const good = spawnSync(process.execPath, [SCRIPT, 'copilot-app', '--dir', dir], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);

  fs.writeFileSync(path.join(dir, '.env'), 'SENTINEL=1');
  git('add', '.env');
  const bad = spawnSync(process.execPath, [SCRIPT, 'copilot-app', '--dir', dir, '--json'], { encoding: 'utf8' });
  assert.equal(bad.status, 1, bad.stderr);
  assert.deepEqual(JSON.parse(bad.stdout).violations.map((v) => `${v.path}:${v.rule}`), ['.env:secret']);
});
