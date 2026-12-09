# PR AI cost — per-PR AI cost on the pull request, repo AI spend on the server

The reusable GitHub Action in [`github-action/`](../../github-action/) puts the AI cost of a
pull request **on the pull request**: a single bot comment with the agent sessions, tokens,
estimated cost, Copilot AI credits and detected corrections that went into the branch — and,
optionally, reports repo-level monthly AI spend to a sharing server, where the **AI spend**
panel (`/ai-spend`) shows it per repository. Design spec:
[`docs/specs/pr-ai-cost-action.md`](../specs/pr-ai-cost-action.md). Issue:
[#2805](https://github.com/rajbos/ai-engineering-fluency/issues/2805).

## Quick start (copy-paste workflow)

In the repository that should get PR comments, add `.github/workflows/pr-ai-cost.yml`:

```yaml
name: PR AI cost
on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write   # post/update the bot comment

jobs:
  ai-cost:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6   # pin to a commit SHA in real repos
      - uses: rajbos/ai-engineering-fluency/github-action@main   # pin to a tag/SHA, e.g. @v1
        with:
          mode: comment            # comment | report | both
          # include-cloud-agent: true   # add Copilot cloud-agent AI credits via gh api
```

That is enough for comment-only mode: no server, no secrets beyond the default `GITHUB_TOKEN`.
On every push to the PR the action re-runs and **updates the same comment** (found by the
`<!-- ai-engineering-fluency:pr-ai-cost:v1 -->` marker) — it never spams new ones.

### With a sharing server (team aggregates + repo rollup)

```yaml
      - uses: rajbos/ai-engineering-fluency/github-action@main
        with:
          mode: both
          sharing-server-url: https://fluency.example.com
          sharing-server-token: ${{ secrets.FLUENCY_SERVER_TOKEN }}
```

- `mode: both` posts the PR comment (including the team's previously reported figures for this
  PR) and uploads this run's numbers to `POST {server}/api/repos/:owner/:repo/ai-spend`.
- On the server, sign in and open **AI spend** in the header nav (`/ai-spend?period=YYYY-MM`):
  per-repository team totals, uploader counts, and your own share — repo-level aggregates only,
  no per-user rows (the server enforces an allowlist on what the action may send).

### Nightly repo rollup (schedule)

Add a scheduled job to the same workflow so the repo-level monthly figure stays fresh even when
no PR is open. The action supports `mode: report` without a PR event; no `pull-requests: write`
needed for this job:

```yaml
name: PR AI cost
on:
  pull_request:
    types: [opened, synchronize, reopened]
  schedule:
    - cron: '17 6 * * *'   # nightly, after the work day

permissions:
  contents: read

jobs:
  ai-cost:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write   # only needed on pull_request events
    steps:
      - uses: actions/checkout@v6
      - uses: rajbos/ai-engineering-fluency/github-action@main
        with:
          mode: ${{ github.event_name == 'pull_request' && 'both' || 'report' }}
          sharing-server-url: https://fluency.example.com
          sharing-server-token: ${{ secrets.FLUENCY_SERVER_TOKEN }}
          include-cloud-agent: true
```

> Note for this repo itself: workflows under `.github/workflows/` are guarded
> (`guard-agent-config.yml`) and need a human to add — the YAML above is ready to paste.

## What the comment shows

| Metric | This runner (local sessions) | Sharing server (team reports) | Cloud agent (agents API) |
|---|---|---|---|
| Agent sessions / tokens / interactions | ✓ | ✓ | — |
| Estimated cost (USD) | ✓ | ✓ | — |
| Copilot AI credits | ✓ (exact billing where recorded) | ✓ | ✓ (with `include-cloud-agent`) |
| Corrections detected | ✓ | ✓ | — |

plus the work items linked to the PR (title, sessions, tokens, cost, editors). Costs are
estimates from the bundled public price list, not your bill.

## Where the numbers come from

1. **Local parse on the runner** — `npx @rajbos/ai-engineering-fluency work-items --json
   --repository <owner/name> --pr <N>`. On a fresh `ubuntu-latest` runner this usually finds
   nothing (developers' session logs live on their machines); on self-hosted runners it picks up
   the agents that ran there. All parsing, work-item grouping and cost attribution is the shared
   `src/` code via the CLI — the action reimplements nothing.
2. **Sharing server** — `GET /api/repos/:owner/:repo/ai-spend?pr=N` (team aggregate for this PR).
3. **Cloud agent** — `gh api /agents/repos/{owner}/{repo}/tasks` sessions' usage, `ai_credits`
   in nano-credits / 1e9 (see [CLOUD-AGENT-COST.md](CLOUD-AGENT-COST.md)).

## Inputs and outputs

See [`github-action/README.md`](../../github-action/README.md) for the full tables
(`mode`, `github-token`, `comment-on-pr`, `sharing-server-url`, `sharing-server-token`,
`window-days`, `pr-number`, `cli-version`, `include-cloud-agent`; outputs `comment-id`,
`comment-url`, `pr-sessions`, `pr-tokens`, `pr-cost-usd`, `pr-ai-credits`, `pr-corrections`,
`ai-spend-reported`).

**Pin `cli-version`** (e.g. `cli-version: 0.8.1`) in real repositories: the action spawns
`npx` with a scrubbed environment (no token env vars reach the child process), but pinning
keeps a compromised package release from running on your runner at all. The action logs a
warning when `cli-version` is `latest`.

## Privacy

- The action sends the sharing server **repo-level aggregates only** (sessions, tokens, cost,
  credits, corrections, work-item count) — never session titles, paths or prompt text. The
  server rejects anything outside that allowlist (`validation/aiSpendSchema.ts`).
- The PR comment is posted by the workflow's bot token and carries the marker; session titles in
  it are sanitized (control characters, bidi overrides, HTML comments stripped) and truncated.
- The CLI itself never uploads anything; its only network call remains `memory-files --server`.
  The action runs only `work-items --json` (local-only) and spawns `npx` with every `*TOKEN*`
  env var stripped, so the child process holds no credentials; the package is public on npm,
  so no `NODE_AUTH_TOKEN`/private-registry env is needed either (see
  [`github-action/README.md`](../../github-action/README.md)).
