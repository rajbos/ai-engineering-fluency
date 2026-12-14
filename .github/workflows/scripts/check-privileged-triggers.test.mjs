// node --test .github/workflows/scripts/check-privileged-triggers.test.mjs
// Synthetic workflow text only; the last test runs the gate on the real directory.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOWLIST, checkDirectory, checkWorkflow, parseTriggers } from "./check-privileged-triggers.mjs";

const ALLOW = { "ok.yml": { triggers: ["workflow_run"], reason: "Posts a comment from trusted code." } };

test("parses block, list, flow-sequence, scalar and quoted forms", () => {
  assert.deepEqual(parseTriggers("on:\n  push:\n    branches: [main]\n  pull_request_target:\n    types: [opened]\njobs: {}\n"), ["push", "pull_request_target"]);
  assert.deepEqual(parseTriggers("on:\n  - push\n  - issue_comment\n"), ["push", "issue_comment"]);
  assert.deepEqual(parseTriggers("on: [push, workflow_run]\n"), ["push", "workflow_run"]);
  assert.deepEqual(parseTriggers("on: pull_request_target\n"), ["pull_request_target"]);
  assert.deepEqual(parseTriggers('"on":\n  "issue_comment":\n    types: [created]\n'), ["issue_comment"]);
  assert.deepEqual(parseTriggers("on: { workflow_run: { workflows: [CI] } }\n"), ["workflow_run"]);
});

test("ignores trigger names in comments, nested keys and other top-level keys", () => {
  const text = [
    "# This is pull_request, not pull_request_target.",
    "on:",
    "  pull_request:  # never workflow_run",
    "    types: [opened]",
    "    # issue_comment:",
    "env:",
    "  workflow_run: nope",
    "jobs: {}",
  ].join("\n");
  assert.deepEqual(parseTriggers(text), ["pull_request"]);
});

test("fails a privileged trigger that is not allowlisted", () => {
  const problems = checkWorkflow("new.yml", "on:\n  pull_request_target:\njobs: {}\n", ALLOW);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /new\.yml: uses pull_request_target/);
});

test("passes an allowlisted trigger that checks out the default branch", () => {
  const text = "on:\n  workflow_run:\n    workflows: [CI]\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@x\n";
  assert.deepEqual(checkWorkflow("ok.yml", text, ALLOW), []);
});

test("fails a privileged trigger the allowlist entry does not name", () => {
  const problems = checkWorkflow("ok.yml", "on:\n  workflow_run:\n  issue_comment:\n", ALLOW);
  assert.deepEqual(problems, ["ok.yml: uses issue_comment, which its allowlist entry does not name."]);
});

test("fails an entry with no reason", () => {
  const problems = checkWorkflow("ok.yml", "on: workflow_run\n", { "ok.yml": { triggers: ["workflow_run"], reason: " " } });
  assert.deepEqual(problems, ["ok.yml: allowlist entry has no reason."]);
});

test("fails a stale entry whose workflow dropped the trigger", () => {
  assert.match(checkWorkflow("ok.yml", "on: pull_request\n", ALLOW)[0], /uses no privileged trigger/);
});

for (const [name, line] of [
  ["ref from the PR head", "        ref: ${{ github.event.pull_request.head.sha }}"],
  ["ref from the workflow_run head", "        ref: ${{ github.event.workflow_run.head_sha }}"],
  ["ref from head_ref", "        ref: ${{ github.head_ref }}"],
  ["fetch of refs/pull", "        run: git fetch origin refs/pull/1/head"],
  ["gh pr checkout", "        run: gh pr checkout 1"],
]) {
  test(`fails a privileged workflow that pulls in PR code: ${name}`, () => {
    const text = `on: workflow_run\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@x\n        with:\n${line}\n`;
    const problems = checkWorkflow("ok.yml", text, ALLOW);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /^ok\.yml:\d+: checks out or fetches the PR head/);
  });
}

test("does not flag a PR-head checkout under plain pull_request", () => {
  const text = "on: pull_request\njobs:\n  a:\n    steps:\n      - run: gh pr checkout 1\n";
  assert.deepEqual(checkWorkflow("pr.yml", text, ALLOW), []);
});

test("directory check reports an allowlisted file that does not exist", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ci02-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "plain.yml"), "on: push\n");
  assert.deepEqual(checkDirectory(dir, ALLOW), ["ok.yml: allowlisted but the workflow does not exist; remove the entry."]);
});

test("the repository's workflows pass with the real allowlist", () => {
  for (const entry of Object.values(ALLOWLIST)) assert.ok(entry.reason.trim().length > 20);
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  assert.deepEqual(checkDirectory(dir), []);
});
