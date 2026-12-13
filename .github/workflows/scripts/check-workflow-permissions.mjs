#!/usr/bin/env node
// CI-04 (docs/SECURITY-TESTING.md): least-privilege GITHUB_TOKEN permissions.
//
// Every workflow in .github/workflows must declare a top-level `permissions:`
// block, and that block must be read-only: `{}` or a mapping whose scopes are
// all `read` or `none`. Write scopes belong on the jobs that need them, so a
// job added later starts with a read-only token instead of inheriting writes.
// `read-all` and `write-all` are rejected anywhere: they grant every scope.
//
// A line-based reader is enough here: top-level keys in these files start at
// column 0 and `permissions` is a short, flat mapping. Zero dependencies, so
// the workflow that runs it needs no install step.
//
// Usage: node check-workflow-permissions.mjs [workflows-dir]

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const READ_ONLY = new Set(['read', 'none']);

function stripComment(text) {
  // Workflow permission values never contain '#', so a plain split is safe.
  const i = text.indexOf('#');
  return (i === -1 ? text : text.slice(0, i)).trim();
}

/** Parse `{ a: read, b: none }` / `{}` into [[scope, level], ...]. */
function parseFlowMapping(value) {
  const inner = value.slice(1, -1).trim();
  if (!inner) {
    return [];
  }
  return inner.split(',').map((pair) => {
    const [k, v = ''] = pair.split(':');
    return [k.trim(), v.trim()];
  });
}

/**
 * Check one workflow's source text.
 * @returns {string[]} problems; empty when the file is compliant.
 */
export function checkWorkflow(source) {
  const problems = [];
  const lines = source.replace(/\r\n/g, '\n').split('\n');

  lines.forEach((line, i) => {
    const m = /^\s*permissions:\s*(.*)$/.exec(line);
    if (m && /^(read|write)-all$/.test(stripComment(m[1]))) {
      problems.push(`line ${i + 1}: \`permissions: ${stripComment(m[1])}\` grants every scope; list the scopes needed`);
    }
  });

  const top = lines.findIndex((l) => /^permissions:/.test(l));
  if (top === -1) {
    problems.push('no top-level `permissions:` block; add `permissions: {}` or `permissions:\\n  contents: read`');
    return problems;
  }

  const inline = stripComment(lines[top].slice('permissions:'.length));
  let scopes;
  if (inline) {
    if (/^(read|write)-all$/.test(inline)) {
      return problems; // already reported above
    }
    if (!inline.startsWith('{') || !inline.endsWith('}')) {
      problems.push(`line ${top + 1}: unrecognised top-level permissions value \`${inline}\``);
      return problems;
    }
    scopes = parseFlowMapping(inline).map(([k, v]) => [k, v, top + 1]);
  } else {
    scopes = [];
    for (let i = top + 1; i < lines.length; i++) {
      const raw = lines[i];
      if (/^\S/.test(raw) && !raw.startsWith('#')) {
        break; // next top-level key
      }
      const text = stripComment(raw);
      if (!text) {
        continue;
      }
      const [k, v = ''] = text.split(':');
      scopes.push([k.trim(), v.trim(), i + 1]);
    }
    if (scopes.length === 0) {
      problems.push(`line ${top + 1}: empty top-level \`permissions:\` block; write \`permissions: {}\` to mean no scopes`);
    }
  }

  for (const [scope, level, lineNo] of scopes) {
    if (!READ_ONLY.has(level)) {
      problems.push(
        `line ${lineNo}: top-level \`${scope}: ${level}\` is not read-only; move it to the job(s) that need it`,
      );
    }
  }
  return problems;
}

/** Check every *.yml / *.yaml directly under `dir`. */
export function checkDirectory(dir) {
  const results = [];
  for (const name of readdirSync(dir).sort()) {
    if (!/\.ya?ml$/.test(name)) {
      continue;
    }
    const problems = checkWorkflow(readFileSync(join(dir, name), 'utf8'));
    if (problems.length) {
      results.push({ file: name, problems });
    }
  }
  return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] ?? join(fileURLToPath(new URL('.', import.meta.url)), '..');
  const results = checkDirectory(dir);
  if (results.length === 0) {
    console.log(`All workflows in ${dir} declare read-only top-level permissions.`);
  } else {
    for (const { file, problems } of results) {
      for (const p of problems) {
        // GitHub annotation so the finding shows on the PR's Files tab.
        console.log(`::error file=.github/workflows/${file}::${p}`);
      }
    }
    console.error(`\n${results.length} workflow(s) violate CI-04 least-privilege permissions.`);
    process.exit(1);
  }
}
