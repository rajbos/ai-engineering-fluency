// Tests for check-workflow-permissions.mjs (CI-04). Synthetic workflow text
// only, plus one pass over the repository's real workflows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDirectory, checkWorkflow } from './check-workflow-permissions.mjs';

const job = `jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - run: echo hi
`;

test('accepts contents: read at top level with a job-level write', () => {
  assert.deepEqual(checkWorkflow(`name: x\non: push\npermissions:\n  contents: read\n\n${job}`), []);
});

test('accepts permissions: {} and flow mappings of read/none', () => {
  assert.deepEqual(checkWorkflow(`on: push\npermissions: {}\n${job}`), []);
  assert.deepEqual(checkWorkflow(`on: push\npermissions: { contents: read, issues: none }\n${job}`), []);
});

test('ignores comments inside the top-level block', () => {
  const src = `on: push\npermissions:\n  # why\n# column-0 note\n  contents: read # inline\n${job}`;
  assert.deepEqual(checkWorkflow(src), []);
});

test('rejects a workflow without top-level permissions', () => {
  const problems = checkWorkflow(`on: push\n${job}`);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /no top-level `permissions:`/);
});

test('rejects a top-level write scope, naming the scope and line', () => {
  const problems = checkWorkflow(`on: push\npermissions:\n  contents: read\n  pull-requests: write\n${job}`);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /line 4: top-level `pull-requests: write`/);
});

test('rejects a write scope in a top-level flow mapping', () => {
  assert.equal(checkWorkflow(`on: push\npermissions: { contents: write }\n${job}`).length, 1);
});

test('rejects read-all and write-all at top level and on jobs', () => {
  assert.match(checkWorkflow(`on: push\npermissions: read-all\n${job}`)[0], /grants every scope/);
  assert.match(checkWorkflow(`on: push\npermissions: write-all\n${job}`)[0], /grants every scope/);
  const jobLevel = checkWorkflow(`on: push\npermissions: {}\njobs:\n  a:\n    permissions: write-all\n`);
  assert.equal(jobLevel.length, 1);
  assert.match(jobLevel[0], /line 5/);
});

test('rejects an empty top-level block', () => {
  assert.match(checkWorkflow(`on: push\npermissions:\n${job}`)[0], /empty top-level/);
});

test('handles CRLF line endings', () => {
  assert.deepEqual(checkWorkflow(`on: push\r\npermissions:\r\n  contents: read\r\n${job}`), []);
});

test('checkDirectory reports only offending .yml/.yaml files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci04-'));
  try {
    writeFileSync(join(dir, 'good.yml'), `on: push\npermissions: {}\n${job}`);
    writeFileSync(join(dir, 'bad.yaml'), `on: push\n${job}`);
    writeFileSync(join(dir, 'notes.md'), 'permissions: write-all\n');
    const results = checkDirectory(dir);
    assert.deepEqual(results.map((r) => r.file), ['bad.yaml']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the repository's own workflows comply", () => {
  const dir = fileURLToPath(new URL('..', import.meta.url));
  assert.deepEqual(checkDirectory(dir), []);
});
