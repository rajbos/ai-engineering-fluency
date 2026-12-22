# Security model: ai-workflow-credits

Lightweight model derived from reading `ai-workflow-credits.js`, `report.ts` and `overview.ts`. Update it
in the same PR as any change that adds or alters a trigger surface (see "Skill security
classification" in `.github/skills/README.md`).

## What the scripts do and talk to

- `ai-workflow-credits.js` bundles `report.ts` with the extension's esbuild into an OS temp
  directory, loads the bundle and runs it.
- `report.ts` sends read-only GET requests to the GitHub REST API (`api.github.com`)
  through `src/creditLedgerGithub.ts`: the workflow's runs for one month
  (`/repos/{repo}/actions/workflows/{file}/runs`), each run's jobs and each job's log
  (`/actions/jobs/{id}/logs`, which redirects to GitHub's log storage) and the repository's
  pull requests (`/repos/{repo}/pulls`). It writes nothing to GitHub.
- Unless `--no-code-review` is given, it also sends GET requests to the Copilot API
  (`api.githubcopilot.com`): each pull request's agent sessions and each review's agent
  task.
- `overview.ts` only adds up and formats; it makes no requests.

## Credentials used and where they come from

The `gh` CLI's token, from `gh auth token`. It is sent only as the `Authorization`
header of those GitHub and Copilot API requests; `src/creditLedgerGithub.ts` redacts it from error
messages. It is never printed or written to disk.

## Untrusted inputs parsed

- Job logs of workflow runs. A run's log includes output a model produced while reading a
  pull request's diff. Only lines matching the fixed `Copilot usage:` block grammar are
  read, as numbers (`parseAiScanUsage`); the workflow neutralizes that phrase in the
  model's output, so a run cannot report a forged total through it. Stage names are
  limited to `[A-Za-z0-9:._-]`.
- Run metadata from the API (title, URL, PR number), printed as text.
- Pull request, session and task fields: only numbers, ids and dates are used, and ids are
  URL-encoded or numeric when put in a request path.
- CLI arguments, validated: `--month` (YYYY-MM), `--repo` (owner/name), `--workflow` (a
  `.yml`/`.yaml` file name), `--top` (positive integer).

## What it writes and where

Stdout (the report) and stderr (progress). The esbuild bundle goes to a fresh OS temp
directory that is deleted when the script ends.

## External programs run

`gh repo view --json nameWithOwner --jq .nameWithOwner` (only without `--repo`) and
`gh auth token`, both with fixed arguments and no shell.

## Mitigations in the code

- GET only; no write endpoints are called.
- At most 3 runs, pull requests or tasks are read at a time; 429 and 403 rate-limit responses are retried with
  backoff (at most 4 retries, waits capped at a minute), other errors are reported per
  run instead of aborting.
- Log content is parsed by a fixed grammar, never executed or echoed.

## Known gaps

- The report is only as exact as the block the workflow printed: if a future workflow
  printed the block from untrusted output without the `sed` guard, its numbers could be
  forged.
- Runs before the workflow reported usage are counted as runs but not as credits.
