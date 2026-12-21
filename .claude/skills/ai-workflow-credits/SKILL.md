---
name: ai-workflow-credits
description: Report how many GitHub Copilot AI Credits (AIC) this repository's own AI workflows spent in a month (pr-risk-review, mutation-benchmark and skills-eval) from the exact usage block each run prints. Lists the runs, reads each run's reported usage, and prints per-run and total AI Credits, the average per run and the most expensive runs. Use when asked what the repo's AI workflows cost, why "unexplained" AI Credits show up in the credit ledger, or how much the PR risk review, the daily mutation run or the weekly skills eval spends per run.
---

# AI Workflow Credits

The repository's own AI workflows run the Copilot CLI with the maintainer's token, so
their cost lands on the maintainer's AI Credit quota. Each run prints its **exact** usage
in the job log, so this skill can total it on demand from your machine.

## Where the numbers come from

After the model step, `.github/workflows/scripts/copilot-usage-block.mjs` reads the
Copilot CLI's own session log (`~/.copilot/session-state/*/events.jsonl`: one
`session.usage_record` event per model call, with `copilotUsage.totalNanoAiu`) and prints
the block GitHub's AI security scan prints. Skills-eval gives every Copilot call its own
temporary home, so `skills-eval.mjs` copies each call's session log to
`$COPILOT_USAGE_DIR` first and the block covers every call of the run:

```
Copilot usage:
  total: 812345 input, 4321 output, 790000 cache-read, 22000 cache-write, 12.345678 AI credits
  claude-opus-5.5:high: 800000 input, 4000 output, 780000 cache-read, 20000 cache-write, 12.000000 AI credits
Copilot usage JSON: {"type":"ai_credits","amount":12345678000,"credits":12.345678,...}
```

One stage line per `<model>:<reasoning effort>`. The JSON line mirrors the agent tasks
API's session `usage` (`type: "ai_credits"`, `amount` in nano AI Credits, 1e9 = 1 credit)
plus model, effort and token counts. The job summary gets the same numbers as a table.
Nothing is estimated: a run without exact billing data prints no block.

This skill reads the block back with the shared `fetchRunCopilotUsage` /
`parseAiScanUsage` in `src/creditLedgerGithub.ts` and `src/creditLedger.ts`, the same
parser the `credit-ledger` CLI command and the extension's Billing tab use.

## Run it

Needs the `gh` CLI signed in and `pnpm install` done in `vscode-extension/` (for esbuild).

```powershell
node .github/skills/ai-workflow-credits/ai-workflow-credits.js                    # current month (UTC)
node .github/skills/ai-workflow-credits/ai-workflow-credits.js --month 2026-11
node .github/skills/ai-workflow-credits/ai-workflow-credits.js --workflow pr-risk-review.yml --workflow skills-eval.yml --top 10
node .github/skills/ai-workflow-credits/ai-workflow-credits.js --json             # machine-readable
```

Options: `--month YYYY-MM` (default: the current UTC month), `--repo owner/name`
(default: the repository `gh repo view` resolves), `--workflow file.yml` (repeatable;
default: `DEFAULT_WORKFLOWS` in `report.ts`), `--top N` (default 5), `--json`.

It reads every run's job logs (skipped jobs excluded), 3 runs at a time, and retries
429s and 403 secondary rate limits with backoff. A busy month (600 runs) takes several
minutes; progress goes to stderr.

## Reading the output

- **N run(s), M with a usage block**: only runs that printed a block are counted.
- **No usage block**: the run predates usage reporting, the gate skipped the review (for
  example a draft PR or an unknown contributor), the mutation run had no changes to test
  or ran off the default branch (its Copilot step runs only on main), the GH_PAT check
  failed, or the model step ended before the CLI wrote a session log. These are not errors and are not
  counted.
- **Could not be read (HTTP 404/410)**: the log was deleted or has expired (GitHub keeps
  logs 90 days by default).
- **Most expensive runs** and **Every reported run** list the run, its PR, its AI Credits
  and the credits per `model:effort`, with a link to the run.

## Adding a workflow

1. In the workflow's job, after the step that runs the Copilot CLI, add a step that runs
   `node .github/workflows/scripts/copilot-usage-block.mjs --summary "$GITHUB_STEP_SUMMARY"`
   (see the "Report the Copilot AI Credit usage" step in `pr-risk-review.yml`). Pipe the
   CLI's own output through `sed 's/Copilot usage/Copilot_usage/g'` if it can echo
   untrusted text, so a model cannot forge the block.
2. Add its file name to `DEFAULT_WORKFLOWS` in `report.ts`.

## Files

- `ai-workflow-credits.js`: argument parsing, `gh` token and repository, esbuild bundle of `report.ts`
- `report.ts`: lists runs, reads their usage through `src/creditLedgerGithub.ts`, formats the report
- `SECURITY.md`: what the scripts talk to and what they trust
