# Spec: per-PR AI cost attribution via reusable GitHub Action (`github-action/`)

Implements issue [#2805](https://github.com/rajbos/ai-engineering-fluency/issues/2805). A reusable
JavaScript action (top-level `github-action/`) that posts an idempotent, marker-based PR comment with
the branch/PR's agent-session cost, and optionally reports repo-level AI spend to a sharing server.

## Why a top-level `github-action/` and not `.github/actions/`

`.github/instructions/workflows.instructions.md` says same-repo actions referenced from this repo's
own workflows live under `.github/actions/` (`uses: $/.github/actions/<name>`, pinned via
`actions.lock`). That convention covers **in-repo composite actions**. This feature is different: a
**distributable** action that *consuming* repositories reference as
`uses: rajbos/ai-engineering-fluency/github-action@v1`, which requires the action to live in a
top-level directory of this repo (GitHub only resolves `<repo>/<dir>` action paths at any depth, and
the conventional distributable layout is a top-level `action.yml`). **Conflict recorded:** we cannot
add the in-repo dry-run workflow under `.github/workflows/` from an agent-owned change (guarded by
`guard-agent-config.yml`), so the dry-run workflow is documented in `github-action/README.md` for a
human to add (acceptance criterion "dry-run workflow in this repo" stays open — see "Open questions").

## Surfaces

| Surface | Path | Status |
|---|---|---|
| Design spec | `docs/specs/pr-ai-cost-action.md` (this file) | done |
| Reusable action | `github-action/action.yml`, `github-action/src/*`, bundled `github-action/dist/index.js`, `github-action/README.md` | done |
| CLI export | `ai-engineering-fluency work-items --json [--repository O/N] [--pr N] [--window D]` | done (`cli/src/commands/workItems.ts`, payload built by shared `buildWorkItemsJsonPayload()`) |
| Sharing-server ingest | `POST /api/repos/:owner/:repo/ai-spend` (+ `GET` aggregate) | done (`sharing-server/src/routes/api.ts`, `validation/aiSpendSchema.ts`, `repo_ai_spend` table) |
| Dashboard "AI spend" panel | `GET /ai-spend?period=YYYY-MM` (`sharing-server/src/routes/aiSpendPage.ts`, mounted in `dashboard.ts`) | done — team aggregates per repo + uploader count + viewer's own share, per the AGENTS.md projection |
| Feature doc | `docs/features/PR-AI-COST.md` (copy-paste workflow incl. `schedule:` rollup) | done |
| Schedule-triggered rollups | `github-action/README.md` carries the YAML; the action already supports `mode: report` without a PR event | done (docs); wiring a `schedule:` trigger in a consuming repo needs no code change |
| In-repo dry-run workflow + actionlint CI | `.github/workflows/` | **blocked for agent authors** (guard workflow); README carries the YAML |

## Action contract

`github-action/action.yml` — `runs: using: node20, main: dist/index.js`.

### Inputs

| Input | Default | Meaning |
|---|---|---|
| `mode` | `comment` | `comment` = post/update the PR comment only; `report` = report to the sharing server only; `both` = both. |
| `github-token` | `${{ github.token }}` | Token for reading the PR context and posting/updating the bot comment (`pull-requests: write`). |
| `comment-on-pr` | `true` | In `comment`/`both` mode, post the comment. `false` computes and reports without commenting. |
| `sharing-server-url` | `''` | Base URL of a sharing server. Empty disables all server calls (comment-only mode). |
| `sharing-server-token` | `''` | Bearer token for the sharing server (a classic PAT the server accepts). Required when `mode` is `report`/`both` and a URL is set. |
| `window-days` | `30` | Session window for the local CLI parse, forwarded to `work-items --window`. |
| `pr-number` | `''` | PR to attribute. Default: `github.event.pull_request.number` (required for `comment` mode). |
| `cli-version` | `latest` | CLI package version: `npx -y @rajbos/ai-engineering-fluency@<cli-version>`. |
| `include-cloud-agent` | `false` | Also query `gh api /agents/repos/{owner}/{repo}/tasks` for Copilot cloud-agent AI credits on the PR's repo and add them to the comment/report. Needs `gh` with the "Agent tasks" read permission. |

### Outputs

| Output | Meaning |
|---|---|
| `comment-id` | ID of the created/updated PR comment (empty in `report` mode). |
| `comment-url` | HTML URL of the comment. |
| `pr-sessions` / `pr-tokens` / `pr-cost-usd` / `pr-ai-credits` / `pr-corrections` | The numbers shown in the comment, as plain values for step outputs. |
| `ai-spend-reported` | `true` when the sharing server accepted the report. |

### Data sources (merged, each optional)

1. **Local session parse on the runner** — `npx -y @rajbos/ai-engineering-fluency@<v> work-items --json --window <D> --repository <owner/name> --pr <N>` run in the checkout. On a fresh runner this usually finds nothing (developers' session logs live on their machines); it catches agents that ran on that runner (self-hosted runners, agent-of-empires style setups). All parsing/grouping/cost is the shared `src/` code via the CLI — the action reimplements nothing.
2. **Sharing server** — `GET {sharing-server-url}/api/repos/{owner}/{repo}/ai-spend?pr=<N>` (per-PR aggregate uploaded by earlier runs) and `?period=YYYY-MM` for the repo monthly rollup shown in the comment footer. Only when `sharing-server-url` is set.
3. **`gh api` cloud-agent credits** — `GET /agents/repos/{owner}/{repo}/tasks` plus per-task `sessions[].usage` (`ai_credits` in nano-credits, /1e9), only with `include-cloud-agent: true`. See [CLOUD-AGENT-COST.md](../features/CLOUD-AGENT-COST.md).

The comment shows local + server numbers **labelled by source** and never double-counts: server per-PR
figures are shown as "reported by team members via sharing server", local as "this runner", cloud-agent
credits separately.

### PR comment format (idempotent, marker-based)

- Marker: an HTML comment `<!-- ai-engineering-fluency:pr-ai-cost:v1 -->` at the top of the body.
- Idempotency: `GET /repos/{o}/{r}/issues/{n}/comments?per_page=100`, find the first comment whose body
  contains the marker (and, when possible, whose `user.type` is `Bot`); `PATCH` it, else `POST` a new one.
  Re-runs update the same comment — no spam.
- Template: a single file, `github-action/src/commentTemplate.ts`, exporting the Markdown template with
  `{{PLACEHOLDER}}` tokens (localized-by-convention: one template file, English default; consuming
  repos can vendor and edit their own copy). All interpolated values are numbers, repo names, PR
  numbers or truncated titles.
- Title sanitisation: session titles are user text, so before interpolation they are truncated to 80
  chars and stripped of control characters, bidirectional-override and HTML-comment blocks (same
  threat model as `.github/workflows/validate-input.sh`). GitHub's Markdown renderer sanitises raw
  HTML, and the marker makes the comment clearly bot-authored.
- Markdown escaping (CL-03): `buildCommentBody` itself runs every free-text value from the CLI
  payload (title, id fallback, editor names) through `commentText()` in `src/sanitize.js`: line
  breaks collapse to one space, Markdown punctuation is backslash-escaped, `&` becomes `&amp;`, and
  `@`, `#`, `://` and `www.` get a zero-width-space entity so the text cannot ping people, reference
  issues or autolink. Numeric item fields are coerced to finite numbers. Text that may echo untrusted
  content into the job log (CLI stderr, API error bodies) is collapsed to one line first, so it
  cannot start a `::` workflow command.

## CLI JSON contract

`work-items --json` (documented in [docs/cli/README.md](../cli/README.md#work-items--work-items-grouped-by-pr-issue-branch)):

```
{ lastUpdated, windowDays, repository?, pr?, items: WorkItem[], ungroupedCount, totals: { sessions, tokens, interactions, costUsd?, copilotCredits?, corrections? } }
```

`WorkItem` carries `refs` (so the action can match `repository#pr`), `sessions[]` with per-session
`tokens`/`costUsd`/`copilotCredits`/`corrections`, and item-level sums. Shape is built by the shared
`buildWorkItemsJsonPayload()` in `src/workItemsViewBuilder.ts` — pinned by unit tests in `src/test/`
and `cli/src/test/workItemsCommand.test.ts`.

## Sharing-server ingest design

`POST /api/repos/:owner/:repo/ai-spend` (mounted under `/api` in `sharing-server/src/routes/api.ts`):

- **Auth:** `requireBearerAuth` (same as `/api/upload`) + the upload rate limit. The uploader identity
  comes from the token, never from the body.
- **Path params:** `:owner`/`:repo` validated as GitHub slugs (`^[A-Za-z0-9_.-]{1,100}$`, repo no leading
  dot), 404 on mismatch with the authenticated user's uploads is *not* a thing — any authenticated
  user may report spend for any repo they can see; the row is keyed by uploader.
- **Body (repo-level aggregates only, per `sharing-server/AGENTS.md` — no per-user rows, no session
  detail, no prompt text, no paths):**

```json
{
  "period": "2026-11",
  "prNumber": 2805,               // optional; 0/absent = repo-level rollup
  "windowDays": 30,
  "sessions": 5, "interactions": 42, "tokens": 812000,
  "estimatedCostUsd": 2.5, "copilotCredits": 2.5, "corrections": 4,
  "workItems": 1,
  "cloudAgentCredits": 1.25,      // from gh api, optional
  "generatedAt": "2026-11-29T12:00:00Z",
  "clientVersion": "0.8.1"
}
```

  Validated by `sharing-server/src/validation/aiSpendSchema.ts` (closed allowlist of numeric/string
  fields with bounds, like `uploadSchema.ts`). Body capped by a new `MAX_AI_SPEND_BODY_BYTES` (64 KB).
- **Storage:** additive migration in `sharing-server/src/db.ts` — `CREATE TABLE IF NOT EXISTS
  repo_ai_spend (… UNIQUE(user_id, owner, repo, period, pr_number))` with `pr_number = 0` for
  repo-level rows; upsert is delete-then-insert per key, same as uploads.
- **Read back:** `GET /api/repos/:owner/:repo/ai-spend?period=YYYY-MM[&pr=N]` returns the **team
  aggregate** for that repo+period (sums across uploaders + `uploaders` count) — identity-free, the
  same projection rule as team insights; `Cache-Control: private, no-store`.
- **Dashboard panel:** `GET /ai-spend?period=YYYY-MM` (cookie auth, mounted in `dashboard.ts`,
  rendered by `routes/aiSpendPage.ts`) shows the per-repo breakdown for the month: team totals,
  distinct-uploader count per repo, and the viewer's own share — the same label projection as
  the Team Insights work-context breakdowns. Linked as "AI spend" in every page header.

## Build & verification

- `github-action/` has its own `package.json` (devDependency: esbuild only; zero runtime deps —
  Node 20's global `fetch` and `child_process` cover the GitHub API and `npx`). Build:
  `cd github-action && npm ci && npm run build` → `dist/index.js` (committed, per action convention).
- Verified with: `actionlint` on a scratch workflow using the local action, `cd cli && pnpm run
  build && pnpm test`, `cd sharing-server && pnpm run check-types && pnpm test`, and `node --test` on
  the bundled shared-src tests.

## Open questions

- In-repo dry-run workflow under `.github/workflows/` and actionlint CI: needs a human (agent-config
  guard) — YAML provided in `github-action/README.md`.
- `AGENTS.md`'s structure diagram needs the `github-action/` row — protected for agent authors,
  noted in the PR for the maintainer.
- Future: per-PR drill-down on the dashboard panel (the API already supports `&pr=N`), and
  folding Copilot code-review credits in (no per-repo attribution exists for those yet — see
  CLOUD-AGENT-COST.md).
