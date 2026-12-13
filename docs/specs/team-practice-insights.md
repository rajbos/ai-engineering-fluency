# Spec: Team-level practice insights (issue #2799)

**Status**: Slice 1 — shared computation + server aggregates + `/team` sections
**Related**: [docs/sharing-server/TEAM-DATA-SCOPE.md](../sharing-server/TEAM-DATA-SCOPE.md), [sharing-server/AGENTS.md](../../sharing-server/AGENTS.md), [docs/FLUENCY-LEVELS.md](../FLUENCY-LEVELS.md)

## Goal

The `/team` page today shows usage aggregates only (tokens, models, repositories, modes,
cost). The practice signals the product already computes locally — repeated tasks / skill
candidates (`src/repeatedTasks.ts`), correction moments (`src/correctionDetection.ts`),
tool curation / MCP and skill usage (`src/toolCuration.ts`) — are deliberately dropped from
team uploads. This slice adds **aggregate-only** versions of them so an engineering manager
can answer "what should we standardize on?": which recurring tasks deserve an org-wide
skill, where corrections cluster by repository, which MCP servers and skills the team
actually adopts, and how fluency stages distribute across the team.

Out of scope (unchanged): per-member drill-down of these signals (the data separation
contract forbids it), local fluency scoring rules, and the CLI `--json` payload.

## Upload schema (new optional `practice` field per entry)

The extension/desktop attach one `practice` object to each upload entry. All fields are
counts or fixed-vocabulary labels; the field is validated as a closed set by
`sharing-server/src/validation/uploadSchema.ts` (`validatePractice`).

```jsonc
{
  "day": "2026-03-01", "model": "...", /* ...existing entry fields... */
  "practice": {
    // Day-level: the uploader's top repeated-task clusters, as counts only.
    // Same list on every entry of that day; the server reads one row per
    // (user, dataset, day).
    "skillCandidates": [{ "id": "9f2c…16 hex chars", "sessions": 4 }],   // ≤ 10 items
    // (day, workspace)-level: correction counters for the entry's workspace.
    // The server reads one row per (user, dataset, day, workspace_id).
    "corrections": { "moments": 5, "userCorrections": 2, "sessions": 9, "sessionsWithCorrections": 3 },
    // (day, workspace)-level: skill invocation counts, name → count (≤ 50 keys).
    "skillsByName": { "pdf": 2 }
  }
}
```

Caps (mirrored client-side in `src/teamInsights.ts` and server-side in
`sharing-server/src/config.ts`): `practice` JSON ≤ 8 KB per entry; `skillCandidates` ≤ 10
items, `id` exactly 16 lowercase hex chars, `sessions` a non-negative integer ≤
10,000,000; every `corrections` counter likewise; `skillsByName` ≤ 50 keys, key ≤ 128
chars, counts ≤ 10,000,000. Unknown keys are rejected, so a newer client cannot smuggle
free text into a field the dashboards render as a label.

### Privacy argument per field (against sharing-server/AGENTS.md)

| Field | Why it is team-safe |
|---|---|
| `skillCandidates[].id` | `sha256` over the cluster's sorted shared-keyword tokens, truncated to 16 hex chars. It is not prompt text and is not reversible to it; it carries no identity, machine, workspace or timestamp. It is stable across uploaders on purpose, so the server can group the same recurring task team-wide (same reasoning as the HMAC-hashed workspace IDs already allowed in team profiles). Keyword tokens are content words ≥ 3 chars with stopwords removed — the hash is a pseudonymous task label, not an anonymous-identity alias. |
| `skillCandidates[].sessions` | A count. In a small team, "one uploader ran this task 4 times" can point at a person; that re-identification risk is explicitly accepted by the contract for exact aggregates, so no suppression, rounding or noise is added. |
| `corrections.*` | Counts only — no moment snippets, no matched-pattern labels, no file paths, no tool names, no turn numbers, no timestamps. `moments` = user-corrections + edit-retries + edit-self-corrections + tool-errors + agent-self-corrections (retried/escalated subsets are not double counted). |
| `skillsByName` keys | Skill names are workspace/user configuration vocabulary — the same class of label as tool names and MCP server names, which the team projection already allows. Counts only, no skill descriptions or paths. |

Never sent (unchanged): prompt or completion text, example prompts, shared keywords,
correction snippets, file paths, tool arguments, session titles, per-request timestamps.

## Shared computation — `src/teamInsights.ts`

Logic lives in shared `src/` (per the repo rule that hosts never reimplement it); the
server only validates, stores and aggregates the resulting counts.

- `buildSkillCandidateAggregates(sources)` — clusters first user prompts with the
  existing `detectRepeatedTasks()` machinery, then reduces each cluster to
  `{ id, sessions }` where `id = hashSkillCandidateId(cluster.sharedKeywords)`.
  Top 10 by sessions. Prompts, example prompts and keywords never leave the function.
- `buildCorrectionsAggregate(sources)` — sums `CorrectionCounts` into
  `{ moments, userCorrections, sessions, sessionsWithCorrections }`.
- `buildSkillsByName(sources)` — caps `skillCalls.byName` with the same
  `capNamedCounts()` used for `activity.toolsByName`.
- `buildTeamPracticeInsights(sources)` — combines the three into the `practice` upload
  object (omitting empty parts).

`src/teamServer/teamServerEntries.ts` gains an optional
`getPracticeForRollup({ day, workspaceId })` callback in `TeamServerEntryOptions`; when it
returns a payload it is attached as `entry.practice`. Hosts that have not wired session
analysis yet simply omit the callback and upload unchanged (the CLI `--json` payload is
untouched).

**Slice 2 (landed):** the rollup scan itself collects the sources —
`DailyRollupBuilder.computeDailyRollupsFromLocalSessions` now also returns
`practiceSources` (one per cached session, dated by its last interaction, tagged with its
workspace id, carrying only `firstUserPrompt`/`correctionCounts`/`skillCalls` from the
cached usage analysis). Both uploading hosts attach the payloads through the shared
`practiceGetForRollup()` helper (src/teamServer/teamServerEntries.ts), which groups the
sources with `buildPracticeInsightsLookup()` (src/teamInsights.ts): the VS Code extension
in `SyncService.buildSharingServerEntries`, the desktop app in `desktop/src/teamServer.ts`
`uploadToTeamServer` (payload composition extracted to the Electron-free
`desktop/src/teamServerUpload.ts` `buildDesktopUploadEntries`, regression-tested in
`desktop/src/test/teamServerUpload.test.ts`). The Configure Team Server Backend panel
lists the new `practice` field (l10n keys `teamServer.fields.practiceName` /
`teamServer.fields.practiceExample` / `teamServer.practiceNote`, covered in
`vscode-extension/test/unit/l10n.test.ts`).

## Host coverage (close-out)

| Host | Uploads to a Team Server | Sends `practice` | Where |
|---|---|---|---|
| VS Code extension | yes | yes (slice 2, #2822) | `SyncService.buildSharingServerEntries` → shared `practiceGetForRollup()` |
| Desktop app (Electron tray) | yes | yes (slice 3, #2865) | `uploadToTeamServer` → `buildDesktopUploadEntries` (desktop/src/teamServerUpload.ts) → shared `practiceGetForRollup()`; locked by `desktop/src/test/teamServerUpload.test.ts` |
| CLI | no upload command (its `--json` is a local payload, deliberately untouched) | n/a | — |
| copilot-app canvas | uploads nothing itself (runs the CLI against local logs; see `copilot-app/skills/ai-fluency/SKILL.md`) | n/a | — |
| JetBrains plugin | no upload path (spawns the bundled CLI for local webview JSON only, `CliBridge.kt`) | n/a | — |
| Visual Studio extension | no upload path (same `CliBridge.cs` pattern) | n/a | — |

All upload decisions live in shared `src/`; no host reimplements the practice computation
(AGENTS.md "CLI Must Reuse Shared Functions", desktop.instructions.md). Hosts that do not
upload never produce empty sections on `/team`: when no uploader sent `practice` in the
period, `renderTeamPractice` (sharing-server/src/routes/teamPracticePage.ts) renders one
friendly empty-state card ("No practice insights were uploaded in this period yet…")
instead of blank cards, and each individual card is omitted when its slice is empty.

## Server side

- `db.ts`: additive migration adds a nullable `practice_json TEXT` column to
  `usage_uploads` (same pattern as `activity_json`); `upsertUpload` stores it; new read
  helpers return the rows plus the uploaders' stored fluency scores.
- `teamPracticeInsights.ts` (new): `computeTeamPracticeInsights(viewerId, startDay,
  endDay, activeUserCount)` builds the identity-free projection below from the stored
  rows. Dedup semantics: one representative row per (user, dataset, day, workspace_id)
  for `corrections`/`skillsByName`, and per (user, dataset, day) for `skillCandidates` —
  uploads are delete-then-insert per (dataset, day), so all rows of a group carry the same
  payload in one sync.
- `teamInsights.ts`: `TeamInsights` gains a top-level `practice` key, so
  `GET /api/team-insights`, `/team` and `/team/export?format=json` all expose the same
  authorized projection (`Cache-Control: private, no-store` as today).

### Projection shape

```ts
practice: {
  skillCandidates: Array<{ id: string; sessions: number; uploaders: number; ownSessions: number }>;
  corrections: {
    team: { moments; userCorrections; sessions; sessionsWithCorrections; uploaders };
    self: { moments; userCorrections; sessions; sessionsWithCorrections };
    byRepository: Array<{ label; moments; userCorrections; sessions; sessionsWithCorrections;
                          sharePercent; uploaders; ownMoments; ownSessionsWithCorrections; ownSessions }>;
    // Issue #3047: one zero-filled daily series per byRepository entry, same order.
    trendsByRepository: Array<{ label; points: Array<{ day; team; own }> }>;
  };
  skills: Array<{ name: string; calls: number; activeUsers: number; ownCalls: number }>;
  mcpAdoption: Array<{ name: string; calls: number; uploaders: number; adoptionPercent: number; ownCalls: number }>;
  fluency: {
    scoredMembers: number; selfOverallStage: number | null;
    overall: Array<{ stage: 1|2|3|4; members: number }>;
    categories: Array<{ category: string; stages: Array<{ stage: 1|2|3|4; members: number }> }>;
  };
}
```

- Repository labels come from `workspaceName` (opt-in readable names); rows without one
  fold into a single fixed `Unnamed workspaces` bucket — hashed workspace IDs are never
  shown (they are stable aliases).
- `sharePercent` = 100 × sessionsWithCorrections / sessions (share of the repository's
  sessions that had a correction moment).
- `mcpAdoption` reuses the `activity.mcpByServer` counters already uploaded; `adoptionPercent`
  = 100 × uploaders / active uploaders in the period.
- `fluency` is computed server-side from `users.fluency_score_json` (uploaded via
  `/api/fluency-score`) for uploaders active in the window: a histogram of members per
  stage, overall and per category. No per-member stage is ever emitted; the viewer's own
  stage is the only self value. Category names are the fixed product vocabulary from
  `fluencyLevelData.json`. This answers "how many members per stage, per category" without
  exposing anyone's score.
- Model mix vs. cost per team is already covered by `dimensions.models` (tokens, share,
  uploaders, est. cost per model) plus `cost` totals and `trends.models`; no new field.

## `/team` page sections

A new "Practice insights" group of cards on `/team` (rendered by
`routes/teamPracticePage.ts`, inserted from `teamPage.ts` like the breakdown sections),
inside the existing 7/30/90-day tabs and Team/You semantics:

1. **Practice trends** — per-day line chart (Chart.js, bundled locally) with Team/You
   datasets and mode buttons for corrections, skill calls and MCP calls; zero-filled per
   period day. Series points are `{ day, team, own }` only (`practice.trends` in the
   projection); MCP calls are additive across rows, corrections/skill calls use the same
   per-(user, dataset, day, workspace) representative-row dedup as the totals.
2. **Skill candidates** — id (short hash), team sessions, uploaders, your sessions.
3. **Correction hotspots** — per repository: moments, sessions with corrections, share of
   sessions, uploaders, your moments.
4. **Skill adoption** — name, team calls, uploaders, your calls, plus a bar chart of
   adoption % (active users / active uploaders).
5. **MCP adoption** — name, calls, uploaders, adoption %, your calls, plus a bar chart.
6. **Team fluency distribution** — members per stage (overall + per category), with your
   own stage marked.

All labels are HTML-escaped; candidate ids are hex. The page's existing "names are hidden,
not guaranteed anonymous" warning covers the re-identification note for these counts.

## Admin-side named view

`/admin` gets an additional "Practice insights — named" card
(`renderAdminBreakdown` in `routes/adminBreakdown.ts`, fed by `getAdminPracticeRows(days)`
in `db.ts` joining `users` for the GitHub login and `computeAdminPracticeInsights` in
`teamPracticeInsights.ts`): per login — skill-candidate sessions, distinct candidate
hashes, correction totals (moments / user-corrected / sessions / sessions-with) and the top
skills (≤5). The same representative-row dedup applies, so multi-model days are not
double-counted. This is admin-only surface: the contract in
`docs/sharing-server/TEAM-DATA-SCOPE.md` already allows named rows on `/admin`, and member
pages never render this table.

## Tests

- `src/test/teamInsights.test.ts` — shared module: candidate hashing stability and
  content-freedom, top-N cap, corrections summing, skills capping, empty input.
- `sharing-server/src/test/teamPracticeInsights.test.ts` — fixture DB: projection key
  allowlist, sentinel absence (peer logins, fluency blobs, prompts), dedup semantics,
  per-repository hotspots, adoption %, fluency histogram, per-day trend series
  (zero-filled, team/own, out-of-period rows excluded), `/team` HTML chart elements, admin
  named view (`computeAdminPracticeInsights` + `renderAdminBreakdown`), route auth (401
  unauthenticated, bearer OK, `private, no-store`), `/team` HTML contains the sections
  and no sentinels.
- `sharing-server/src/test/teamDashboard.test.ts` — `/admin` carries the named practice
  card while member `/team` never renders `admin-practice-table`.
- `sharing-server/src/test/uploadSchema.test.ts` — `validatePractice` accept/reject cases.
- `sharing-server/src/test/teamInsights.test.ts` — extend the projection allowlist with
  `practice`.

## Client-side "promote to skill" prompt (#3048)

The VS Code extension turns the anonymous candidate hashes back into something actionable,
on the user's own machine only. After a successful Team Server upload, `SyncService`
reads `practice.skillCandidates` from the existing authenticated `/api/team-insights?days=30`
projection (`SharingServerUploadService.fetchTeamSkillCandidates`), and
`matchTeamSkillCandidates` (src/teamSkillCandidates.ts) re-clusters the same local session
sources per UTC day through `clusterSkillCandidates` — the one path the upload's
`buildSkillCandidateAggregates` also uses — so a local cluster carries exactly the id the
server aggregated it under. A candidate qualifies when at least two uploaders other than the
viewer hit it. `vscode-extension/src/teamSkillPrompt.ts` then offers the best undismissed
match ("Draft skill" / "Not this task" / "Don't show these"); "Draft skill" puts
`buildSkillCreationPrompt` with the user's own example prompts into a new agent chat as a
draft. Nothing new is uploaded and no server field changed. It uses the shared notification
budget (kind `teamSkillCandidate`, at most once a week) and the
`aiEngineeringFluency.teamSkillCandidates.notificationsEnabled` setting.

## Follow-up slices (not in this one)

- Deeper trend analytics (week-over-week deltas, per-repository trend drill-down).
- Client-side prompts/suggestions driven by the aggregates (e.g. "promote this candidate to
  a skill"): the VS Code part landed with #3048, see above; the desktop app does not prompt yet.

Status after the host-coverage close-out: per-day practice trends (`practice.trends`,
Team/You line chart) and the skill/MCP adoption bar charts landed in slice 4 (#2865), so
the follow-up list above is reduced to the week-over-week deltas, the per-repository trend
drill-down and the client-side "promote to skill" suggestions — all still open, recorded on
issue #2799. The deltas (#3046) have since landed as `practice.deltas`: each signal's team
and own totals against the preceding window of the same length, rendered in the "Change vs
previous N days" card (`routes/teamPracticeDeltasCard.ts`, computed in
`teamPracticeDeltas.ts`).
