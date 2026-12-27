---
name: copilot-cost-discovery
description: Discover what GitHub Copilot spends on repositories outside the editor - Copilot code review, agentic workflows (gh-aw), AI security scans, agents and your own AI workflows - with model, AI Credits, cost, pull request and review rounds, as JSON and an HTML report. Use when asked what Copilot code review or agentic workflows cost, per repository, pull request, week, month or model.
---

# Copilot cost discovery

Run these on the user's machine, with the login of the `gh` CLI. That is the only way to get the cost, model and effort
level of Copilot code reviews without storing a user token: a workflow with its own token, a PAT or a GitHub App only
sees that a review happened. Node 22 or later, no dependencies. These two scripts only read from GitHub:

```bash
node .github/skills/copilot-cost-discovery/discover.mjs --repo owner/name --days 30
node .github/skills/copilot-cost-discovery/report.mjs --in data/cost-data.json --out site
```

The scripts are in the same folder as this file. When the skill is installed somewhere else, for example in
`.agents/skills/copilot-cost-discovery/`, use that path instead.

`discover.mjs --help` lists all options. It reads `config.local.json` in the current folder when that exists
(`repos`, `workflows`, `days`, `creditUsd`, `actionsMinuteUsd`), also when you pass `--repo`; flags and environment
variables override it per setting. Without any repository it stops. Without credentials in the options or environment it uses
the token of the `gh` CLI. Progress goes to stderr. Run it again with the same `--out` file to add
to the history: costs that were already found are not read again.

`report.mjs --url https://...` sets the address of the page for the link preview. GitHub Actions does not need it.

`publish-reviews.mjs` adds only the code review costs to a report that is already on `gh-pages`, with the
login of the `gh` CLI. It pushes to that branch, so use `--dry-run` unless the user asked to publish.

## Where the cost comes from

| Kind | Source |
|---|---|
| `code-review`, `cloud-agent`, `other-agent`, `security-agent` | Agent sessions per pull request (`api.githubcopilot.com/agents/sessions/resource/pull/{id}`), then `usage` of the task (`api.githubcopilot.com/agents/tasks/{id}`). OAuth user tokens only: no PAT, no App installation token. A run without a pull request is found by the session ID in its job log |
| `agentic-workflow` | `usage` artifact of runs of `*.lock.yml`: `agent/token_usage.jsonl` and `detection/token_usage.jsonl` |
| `ai-security-scan`, `custom-workflow` | The `Copilot usage:` block in the job log |
| `code-quality` | Runs and Actions minutes; AI Credits only when a log has the block. Runs with only the known CodeQL steps are `no-model-call` |

With a GitHub App configured, the user token is only used for `api.githubcopilot.com`; the App reads the rest.

`api.githubcopilot.com` is not a documented API and can change. The documented task endpoint on
`api.github.com` returns the same cost, but allows only 60 calls per window and cannot list the sessions of
a pull request.

## Answering questions with the output

- `site/rollups.json` has the totals per month, week, repository, source, model and pull request, and
  the forecast. `data/cost-data.json` has one record per run or review.
- `aic: null` means the cost is unknown, and `reason` says why. Say so. Never present it as zero.
- `costSource: "no-model-call"` with `aic: 0` is a run that called no model, for example because it ended before that step. `rollups.json`
  counts those as `idle`, apart from `known` and `unknown`.
- `review` on a `code-review` record is what GitHub recorded about that review: `level` (`lite`, `balanced`,
  `max`), `adaptive` (Copilot picked the level itself), `reviewers` (models, effort and how many of each) and
  `combinedBy`. It is `null` when GitHub recorded nothing, and absent on reviews that `publish-reviews.mjs` has not
  read again yet. Never derive a level from the model or the cost. `models` only names the main model, which
  carries the cost of the whole review.
- `usd` uses list prices, before any credits or minutes included in a plan.
- The forecast is spent so far + weeks left x (cost per PR x PRs per week + other cost per week).

## Your own AI workflows

Pass them with `--workflows owner/repo/.github/workflows/review.yml,...`. The job log must contain:

```
Copilot usage:
  total: 812345 input, 4321 output, 790000 cache-read, 22000 cache-write, 12.345678 AI credits
  claude-opus-5.5:high: 812345 input, 4321 output, 790000 cache-read, 22000 cache-write, 12.345678 AI credits
```

Runs whose log has no cost, and whose jobs, steps and scripts show no use of Copilot, are recorded as `no-model-call`.
Each run is judged by the workflow file from the time of that run.
A script that names Copilot or cannot be read leaves the cost unknown.
That works when the token is set on named steps, not on the whole job.

One line per `<model>:<effort>` follows the total.
[copilot-usage-block.mjs](https://github.com/rajbos/ai-engineering-fluency/blob/main/.github/workflows/scripts/copilot-usage-block.mjs)
prints this from the session log of the Copilot CLI. A workflow that echoes untrusted text to its log
could be made to print a false block.
