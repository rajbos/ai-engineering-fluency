// CI-02 gate (docs/SECURITY-TESTING.md): privileged workflow triggers only with
// a documented reason.
//
//   node .github/workflows/scripts/check-privileged-triggers.mjs [workflows-dir]
//
// `pull_request_target`, `workflow_run` and `issue_comment` run the DEFAULT
// BRANCH's workflow with repository secrets and a writable GITHUB_TOKEN, while
// being started by (or carrying data from) someone outside the repository. They
// are safe only when the job never checks out or runs the PR's code. This
// script fails when:
//   - a workflow uses one of these triggers and is not in ALLOWLIST below, or
//     uses a privileged trigger its allowlist entry does not name;
//   - an allowlist entry has no reason, or names a file/trigger that no longer
//     uses it (so the list cannot silently outlive the workflow);
//   - a workflow with a privileged trigger checks out or fetches the PR head
//     (`ref:` from the PR/run head, `refs/pull/...`, `gh pr checkout`).
// Dependency-free on purpose: a line-based read of the `on:` block, which is
// all the workflows here use. actionlint already rejects malformed YAML.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PRIVILEGED_TRIGGERS = ["pull_request_target", "workflow_run", "issue_comment"];

// file name (in .github/workflows) -> the privileged triggers it may use and why.
// Adding an entry needs a reason a reviewer can check against the workflow.
export const ALLOWLIST = {
  "ui-checks-comment.yml": {
    triggers: ["workflow_run"],
    reason:
      "Posts the webview screenshot comment. Runs only for same-repository, non-Dependabot " +
      "pull_request runs, checks out the default branch (no ref:), and treats the downloaded " +
      "artifact as data that is validated and never executed.",
  },
};

/** Lines with full-line comments and trailing ` # ...` comments removed. */
function codeLines(text) {
  return text.split(/\r?\n/).map((line) => {
    if (/^\s*#/.test(line)) return "";
    return line.replace(/\s+#.*$/, "");
  });
}

/** Event names under the workflow's top-level `on:` key. */
export function parseTriggers(text) {
  const lines = codeLines(text);
  const start = lines.findIndex((l) => /^["']?on["']?\s*:/.test(l));
  if (start === -1) return [];
  const inline = lines[start].replace(/^["']?on["']?\s*:/, "").trim();
  if (inline) {
    // `on: push`, `on: [push, pull_request_target]`, `on: { workflow_run: ... }`
    const flow = inline.replace(/^[[{]|[\]}]$/g, "");
    return flow
      .split(",")
      .map((s) => s.split(":")[0].trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) break; // next top-level key
    body.push(line);
  }
  if (!body.length) return [];
  const indent = Math.min(...body.map((l) => l.match(/^\s*/)[0].length));
  const events = [];
  for (const line of body) {
    if (line.match(/^\s*/)[0].length !== indent) continue;
    const m = line.trim().match(/^(?:-\s*)?["']?([A-Za-z_]+)["']?\s*(?::|$)/);
    if (m) events.push(m[1]);
  }
  return events;
}

// Ways a job can pull the PR's own code into a privileged context.
const PR_HEAD_PATTERNS = [
  /^\s*ref\s*:.*(github\.head_ref|pull_request\.head\.|workflow_run\.head_(sha|branch)|refs\/pull\/)/,
  /refs\/pull\/[^\s]*\/(head|merge)/,
  /\bgh\s+pr\s+checkout\b/,
];

/** Problems for one workflow file; empty when it is fine. */
export function checkWorkflow(file, text, allowlist = ALLOWLIST) {
  const problems = [];
  const privileged = parseTriggers(text).filter((t) => PRIVILEGED_TRIGGERS.includes(t));
  const entry = allowlist[file];
  if (!privileged.length) {
    if (entry) problems.push(`${file}: allowlisted for ${entry.triggers.join(", ")} but uses no privileged trigger; remove the entry.`);
    return problems;
  }
  if (!entry) {
    problems.push(
      `${file}: uses ${privileged.join(", ")}, which runs with secrets and a writable token. ` +
        "Prefer pull_request; if it is really needed, add it to ALLOWLIST in " +
        ".github/workflows/scripts/check-privileged-triggers.mjs with a reason.",
    );
  } else {
    if (!entry.reason || !entry.reason.trim()) problems.push(`${file}: allowlist entry has no reason.`);
    for (const t of privileged) {
      if (!entry.triggers.includes(t)) problems.push(`${file}: uses ${t}, which its allowlist entry does not name.`);
    }
    for (const t of entry.triggers) {
      if (!privileged.includes(t)) problems.push(`${file}: allowlisted for ${t} but no longer uses it; update the entry.`);
    }
  }
  codeLines(text).forEach((line, i) => {
    if (PR_HEAD_PATTERNS.some((re) => re.test(line))) {
      problems.push(`${file}:${i + 1}: checks out or fetches the PR head in a workflow with ${privileged.join(", ")}: ${line.trim()}`);
    }
  });
  return problems;
}

/** Problems across a workflows directory, including allowlist entries for missing files. */
export function checkDirectory(dir, allowlist = ALLOWLIST) {
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
  const problems = files.flatMap((f) => checkWorkflow(f, readFileSync(path.join(dir, f), "utf8"), allowlist));
  for (const f of Object.keys(allowlist)) {
    if (!files.includes(f)) problems.push(`${f}: allowlisted but the workflow does not exist; remove the entry.`);
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const problems = checkDirectory(dir);
  if (problems.length) {
    for (const p of problems) console.log(`::error::${p}`);
    process.exit(1);
  }
  console.log(`No unreviewed ${PRIVILEGED_TRIGGERS.join(" / ")} triggers in ${dir}.`);
}
