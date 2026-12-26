# PR AI cost — reusable GitHub Action

Posts (or updates) a single bot comment on a pull request with the AI cost of the work on its
branch — agent sessions, tokens, estimated cost, Copilot AI credits, detected corrections — and
optionally reports repo-level AI spend to a sharing server. Implements
[issue #2805](https://github.com/rajbos/ai-engineering-fluency/issues/2805); design spec:
[`docs/specs/pr-ai-cost-action.md`](../docs/specs/pr-ai-cost-action.md).

All session parsing, work-item grouping and cost attribution happen in the published
[`@rajbos/ai-engineering-fluency`](https://www.npmjs.com/package/@rajbos/ai-engineering-fluency)
CLI (`work-items --json`), which the action runs via `npx`. The action itself reimplements nothing.

## Usage

Copy-paste workflow for a consuming repository (`.github/workflows/pr-ai-cost.yml` in **that** repo):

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
      - uses: actions/checkout@v6   # pinned to a commit SHA in real repos
      - uses: rajbos/ai-engineering-fluency/github-action@main   # pin to a tag/SHA, e.g. @v1
        with:
          mode: comment            # comment | report | both
          # sharing-server-url: https://fluency.example.com   # optional, enables report + team aggregates
          # sharing-server-token: ${{ secrets.FLUENCY_SERVER_TOKEN }}
          # include-cloud-agent: true                          # optional: gh api agents tasks (AI credits)
```

With a sharing server and a nightly repo rollup, add a `schedule:` trigger to the same
workflow — the action supports `mode: report` without a PR event (no `pull-requests: write`
needed for scheduled runs; `pr-number` only applies to PR comments):

```yaml
name: PR AI cost
on:
  pull_request:
    types: [opened, synchronize, reopened]
  schedule:
    - cron: '17 6 * * *'   # nightly repo rollup

permissions:
  contents: read

jobs:
  ai-cost:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write   # only used on pull_request events
    steps:
      - uses: actions/checkout@v6
      - uses: rajbos/ai-engineering-fluency/github-action@main
        with:
          mode: ${{ github.event_name == 'pull_request' && 'both' || 'report' }}
          sharing-server-url: https://fluency.example.com
          sharing-server-token: ${{ secrets.FLUENCY_SERVER_TOKEN }}
          include-cloud-agent: true
```

The reported numbers land in the sharing server's **AI spend** panel (`/ai-spend?period=YYYY-MM`),
per repository, as team aggregates plus each viewer's own share.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `mode` | `comment` | `comment` / `report` / `both` |
| `github-token` | `${{ github.token }}` | PR read + comment write |
| `comment-on-pr` | `true` | Set `false` to compute without commenting |
| `sharing-server-url` | `''` | Empty = comment-only mode |
| `sharing-server-token` | `''` | Upload token for the sharing server (needed for `report`/`both`): create one on the server's dashboard under **Upload tokens** and store it as a repository secret. Use a dedicated token per repository so you can revoke it alone. Servers accept a GitHub token here only with `ALLOW_GITHUB_TOKEN_UPLOADS=true` |
| `window-days` | `30` | Local session window (`work-items --window`) |
| `pr-number` | event PR | PR to attribute |
| `cli-version` | `latest` | CLI version for `npx`, e.g. `0.8.1`. **Pin it** in real repos — the action warns on `latest` |
| `include-cloud-agent` | `false` | Add cloud-agent AI credits from `gh api /agents/repos/.../tasks` |

## Outputs

`comment-id`, `comment-url`, `pr-sessions`, `pr-tokens`, `pr-cost-usd`, `pr-ai-credits`,
`pr-corrections`, `ai-spend-reported`.

## How it works

1. Runs `npx -y @rajbos/ai-engineering-fluency@<cli-version> work-items --json --window <D>
   --repository <owner/name> --pr <N>` in an empty temporary folder, so npm configuration in the
   checkout (`.npmrc`, `package.json`, `node_modules`) has no effect. On a fresh runner this usually finds no
   local sessions (developers' logs live on their machines); on self-hosted runners it picks up
   the agents that ran there.
2. Optionally sums Copilot cloud-agent AI credits via `gh api` (`include-cloud-agent: true`).
3. Optionally reads the team's reported aggregates from the sharing server
   (`GET /api/repos/:owner/:repo/ai-spend`).
4. Posts/updates **one** comment, found by the marker
   `<!-- ai-engineering-fluency:pr-ai-cost:v1 -->` — re-runs update it, they never spam. Only a
   comment written by the account behind `github-token` is updated; a marker in anyone else's
   comment is ignored. After switching to a token of another account, the next run therefore
   posts one new comment and leaves the old one as it is.
   All comment text lives in the single template file `src/commentTemplate.js` (edit/vendor that
   one file to reword or localize). Session titles, ids and editor names are sanitized, truncated and
   Markdown-escaped before interpolation, so they render as plain text (no links, mentions or extra lines).
5. In `report`/`both` mode, POSTs repo-level aggregates only to
   `POST {sharing-server-url}/api/repos/:owner/:repo/ai-spend` (schema and privacy contract in the
   spec; the server enforces an allowlist).

## Development

The action is zero-runtime-dependency ES modules under `src/`, bundled into the committed
`dist/index.js` (actions must run without an install step):

```bash
cd github-action
npm ci          # or: npm install
npm run build   # esbuild → dist/index.js
npm test        # node --test on src/*.test.js
npm run check   # verify dist/index.js matches a fresh build of src/, then node --check
```

Security notes: the spawned `npx` process gets a **scrubbed environment** — every env var
whose name contains `TOKEN` (GitHub token, sharing-server token, runner tokens) is stripped
before spawn (`buildCliEnv()` in `src/runCli.js`, unit-tested), so a compromised package
release cannot run with the runner's credentials. Pin `cli-version` anyway; the action logs
a warning when it is `latest`. `npm run check` fails if the committed `dist/index.js` does
not byte-match a fresh build from `src/`.

The checkout is untrusted, because a pull request controls its content. `npx` and `gh` are
looked up only in absolute `PATH` folders outside the checkout (`src/trustedExecutable.js`), and
`npx` runs outside it. Both get that same reduced `PATH`. A folder is used only when it, and every
link in it, can be fully followed and stays outside the checkout. Otherwise the whole folder is left
out, with a warning. Examples are a link into the checkout (for example after `npm link` in an
earlier step), a link loop, a link that cannot be read, and anything on a Windows network path
(`\\server\share`), including a checkout there. If `npx` or `gh` is then not found, the run continues
without its data. To install the CLI from a registry mirror, configure npm in an earlier step
through user-level config or `NPM_CONFIG_*` variables; a `.npmrc` in the repository is ignored.

The scrubbing is safe for the default flow: the action only ever runs `work-items --json`,
which is **local-only** (the CLI's sole network call is `memory-files --server`, which this
action never invokes), and `@rajbos/ai-engineering-fluency` is published on the public npm
registry, so `npx` needs no `NODE_AUTH_TOKEN` or private-registry credentials either. If
you mirror the package into a private registry that requires auth, allowlist that one
variable deliberately — do not widen the filter.

Note: this repo's convention for **in-repo** actions is `.github/actions/<name>` (see
`.github/instructions/workflows.instructions.md`); this directory is the **distributable** action
that other repos reference as `owner/repo/github-action@ref`, which must live in a top-level
directory. To exercise it inside this repo, a human adds a dry-run workflow under
`.github/workflows/` (agent-authored changes to `.github/**` are blocked by
`guard-agent-config.yml`) — the workflow YAML above is ready to paste.
