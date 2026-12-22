---
name: ai-workflow-credits
description: Report how many GitHub Copilot AI Credits (AIC) Copilot code review and this repository's own AI workflows (pr-risk-review, mutation-benchmark and skills-eval) spent in a month, per day and per week, with the number of runs and the pull requests they ran for. Use when asked what code review or the repo's AI workflows cost, for a cost overview per day, week or pull request, or why "unexplained" AI Credits show up in the credit ledger.
---

# AI Workflow Credits

Copilot code review runs on the repository's pull requests, and the repository's own AI
workflows run the Copilot CLI with the maintainer's token. This skill totals what both
report, on demand from your machine. Nothing is estimated.

## Where the numbers come from

**Copilot code review**: each review is an agent session on the pull request, and the
session's agent task reports its `usage` in AI Credits. Both come from the Copilot API
(`api.githubcopilot.com`), read by `fetchPullSessionCredits` in `src/creditLedgerGithub.ts`,
the reader behind the credit ledger. The session listing returns 20 per page by default,
so it has to be paged. GitHub's billing REST endpoints do not give this per review.

**Own workflows**:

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

This skill reads the block back with the shared `fetchRunCopilotUsageAllAttempts` /
`parseAiScanUsage` in `src/creditLedgerGithub.ts` and `src/creditLedger.ts`, the same
parser the `credit-ledger` CLI command and the extension's Billing tab use. A re-run is
billed again, so every attempt's block is added.

The mutation run itself (Stryker) uses no model. Its cost is the Copilot CLI step that
follows it and drafts an improvement issue from the report.

## Run it

Needs the `gh` CLI signed in and `pnpm install` done in `vscode-extension/` (for esbuild).

```powershell
node .github/skills/ai-workflow-credits/ai-workflow-credits.js                    # current month (UTC)
node .github/skills/ai-workflow-credits/ai-workflow-credits.js --month 2026-11
node .github/skills/ai-workflow-credits/ai-workflow-credits.js --workflow pr-risk-review.yml --workflow skills-eval.yml --top 10
node .github/skills/ai-workflow-credits/ai-workflow-credits.js --no-code-review             # own workflows only
node .github/skills/ai-workflow-credits/ai-workflow-credits.js --json             # machine-readable
```

Options: `--month YYYY-MM` (default: the current UTC month), `--repo owner/name`
(default: the repository `gh repo view` resolves), `--workflow file.yml` (repeatable;
default: `DEFAULT_WORKFLOWS` in `report.ts`), `--top N` (default 5), `--no-code-review`, `--json`.

It reads every run's job logs (skipped jobs excluded) and the agent sessions of every pull
request updated since the month began, 3 at a time, and retries 429s and 403 secondary
rate limits with backoff. A busy month (600 runs) takes several minutes and a few thousand
API requests; progress goes to stderr.

## Reading the output

The report opens with tables per day, per week (Monday start) and for the month: runs, how
many reported a cost, AI Credits and distinct pull requests, per source and for all. When
you relay it, keep `unknown` as unknown: it means no run reported a cost, not zero.
A code review "run" is one review session. Skipped workflow runs are left out.

- **N run(s), M with a usage block**: only runs that printed a block are counted.
- **No usage block**: the run predates usage reporting, the gate skipped the review (for
  example a draft PR or an unknown contributor), the mutation run had no changes to test
  ran off the default branch (its Copilot step runs only on main), or Stryker wrote no JSON
  report for the Copilot step to read (the step then skips without failing), the GH_PAT check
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
- `report.ts`: reads runs and review sessions through `src/creditLedgerGithub.ts`, attributes pull requests, formats the report
- `overview.ts`: the per-day, per-week and month tables
- `SECURITY.md`: what the scripts talk to and what they trust
