// Names the graders that failed in a Vally run, for copilot-evals.yml. The Action's report
// gives only a score per eval. Prints eval, stimulus and grader names, which come from our own
// spec files; never evidence, model output or tool arguments, which may hold injected text.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const clean = (value) => String(value ?? "unknown").replace(/[^\w .-]/g, "_").slice(0, 100);

/** @param {string} jsonl Contents of a Vally results.jsonl. */
export function failedGraders(jsonl) {
  return jsonl
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .filter((record) => record.type === "trial-result")
    .flatMap((trial) => {
      const where = `${clean(trial.evalName)} / ${clean(trial.stimulus)}`;
      if (!trial.gradeResult) return [`${where}: not graded (status ${clean(trial.status)})`];
      return (trial.gradeResult.details ?? [])
        .filter((grader) => !grader.passed)
        .map((grader) => `${where}: ${clean(grader.configuredName ?? grader.name)}`);
    });
}

function main(directory) {
  const artifacts = directory ? join(directory, "artifacts") : "";
  const files = artifacts && existsSync(artifacts)
    ? readdirSync(artifacts, { recursive: true }).map(String).filter((file) => /(^|[\\/])results\.jsonl$/.test(file))
    : [];
  if (files.length === 0) {
    console.log("::notice::No Vally results found; the run stopped before any grading.");
    return;
  }
  for (const file of files) {
    for (const line of failedGraders(readFileSync(join(artifacts, file), "utf8"))) {
      console.log(`::error title=Failed eval check::${line}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2]);
