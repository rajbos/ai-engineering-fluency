// Names the graders that failed in a Vally run, for copilot-evals.yml. The Action's report
// gives only a score per eval. Prints eval, stimulus and grader names, which come from our own
// spec files; never evidence, model output or tool arguments, which may hold injected text.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const clean = (value) => String(value ?? "unknown").replace(/[^\w .-]/g, "_").slice(0, 100);

function parseRecord(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null; // Not a record (a version number, a blank or cut-off line): still name the rest.
  }
}

/** @param {string} jsonl Vally's JSONL output; lines that are not JSON are skipped. */
export function failedGraders(jsonl) {
  return jsonl
    .split("\n")
    .map(parseRecord)
    .filter((record) => record?.type === "trial-result")
    .flatMap((trial) => {
      const where = `${clean(trial.evalName)} / ${clean(trial.stimulus)}`;
      if (!trial.gradeResult) return [`${where}: not graded (status ${clean(trial.status)})`];
      return (trial.gradeResult.details ?? [])
        .filter((grader) => !grader.passed)
        .map((grader) => `${where}: ${clean(grader.configuredName ?? grader.name)}`);
    });
}

// The Action runs `vally eval --output=jsonl`, which writes the records to stdout and no
// results.jsonl. It saves each command's stdout as <id>.stdout.log in this directory, next to
// one from its `vally --version` check.
function main(directory) {
  const logs = directory && existsSync(directory)
    ? readdirSync(directory).filter((file) => file.endsWith(".stdout.log"))
    : [];
  const failed = failedGraders(logs.map((file) => readFileSync(join(directory, file), "utf8")).join("\n"));
  // This runs only after a failed eval, so finding no failed check means the results are missing.
  if (failed.length === 0) console.log("::warning::No failed checks found in Vally's results, so they cannot be named.");
  for (const line of failed) console.log(`::error title=Failed eval check::${line}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2]);
