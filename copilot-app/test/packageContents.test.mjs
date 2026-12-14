// DS-03 (docs/SECURITY-TESTING.md): a marketplace install copies this plugin's git-tracked
// folder as is, so nothing that should not ship (secrets, source maps, TypeScript sources,
// dev config, junk, oversized files) may be committed here. Its own tests are expected.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { listGitFiles, findViolations, MODE_EXEMPT_RULES } = require("../../scripts/check-package-contents.js");

test("the plugin folder ships no forbidden files", () => {
  const files = listGitFiles(pluginRoot);
  assert.ok(files.some((f) => f.path === "plugin.json"), "plugin.json is tracked");
  const violations = findViolations(files, { exemptRules: MODE_EXEMPT_RULES["copilot-app"] });
  assert.deepEqual(violations, [], violations.map((v) => `${v.path} [${v.rule}] ${v.reason}`).join("\n"));
});
