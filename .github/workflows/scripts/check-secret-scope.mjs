// CI-05 gate (docs/security/CI-05-publish-secrets.md): stored secrets stay behind an
// environment, and pull request runs get no publishing credential.
//
//   node .github/workflows/scripts/check-secret-scope.mjs [workflows-dir]
//
// This script fails when:
//   - a job reads a secret other than GITHUB_TOKEN without declaring `environment:`,
//     unless REPO_SCOPED below lists that secret for that file;
//   - a workflow that runs on pull requests has a job with an environment secret or
//     `id-token: write` (OIDC is the publishing credential for most targets here),
//     unless PR_ALLOWLIST below names that job with a reason;
//   - secrets are used wholesale (`secrets: inherit`, `toJSON(secrets)`, `secrets[...]`),
//     which hides which ones a job gets;
//   - an entry in either list is no longer needed, so the lists cannot outlive the workflow.
//
// It reads workflow files only. Whether an environment has a branch policy, and whether a
// secret is really stored there, are repository settings: see "How to re-check" in the review.
// Line-based and dependency-free, like the sibling CI-02 and CI-04 gates.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseTriggers } from "./check-privileged-triggers.mjs";

const PR_TRIGGERS = ["pull_request", "pull_request_target", "workflow_run"];

// secret name -> workflow files that may read it from repository scope. Never add a publish
// token here: give the job an environment instead.
export const REPO_SCOPED = {
  GH_PAT: [
    "mutation-benchmark.yml",
    "pr-risk-review.yml",
    "repo-health-scan.yml",
    "skills-eval.yml",
    "ui-checks-comment.yml",
  ],
};

// file name -> job -> why it may hold a credential in a workflow that also runs on PRs.
export const PR_ALLOWLIST = {
  "copilot-setup-steps.yml": {
    "copilot-setup-steps":
      "Reads the usage-data storage key, not a publish token. The PR run tests changes to this " +
      "file, and the Copilot coding agent requires the job under this name.",
  },
  "sharing-server-test-plan.yml": {
    plan:
      "Gated on workflow_dispatch from main, and `testing-plan` only accepts main. The " +
      "pull_request trigger is for the separate, credential-free `test` job.",
  },
};

/** Jobs of a workflow as { name, start, lines }, comment lines blanked. */
export function parseJobs(text) {
  const lines = text.split(/\r?\n/).map((l) => (/^\s*#/.test(l) ? "" : l));
  const first = lines.findIndex((l) => /^jobs\s*:/.test(l));
  const jobs = [];
  if (first === -1) return { jobs, outside: lines };
  let end = lines.findIndex((l, i) => i > first && /^\S/.test(l));
  if (end === -1) end = lines.length;
  const body = lines.slice(first + 1, end);
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  body.forEach((line, i) => {
    const key = line.search(/\S/) === indent && line.trim().match(/^["']?([\w-]+)["']?\s*:/);
    if (key) jobs.push({ name: key[1], start: first + 2 + i, lines: [] });
    else if (jobs.length) jobs.at(-1).lines.push(line);
  });
  return { jobs, outside: [...lines.slice(0, first), ...lines.slice(end)] };
}

/** Value of a job-level key ("" for a block), or undefined when the job lacks it. */
function jobKey(job, key) {
  const indent = Math.min(...job.lines.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  const line = job.lines.find((l) => l.search(/\S/) === indent && l.trim().startsWith(`${key}:`));
  return line?.trim().slice(key.length + 1).trim();
}

/** Secret names other than GITHUB_TOKEN; context names are case-insensitive in Actions. */
function secretNames(lines) {
  const names = [...lines.join("\n").matchAll(/\bsecrets\.([A-Za-z_]\w*)/gi)].map((m) => m[1].toUpperCase());
  return [...new Set(names)].filter((n) => n !== "GITHUB_TOKEN");
}

const WHOLESALE = /\bsecrets\s*:\s*inherit\b|\btojson\(\s*secrets\s*\)|\bsecrets\s*\[/i;

/** Problems for one workflow file; empty when it is fine. */
export function checkWorkflow(file, text, repoScoped = REPO_SCOPED, prAllowlist = PR_ALLOWLIST) {
  const problems = [];
  const { jobs, outside } = parseJobs(text);
  const onPullRequest = parseTriggers(text).some((t) => PR_TRIGGERS.includes(t));
  const topLevelOidc = outside.some((l) => /\bid-token\s*:\s*write\b/.test(l));
  const usedRepoScoped = new Set();
  const usedPrEntries = new Set();

  if (WHOLESALE.test(text.replace(/^\s*#.*$/gm, ""))) {
    problems.push(`${file}: passes secrets wholesale; name each secret the job needs.`);
  }
  for (const name of secretNames(outside)) {
    problems.push(`${file}: reads secrets.${name} at workflow level, so every job gets it; move it to the job that needs it.`);
  }
  for (const job of jobs) {
    const at = `${file}:${job.start}: job \`${job.name}\``;
    const environment = jobKey(job, "environment");
    const hasEnvironment = environment !== undefined && !/^(""|'')$/.test(environment);
    const credentials = [];
    for (const name of secretNames(job.lines)) {
      if (repoScoped[name]?.includes(file)) usedRepoScoped.add(name);
      else if (hasEnvironment) credentials.push(`secrets.${name}`);
      else {
        problems.push(
          `${at} reads secrets.${name} without an \`environment:\`. A repository secret is readable from ` +
            "every branch; store it in an environment with a branch policy.",
        );
      }
    }
    const permissions = jobKey(job, "permissions");
    const ownOidc = job.lines.some((l) => /\bid-token\s*:\s*write\b/.test(l));
    if (ownOidc || (permissions === undefined && topLevelOidc)) credentials.push("id-token: write");
    if (!onPullRequest || !credentials.length) continue;
    if (prAllowlist[file]?.[job.name]?.trim()) usedPrEntries.add(job.name);
    else {
      problems.push(
        `${at} holds ${credentials.join(", ")} in a workflow that also runs on pull requests. Move the job to ` +
          "its own workflow, or add it to PR_ALLOWLIST in .github/workflows/scripts/check-secret-scope.mjs with a reason.",
      );
    }
  }
  for (const [name, files] of Object.entries(repoScoped)) {
    if (files.includes(file) && !usedRepoScoped.has(name)) {
      problems.push(`${file}: listed in REPO_SCOPED for ${name} but no longer reads it; remove the entry.`);
    }
  }
  for (const name of Object.keys(prAllowlist[file] ?? {})) {
    if (!usedPrEntries.has(name)) problems.push(`${file}: PR_ALLOWLIST entry for job \`${name}\` is unused or has no reason; remove or fix it.`);
  }
  return problems;
}

/** Problems across a workflows directory, including list entries for missing files. */
export function checkDirectory(dir, repoScoped = REPO_SCOPED, prAllowlist = PR_ALLOWLIST) {
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
  const problems = files.flatMap((f) => checkWorkflow(f, readFileSync(path.join(dir, f), "utf8"), repoScoped, prAllowlist));
  for (const f of new Set([...Object.values(repoScoped).flat(), ...Object.keys(prAllowlist)])) {
    if (!files.includes(f)) problems.push(`${f}: listed in check-secret-scope.mjs but the workflow does not exist; remove the entry.`);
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
  console.log(`Every stored secret in ${dir} sits behind an environment or a reviewed exception.`);
}
