// Tests for check-secret-scope.mjs (CI-05). Synthetic workflow text only, plus one pass
// over the repository's real workflows.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkDirectory, checkWorkflow } from "./check-secret-scope.mjs";

const workflow = (on, job, top = "") =>
  `name: x\non:\n  ${on}:\npermissions:\n  contents: read\n${top}\njobs:\n  publish:\n    runs-on: ubuntu-latest\n${job}`;
const step = (expr) => `    steps:\n      - run: ./publish\n        env:\n          TOKEN: \${{ ${expr} }}\n`;
const check = (text, repoScoped = {}, prAllowlist = {}) => checkWorkflow("w.yml", text, repoScoped, prAllowlist);

test("the repository's workflows pass", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  assert.deepEqual(checkDirectory(dir), []);
});

test("GITHUB_TOKEN needs no environment, in any case", () => {
  assert.deepEqual(check(workflow("push", step("secrets.GITHUB_TOKEN"))), []);
  assert.deepEqual(check(workflow("push", step("secrets.github_token"))), []);
});

test("rejects a publish token read without an environment", () => {
  const problems = check(workflow("push", step("secrets.NPM_TOKEN")));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^w\.yml:8: job `publish` reads secrets\.NPM_TOKEN without an `environment:`/);
});

test("accepts scalar, mapping and expression environments", () => {
  for (const env of ["environment: npm", "environment:\n      name: npm", "environment: ${{ inputs.dry_run && '' || 'npm' }}"]) {
    assert.deepEqual(check(workflow("push", `    ${env}\n${step("secrets.NPM_TOKEN")}`)), []);
  }
});

test("an empty environment, a step-level key or another job's environment does not count", () => {
  assert.equal(check(workflow("push", `    environment: ''\n${step("secrets.NPM_TOKEN")}`)).length, 1);
  assert.equal(check(workflow("push", `${step("secrets.NPM_TOKEN")}          environment: npm\n`)).length, 1);
  const other = "  other:\n    environment: npm\n    runs-on: ubuntu-latest\n";
  assert.equal(check(workflow("push", step("secrets.NPM_TOKEN") + other)).length, 1);
});

test("a repository-scoped exception covers only the named secret and file", () => {
  const text = workflow("push", step("secrets.GH_PAT"));
  assert.deepEqual(check(text, { GH_PAT: ["w.yml"] }), []);
  assert.equal(check(text, { GH_PAT: ["other.yml"] }).length, 1);
  assert.equal(check(workflow("push", step("secrets.NPM_TOKEN")), { GH_PAT: ["w.yml"] }).length, 2); // + unused entry
});

test("rejects workflow-level and wholesale secrets", () => {
  assert.match(check(workflow("push", step("github.sha"), "env:\n  T: ${{ secrets.NPM_TOKEN }}"))[0], /at workflow level/);
  for (const expr of ["toJSON(secrets)", "secrets['NPM_TOKEN']"]) {
    assert.match(check(workflow("push", step(expr)))[0], /wholesale/);
  }
  assert.match(check(workflow("push", "    uses: ./.github/workflows/y.yml\n    secrets: inherit\n"))[0], /wholesale/);
});

test("ignores commented-out references", () => {
  assert.deepEqual(check(workflow("push", `    # TOKEN: \${{ secrets.NPM_TOKEN }}\n${step("github.sha")}`)), []);
});

test("a pull request workflow may not hold an environment secret or OIDC without a reason", () => {
  const secret = `    environment: npm\n${step("secrets.NPM_TOKEN")}`;
  const oidc = `    permissions:\n      id-token: write\n${step("github.sha")}`;
  for (const job of [secret, oidc]) {
    assert.deepEqual(check(workflow("push", job)), []);
    for (const on of ["pull_request", "pull_request_target", "workflow_run"]) {
      assert.match(check(workflow(on, job))[0], /also runs on pull requests/);
      assert.deepEqual(check(workflow(on, job), {}, { "w.yml": { publish: "gated on main" } }), []);
      assert.equal(check(workflow(on, job), {}, { "w.yml": { publish: " " } }).length, 2);
    }
  }
});

test("top-level id-token: write reaches jobs without their own permissions", () => {
  const text = `on: pull_request\npermissions:\n  id-token: write\njobs:\n  a:\n    runs-on: x\n  b:\n    permissions: {}\n    runs-on: x\n`;
  const problems = check(text);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /job `a`/);
});

test("reports exceptions that are no longer needed", () => {
  const clean = workflow("push", step("github.sha"));
  assert.match(check(clean, { GH_PAT: ["w.yml"] })[0], /no longer reads it/);
  assert.match(check(clean, {}, { "w.yml": { publish: "why" } })[0], /unused/);
});
