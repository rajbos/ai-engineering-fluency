#!/usr/bin/env node
'use strict';

/**
 * CI-06 dependency gate (docs/SECURITY-TESTING.md): complements dependency-review
 * and Dependabot with two checks over every pnpm project in the repository.
 *
 *  1. Lockfile integrity: every `pnpm install` in .github/workflows/ and
 *     .github/actions/ runs with `--frozen-lockfile` (or `--lockfile-only`, which
 *     only rewrites the lockfile and installs nothing), so CI never installs a
 *     dependency tree that differs from the reviewed pnpm-lock.yaml.
 *  2. Advisories: `pnpm audit --audit-level=high --prod` in each directory that
 *     has a tracked pnpm-lock.yaml. Only high/critical advisories in shipped
 *     (production) dependencies fail; dev-only and moderate findings are left to
 *     Dependabot so the gate stays quiet enough to keep.
 *
 * pnpm audit reads the lockfile, so no install is needed. Run with:
 *   node scripts/dependency-audit.js            # both checks
 *   node scripts/dependency-audit.js --lockfile # lockfile-integrity check only (offline)
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const WORKFLOW_DIRS = ['.github/workflows', '.github/actions'];
const AUDIT_ARGS = ['audit', '--audit-level=high', '--prod'];

const PNPM_INSTALL = /\bpnpm\s+(?:install|i)(?=\s|$)/;
const LOCKFILE_FLAG = /--(?:frozen-lockfile|lockfile-only)\b/;

/**
 * Returns the `pnpm install` lines in YAML `text` that can change the lockfile,
 * as `{ line, text }` (1-based). Comment lines are ignored; a command continued
 * with a trailing backslash is read as one logical line.
 */
function findUnfrozenInstalls(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let logical = lines[i];
    while (/\\\s*$/.test(logical) && i + 1 < lines.length) {
      i++;
      logical = logical.replace(/\\\s*$/, ' ') + lines[i];
    }
    const code = logical.trimStart();
    if (code.startsWith('#')) { continue; }
    if (PNPM_INSTALL.test(code) && !LOCKFILE_FLAG.test(code)) {
      out.push({ line: start + 1, text: lines[start].trim() });
    }
  }
  return out;
}

/** Lists workflow and composite-action YAML files under `root`, relative to it. */
function listWorkflowFiles(root) {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) { return; }
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = path.posix.join(rel, entry.name);
      if (entry.isDirectory()) { walk(child); }
      else if (/\.ya?ml$/i.test(entry.name)) { out.push(child); }
    }
  };
  WORKFLOW_DIRS.forEach(walk);
  return out.sort();
}

/** Directories (relative to the repo root) holding a git-tracked pnpm-lock.yaml. */
function listPnpmProjects(root) {
  const tracked = execFileSync('git', ['ls-files', '--', '*pnpm-lock.yaml'], { cwd: root, encoding: 'utf8' });
  return tracked.split('\n')
    .map((f) => f.trim())
    .filter((f) => path.posix.basename(f) === 'pnpm-lock.yaml')
    .map((f) => path.posix.dirname(f))
    .sort();
}

function checkLockfileIntegrity(root) {
  const errors = [];
  for (const file of listWorkflowFiles(root)) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const hit of findUnfrozenInstalls(text)) {
      errors.push(`${file}:${hit.line}: 'pnpm install' without --frozen-lockfile can install a tree that differs from pnpm-lock.yaml: ${hit.text}`);
    }
  }
  return errors;
}

function runAudits(root, projects) {
  const failed = [];
  for (const dir of projects) {
    console.log(`::group::pnpm ${AUDIT_ARGS.join(' ')} (${dir})`);
    // pnpm is a .cmd shim on Windows, which Node will not spawn directly. Start cmd.exe
    // with fixed arguments instead of a shell option (CL-01): nothing here is
    // built from input, and /d skips AutoRun commands.
    const win = process.platform === 'win32';
    const res = win
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'pnpm', ...AUDIT_ARGS], { cwd: path.join(root, dir), stdio: 'inherit' })
      : spawnSync('pnpm', AUDIT_ARGS, { cwd: path.join(root, dir), stdio: 'inherit' });
    console.log('::endgroup::');
    if (res.status !== 0) { failed.push(dir); }
  }
  return failed;
}

function main(argv) {
  const lockfileOnly = argv.includes('--lockfile');
  let ok = true;

  const lockErrors = checkLockfileIntegrity(REPO_ROOT);
  for (const e of lockErrors) { console.log(`::error::${e}`); }
  if (lockErrors.length) { ok = false; }
  else { console.log('Lockfile integrity: every pnpm install in CI uses --frozen-lockfile.'); }

  if (!lockfileOnly) {
    const projects = listPnpmProjects(REPO_ROOT);
    if (projects.length === 0) {
      console.log('::error::No tracked pnpm-lock.yaml found; the audit would prove nothing.');
      ok = false;
    }
    const failed = runAudits(REPO_ROOT, projects);
    for (const dir of failed) {
      console.log(`::error::pnpm audit found high/critical advisories in production dependencies of ${dir} (or could not reach the registry). Upgrade or override the package; see the log group above.`);
    }
    if (failed.length) { ok = false; }
    else if (projects.length) { console.log(`pnpm audit: no high/critical production advisories in ${projects.join(', ')}.`); }
  }
  return ok ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { findUnfrozenInstalls, listWorkflowFiles, listPnpmProjects, checkLockfileIntegrity };
