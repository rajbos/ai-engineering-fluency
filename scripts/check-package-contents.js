#!/usr/bin/env node
/*
 * check-package-contents.js  (security check DS-03, docs/SECURITY-TESTING.md)
 * ------------------------------------------------------------------------
 * List the files a package would ship and fail when any of them should not:
 * secrets (.env, keys, certificates), source maps, TypeScript sources, tests
 * and fixtures, dev config (lockfiles, tsconfig, lint baselines), junk
 * (.git, OS files, logs, databases, nested packages), bundled node_modules, or
 * a single file over the size cap.
 *
 * The list comes from what actually ships, so it honours exactly the same
 * rules as the real package:
 *   vscode       `vsce ls --no-dependencies` (via the @vscode/vsce API):
 *                .vscodeignore and package.json `files`.
 *   npm          `npm pack --dry-run --json --ignore-scripts`: package.json
 *                `files` and .npmignore.
 *   desktop      the header of the app.asar electron-builder packed into
 *                release/<platform>-unpacked/resources (run after `pack`/`dist`;
 *                read as bytes, Electron is never started). Its production
 *                node_modules are expected.
 *   copilot-app  the git-tracked files of the plugin folder, which is what a
 *                marketplace install copies. Its tests are expected: the plugin
 *                has no ignore mechanism and CI runs them in place.
 *
 * Dependency-free (Node built-ins; `vscode` mode loads the project's own vsce).
 * Run it after the build, from the package folder:
 *
 *   node ../scripts/check-package-contents.js <vscode|npm|desktop|copilot-app> [--dir <folder>] [--json]
 *
 * Exit codes: 0 ok · 1 forbidden file(s) found · 2 usage or listing error.
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const MiB = 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 8 * MiB;

// Each rule: an id, why it must not ship, and a test on the package-relative
// POSIX path split into lower-cased segments (last segment = base name).
const RULES = [
  {
    id: 'secret',
    reason: 'environment file, private key or credential store',
    test: (segs, base) =>
      base === '.env' || base.startsWith('.env.') ||
      /\.(pem|key|p12|pfx|jks|keystore|ppk)$/.test(base) ||
      /^id_(rsa|dsa|ecdsa|ed25519)/.test(base) ||
      base === '.npmrc' || base === '.yarnrc' || base === '.netrc',
  },
  {
    id: 'source-map',
    reason: 'source map (debug-only; points at sources the package does not ship)',
    test: (segs, base) => base.endsWith('.map'),
  },
  {
    id: 'typescript-source',
    reason: 'TypeScript source (only compiled output and .d.ts ship)',
    test: (segs, base) => /\.(ts|tsx|mts|cts)$/.test(base) && !/\.d\.(ts|mts|cts)$/.test(base),
  },
  {
    id: 'test',
    reason: 'test file, fixture or coverage output',
    test: (segs, base) =>
      segs.slice(0, -1).some((s) =>
        ['test', 'tests', '__tests__', '__mocks__', 'fixtures', '__fixtures__', '.test-fixtures', '.vscode-test', 'coverage', '.nyc_output'].includes(s)) ||
      /\.(test|spec)\.[a-z0-9]+$/.test(base),
  },
  {
    id: 'dev-config',
    reason: 'development-only config',
    test: (segs, base) =>
      ['pnpm-workspace.yaml', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', '.node-version', '.nvmrc',
        'lint-baseline.json', '.editorconfig', '.gitignore', '.gitattributes', '.npmignore', '.vscodeignore',
        '.dockerignore', 'dockerfile', 'docker-compose.yml'].includes(base) ||
      /^tsconfig.*\.json$/.test(base) || /^(eslint|stylelint|stryker)\.config\./.test(base) || base.startsWith('.eslintrc'),
  },
  {
    id: 'junk',
    reason: 'repository, editor or OS artefact, log, database or nested package',
    test: (segs, base) =>
      segs.slice(0, -1).some((s) => ['.git', '.github', '.vscode', '.idea'].includes(s)) ||
      ['.ds_store', 'thumbs.db'].includes(base) ||
      /\.(log|vsix|tgz|db|sqlite|sqlite3|db-wal|db-shm)$/.test(base),
  },
  {
    id: 'node-modules',
    reason: 'bundled node_modules (dependencies are bundled at build time)',
    test: (segs) => segs.slice(0, -1).includes('node_modules'),
  },
];

// What each kind of package may ship that the rules would otherwise reject.
const MODE_EXEMPT_RULES = {
  vscode: [],
  npm: [],
  desktop: ['node-modules'],
  'copilot-app': ['test'],
};
const MODES = Object.keys(MODE_EXEMPT_RULES);

/**
 * Check a file list. `files` is `[{ path, size }]` with package-relative paths
 * (either separator). `options.exemptRules` lists rule ids to skip. Returns
 * `[{ path, rule, reason }]`, sorted by path, then rule.
 */
function findViolations(files, options = {}) {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const exempt = new Set(options.exemptRules ?? []);
  const violations = [];
  for (const file of files) {
    const rel = String(file.path).replace(/\\/g, '/').replace(/^\.\//, '');
    const segs = rel.toLowerCase().split('/').filter(Boolean);
    const base = segs[segs.length - 1] ?? '';
    for (const rule of RULES) {
      if (!exempt.has(rule.id) && rule.test(segs, base)) {
        violations.push({ path: rel, rule: rule.id, reason: rule.reason });
      }
    }
    if (typeof file.size === 'number' && file.size > maxFileBytes) {
      violations.push({
        path: rel,
        rule: 'size',
        reason: `${(file.size / MiB).toFixed(1)} MiB exceeds the ${(maxFileBytes / MiB).toFixed(1)} MiB per-file cap`,
      });
    }
  }
  return violations.sort((a, b) => a.path.localeCompare(b.path) || a.rule.localeCompare(b.rule));
}

/**
 * How to run npm without a shell (CL-01): npm is a .cmd shim on Windows, which Node will not spawn
 * without one, so run npm's own entry point with the current Node binary when it can be found.
 */
function npmCommand() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), // Windows layout
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), // POSIX layout
  ];
  const cli = candidates.find((candidate) => fs.existsSync(candidate));
  if (cli) { return { command: process.execPath, prefix: [cli] }; }
  if (process.platform === 'win32') { throw new Error(`cannot find npm-cli.js next to ${process.execPath}`); }
  return { command: 'npm', prefix: [] };
}

/** Files `npm pack` would put in the tarball, without running lifecycle scripts. */
function listNpmPackFiles(dir) {
  const npm = npmCommand();
  const result = spawnSync(npm.command, [...npm.prefix, 'pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 64 * MiB,
  });
  if (result.error) { throw new Error(`npm pack failed to start: ${result.error.message}`); }
  if (result.status !== 0) { throw new Error(`npm pack exited ${result.status}: ${(result.stderr || '').trim()}`); }
  // npm may print notices before the JSON; the JSON array starts at the first '['.
  const start = result.stdout.indexOf('[');
  const parsed = JSON.parse(result.stdout.slice(start));
  return parsed[0].files.map((f) => ({ path: f.path, size: f.size }));
}

/** Files `vsce package --no-dependencies` would put in the VSIX. */
async function listVsceFiles(dir) {
  let vsce;
  try {
    vsce = require(require.resolve('@vscode/vsce', { paths: [dir] }));
  } catch (err) {
    throw new Error(`cannot load @vscode/vsce from ${dir} (run pnpm install): ${err.message}`);
  }
  const rels = await vsce.listFiles({ cwd: dir, packageManager: vsce.PackageManager.None });
  return rels.map((rel) => ({ path: rel, size: fs.statSync(path.join(dir, rel)).size }));
}

/**
 * Files inside an asar archive, read from its JSON header without loading the
 * archive or starting Electron. Layout: UInt32 4, UInt32 header pickle size,
 * UInt32 payload size, UInt32 JSON length, then the JSON.
 */
function listAsarFiles(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const head = Buffer.alloc(16);
    if (fs.readSync(fd, head, 0, 16, 0) !== 16 || head.readUInt32LE(0) !== 4) {
      throw new Error(`${asarPath} is not an asar archive`);
    }
    const length = head.readUInt32LE(12);
    const json = Buffer.alloc(length);
    if (fs.readSync(fd, json, 0, length, 16) !== length) { throw new Error(`${asarPath} has a truncated header`); }
    return asarHeaderFiles(JSON.parse(json.toString('utf8')));
  } finally {
    fs.closeSync(fd);
  }
}

/** Flatten an asar JSON header into `[{ path, size }]` (symlinks are listed with size 0). */
function asarHeaderFiles(header) {
  const files = [];
  const walk = (dir, prefix) => {
    for (const [name, node] of Object.entries(dir.files || {})) {
      const p = prefix ? `${prefix}/${name}` : name;
      if (node.files) { walk(node, p); }
      else { files.push({ path: p, size: Number(node.size) || 0 }); }
    }
  };
  walk(header, '');
  return files;
}

/** The app.asar electron-builder left in `<dir>/release/<platform>-unpacked/resources`. */
function findPackagedAsar(dir) {
  const release = path.join(dir, 'release');
  const candidates = fs.existsSync(release)
    ? fs.readdirSync(release)
      .filter((name) => name.endsWith('-unpacked'))
      .map((name) => path.join(release, name, 'resources', 'app.asar'))
      .filter((p) => fs.existsSync(p))
    : [];
  if (candidates.length !== 1) {
    throw new Error(`expected one release/*-unpacked/resources/app.asar in ${dir}, found ${candidates.length} (run pnpm run pack or dist first)`);
  }
  return candidates[0];
}

/** Git-tracked files under `dir` (what a marketplace install of a plugin folder copies). */
function listGitFiles(dir) {
  const result = spawnSync('git', ['ls-files', '-z', '--', '.'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * MiB });
  if (result.error) { throw new Error(`git ls-files failed to start: ${result.error.message}`); }
  if (result.status !== 0) { throw new Error(`git ls-files exited ${result.status}: ${(result.stderr || '').trim()}`); }
  return result.stdout.split('\0').filter(Boolean).map((rel) => {
    let size = 0;
    try { size = fs.statSync(path.join(dir, rel)).size; } catch { /* deleted in the working tree */ }
    return { path: rel, size };
  });
}

async function listFiles(mode, dir) {
  switch (mode) {
    case 'vscode': return listVsceFiles(dir);
    case 'npm': return listNpmPackFiles(dir);
    case 'desktop': return listAsarFiles(findPackagedAsar(dir));
    case 'copilot-app': return listGitFiles(dir);
    default: throw new Error(`unknown mode: ${mode}`);
  }
}

function parseArgs(argv) {
  const args = { mode: undefined, dir: process.cwd(), json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { args.json = true; }
    else if (a === '--dir') { args.dir = path.resolve(argv[++i] ?? ''); }
    else if (!args.mode) { args.mode = a; }
    else { throw new Error(`unexpected argument: ${a}`); }
  }
  if (!MODES.includes(args.mode)) {
    throw new Error(`usage: check-package-contents.js <${MODES.join('|')}> [--dir <folder>] [--json]`);
  }
  return args;
}

async function main(argv) {
  let args;
  let files;
  try {
    args = parseArgs(argv);
    files = await listFiles(args.mode, args.dir);
  } catch (err) {
    process.stderr.write(`check-package-contents: ${err.message}\n`);
    return 2;
  }
  const violations = findViolations(files, { exemptRules: MODE_EXEMPT_RULES[args.mode] });
  const label = `${args.mode} package in ${path.relative(process.cwd(), args.dir) || '.'}`;
  if (args.json) {
    process.stdout.write(JSON.stringify({ files: files.length, violations }, null, 2) + '\n');
  } else if (violations.length === 0) {
    process.stdout.write(`check-package-contents: ${files.length} file(s) in the ${label}, none forbidden.\n`);
  } else {
    process.stderr.write(`check-package-contents: ${violations.length} forbidden file(s) in the ${label}:\n`);
    for (const v of violations) { process.stderr.write(`  ${v.path}  [${v.rule}] ${v.reason}\n`); }
    process.stderr.write('Exclude them (.vscodeignore, package.json "files", .npmignore, electron-builder "files"), or stop producing or committing them.\n');
  }
  return violations.length === 0 ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = {
  findViolations, listFiles, listNpmPackFiles, listVsceFiles, listAsarFiles, asarHeaderFiles, findPackagedAsar, listGitFiles,
  parseArgs, main, RULES, MODES, MODE_EXEMPT_RULES, DEFAULT_MAX_FILE_BYTES,
};
