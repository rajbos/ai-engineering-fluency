# Team Server data scope

What the VS Code extension sends to a self-hosted Team Server, what each audience
sees, and what is deliberately left out. The Team Server is configured by people
who work on the same team, so **work-context names** (repositories, models,
editors, tools, MCP servers) are shared data; **people-context detail** (who did
what, when, on which machine) stays owner- and admin-only. The server-side rules
are the [data separation contract](../../sharing-server/AGENTS.md).

## Principles

1. **Aggregate counts, never content.** No prompts, completions, file paths, tool
   arguments, session titles or timestamps of individual interactions leave the
   machine. Every field is a count, a label from a fixed vocabulary (model id,
   editor name, tool name) or a name the team already shares (repository).
2. **The server knows who you are.** Uploads are authenticated with your GitHub
   token, so there is no anonymous mode. Your own dashboard shows everything you
   sent. Team Insights shows peers only as unnamed rows and team aggregates.
3. **Team aggregates may carry work-context labels.** Team Insights can show that
   the team spent 60% of its tokens on `claude-sonnet-5` or that four uploaders use
   the `github` MCP server, and compare that with your own mix. It never shows
   which peer used which model, editor, repository, tool or server.
4. **Named detail is admin-only.** The admin dashboard shows the same breakdowns
   per GitHub login, behind server-side authorization.
5. **Re-identification risk is accepted, not hidden.** In a small team "one
   uploader used model X" plus exact totals can point at a person. The pages say
   so; there is no suppression or noise, by design.

## Field inventory

| Field | Added | Why it is team-safe | Member view (`/team`, `/api/team-insights`) | Own dashboard | Admin |
|---|---|---|---|---|---|
| `day`, `inputTokens`, `outputTokens`, `interactions` | existing | Numeric totals | Per-peer unnamed rows, team totals, own series | Yes | Named |
| `model` | existing | Vendor model id, not personal | **Team aggregate by model over time + own mix** | Yes | Named per user |
| `editor` | existing | Product name (VS Code, Copilot CLI, Claude Code, ...) | **Team aggregate by editor over time + own mix** | Yes | Named per user |
| `workspaceId`, `machineId` | existing | Workspace ID: HMAC-hashed in team profiles; for CLI sessions it is derived from the repository's git remote. Machine ID: always an HMAC of the hostname (`host-…`). Both are keyed by the dataset ID, so someone who knows it can test a guessed name | Never | Yes | Named |
| `workspaceName` (repository folder) | existing, opt-in via *share readable names* | Teams share repositories | **Team aggregate per repository (tokens, uploader count) + own marker** | Yes | Named per user |
| `machineName` | existing, opt-in | Device identity, not work context | Never | Yes | Named |
| `datasetId` | existing | Deployment tag | Never | Yes | Named |
| `estimatedCostUsd` | **new** | Derived from tokens and the public price list | Team cost by model/editor + own | Yes | Named per user |
| `activity.sessions` | **new** | Count | Team total + own | Yes | Named |
| `activity.modes` (ask/agent/plan/customAgent/cli) | **new** | Counts of interaction modes | Team mix + own mix | Yes | Named |
| `activity.toolCalls`, `activity.toolsByName` | **new** | Tool names are product vocabulary; counts only | Team top tools + own calls | Yes | Named |
| `activity.mcpCalls`, `activity.mcpByServer` | **new** | MCP server names are team configuration | Team top servers (calls, uploader count) + own | Yes | Named |
| `clientVersion` | **new** | Extension version string | Never | Yes | Named (spot outdated installs) |
| `fluencyMetrics` | existing | Opaque blob the server stores for the fluency score; never rendered | Never | Score only | Score only |
| `practice.skillCandidates` | **new (issue #2799)** | Day-level repeated-task clusters reduced to `{ id, sessions }`: `id` is 16 hex chars of SHA-256 over the cluster's sorted shared-keyword tokens — not prompt text, not reversible, no identity; `sessions` is a count | **Team aggregate per candidate hash (sessions, uploader count) + your own sessions** | Yes | Named per user |
| `practice.corrections` | **new (issue #2799)** | Counts only (`moments`, `userCorrections`, `sessions`, `sessionsWithCorrections`) for the entry's (day, workspace); no snippets, files, tools or timestamps | **Team aggregate per repository (moments, share of sessions, uploader count) + your own** | Yes | Named per user |
| `practice.skillsByName` | **new (issue #2799)** | Skill names are workspace/user configuration vocabulary, same class as tool and MCP server names; counts only | **Team top skills (calls, uploader count) + your calls** | Yes | Named per user |
| team fluency distribution | **new (issue #2799)** | Server-side histogram of `users.fluency_score_json` over active uploaders: members per stage, overall and per category; no per-member score is ever emitted | **Histogram + your own stage** | Score only | Score only |

Not sent, now or planned: prompt or completion text, repeated-task example prompts or
shared keywords, correction snippets or matched-pattern labels, file names or paths, tool
arguments or results, git remotes or commit data, session titles, per-request
timestamps, OS user names, raw workspace or machine identifiers in team profiles.

## Practice insights (issue #2799)

The `practice` object rides on each upload entry and is aggregated on the server into the
Team Insights "Practice insights" sections. Semantics: `skillCandidates` is day-level (the
same list on every entry of that day, read once per user+dataset+day), while `corrections`
and `skillsByName` are scoped to the entry's (day, workspace) and read once per
user+dataset+day+workspace — uploads replace a (dataset, day) wholesale, so sibling rows of
a group carry the same payload and are never summed twice.

- **Skill candidates** answer "which recurring tasks should become an org-wide skill?".
  Only the content-free task hash and a session count leave the machine; the hash is stable
  across uploaders so the server can group the same task team-wide. Re-identification in a
  small team (one uploader, many sessions on a hash) falls under the accepted exact-totals
  risk above — no suppression or noise is added.
- **Correction hotspots** answer "where do we keep correcting the agent?", per repository
  (readable names only; hashed-ID rows fold into one fixed "Unnamed workspaces" bucket) as
  moments, sessions with corrections and their share of the repository's sessions.
  A per-repository drill-down (`corrections.trendsByRepository`, issue #3047) charts one
  listed repository's daily correction moments as the team total next to the viewer's own
  series — the same label + team aggregate + own pairing, never a per-peer series, and
  bounded to the repositories already in the table (top 20). The chart payload carries
  numeric arrays only; repository labels stay in the escaped `<select>` options.
- **Skill and MCP adoption** answer "what is the team actually using?": calls and distinct
  uploader counts per skill / MCP server, plus an adoption share for MCP servers.
- **Team fluency distribution** is computed server-side from the stored fluency-score
  blobs of the period's active uploaders — a histogram of members per stage (overall and
  per category), never a per-member score; the viewer sees only their own stage.
- **Practice trends** (`practice.trends` in the projection, no new upload field) are a
  server-side per-day series `{ day, team, own }` for correction moments, skill calls and
  MCP calls over the selected period, zero-filled per day and rendered as a Team/You line
  chart on `/team`. MCP calls are additive across rows; corrections and skill calls use
  the same representative-row dedup as the totals, so multi-model days are not
  double-counted. Only the server-generated ISO day and two counts per point leave the
  database — no labels, no identity.
- **Practice deltas** (`practice.deltas` in the projection, issue #3046, no new upload
  field) compare each practice signal — correction moments, skill calls, skill-candidate
  sessions and MCP calls — in the selected period with the N UTC dates immediately before
  it (`previousStartDay`..`previousEndDay`). Each signal carries only six numbers: the team
  total and your own total for both windows, plus the change percentage for each (`null`
  when the previous window was zero). Totals use the same dedup as the trends and tables.
  No labels, no peer rows, no per-peer deltas; `/team` renders them in the "Change vs
  previous N days" card.
- **Admin named practice view**: `/admin` (already the named surface) additionally lists
  these aggregates per GitHub login — skill-candidate sessions, distinct candidate
  hashes, correction totals and the top skills (≤5) — via `getAdminPracticeRows` joining
  `users` and `computeAdminPracticeInsights`. Member pages and exports never render this
  table.

Model mix vs. estimated cost per team is covered by the existing `model` +
`estimatedCostUsd` aggregates (per-model tokens, share, uploaders, cost) and the model
trend; no additional field was needed.

## Repo AI spend (issue #2805)

The PR AI-cost GitHub Action (`github-action/`) reports **repo-level aggregates only** to
`POST /api/repos/:owner/:repo/ai-spend` (sessions, interactions, tokens, estimated cost,
Copilot AI credits, corrections, work-item count — a closed allowlist enforced by
`validation/aiSpendSchema.ts`; no session detail, titles, paths or prompt text). The
`/ai-spend` dashboard panel and `GET /api/repos/:owner/:repo/ai-spend` render these as
**team aggregates per repository label plus the distinct-uploader count and the viewer's
own totals/share** — the same label projection as the work-context breakdowns above.

**Trust model (deliberate, no repo-ownership check):** any bearer-authenticated team
member may report aggregates for any valid `owner/repo` slug. Verifying that the token
holder can actually see the repository would need extra GitHub API calls and scopes (more
login complexity), which was ruled out for this server: it is a trusted-team tool where
every member is authenticated, rows are stored per uploader and upserted idempotently per
(user, repo, period, PR), the upload rate limit applies, and per-user rows are never
exposed on any member surface. The accepted residual risk is that a member can inflate
another repo's aggregates — the same trust level as the existing `/api/upload`.

## Why this set

The question the Team Server answers for a team lead is *"how is the team
adopting AI tooling, and is that changing?"*. Tokens alone cannot answer it. The
fields above let the pages answer:

- **Models over time**: which models the team actually uses, whether a new model
  is displacing an old one, and what that costs. (`model`, `estimatedCostUsd`)
- **Editors over time**: whether usage moves from chat in the IDE to CLI agents.
  (`editor`)
- **Working style**: ask vs. agent vs. plan mode, how many sessions, how much
  tool and MCP use, which MCP servers the team relies on. (`activity`)
- **Where the work lands**: which repositories get AI help, and how many
  teammates work on each. (`workspaceName`)
- **Hygiene**: which installs are on an old extension version. (`clientVersion`)
- **Practice**: which recurring tasks deserve an org-wide skill, where corrections cluster
  by repository, which skills and MCP servers the team adopts, and how fluency stages
  distribute across the team. (`practice`, team fluency distribution)

## Where it is enforced

- Extension: `vscode-extension/src/backend/services/sharingServerActivity.ts`
  projects the local analysis into the validated `activity` shape and caps its
  size; `buildSharingServerEntries` in `syncService.ts` attaches cost, activity,
  version and practice insights to every entry. The **Configure Team Server Backend**
  panel lists the fields (l10n keys under `teamServer.*`). Practice aggregates are
  computed by the shared `src/teamInsights.ts` (`buildPracticeInsightsLookup` over the
  `practiceSources` that `DailyRollupBuilder` collects during the rollup scan) and
  attached through the shared `practiceGetForRollup()` callback of
  `buildTeamServerEntries` in `src/teamServer/teamServerEntries.ts` — used by the
  extension's `SyncService` and by the desktop app's `uploadToTeamServer`. Only these two
  hosts upload to a Team Server: the CLI (its `--json` is a local payload), the copilot-app
  canvas, the JetBrains plugin and the Visual Studio extension have no upload path, so
  `/team` shows its friendly "no practice insights uploaded yet" empty state until
  uploading clients send the field (see docs/specs/team-practice-insights.md, "Host
  coverage").
- Server: `sharing-server/src/validation/uploadSchema.ts` rejects anything outside
  the shape above (`validatePractice` for the `practice` object);
  `teamBreakdowns.ts` builds the identity-free aggregates and
  `teamPracticeInsights.ts` the practice projection; `routes/adminBreakdown.ts`
  renders the named admin detail. The repo AI-spend surface is enforced by
  `validation/aiSpendSchema.ts` (closed allowlist on ingest) and
  `routes/aiSpendPage.ts` (team aggregate + uploader count + own share only on the
  `/ai-spend` panel).
- Tests: `sharing-server/src/test/teamInsights.test.ts`,
  `sharing-server/src/test/teamPracticeInsights.test.ts` and
  `teamDashboard.test.ts` seed peer identity sentinels and assert they never reach
  member pages, exports or embedded scripts, while work-context labels do appear
  only in aggregate sections. `src/test/teamInsights.test.ts` covers the shared
  computation.
