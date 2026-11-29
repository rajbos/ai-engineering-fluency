# Work view

**Command:** `AI Engineering Fluency: Show Work Items` (`aiEngineeringFluency.showWorkItems`)

Agent sessions from the last 30 days, grouped into **work items**: the sessions that belong to
the same pull request, issue or branch, whichever editor they ran in. Workspace grouping
([WORKSPACE-GROUPING.md](WORKSPACE-GROUPING.md)) answers "which sessions ran in the same
repository"; this view answers "which of those were the same piece of work, and is it still
moving".

## How sessions are linked

| Evidence | Source | Strength |
|---|---|---|
| Pull request | Claude Code `pr-link` events; GitHub pull request URLs in a session title | Strong, no time limit |
| Issue | GitHub issue URLs in a session title | Strong, no time limit |
| Reference | `owner/name#123` or `#123` in a session title; an issue number in a branch name (`fix/2677-backup`) | Strong, no time limit |
| Branch | Claude Code `gitBranch`, Copilot CLI `branch` (`session-store.db`, `workspace.yaml`), Codex `git.branch`, Hermes `git_branch` | Only within 7 days of the first session on that branch |

- Issues and pull requests share one number space on GitHub, so a reference is keyed by
  `repository#number` whatever its kind.
- Links are transitive. A session on `fix/2677-backup` joins the one that opened PR #2690 when
  a third session mentions both.
- A branch only counts inside a known repository, and never for `main`, `master`, `develop`,
  `trunk` or a detached `HEAD`.
- An item joined by nothing but a shared branch is tagged **Weak**. It is probably one piece of
  work, but a checkout left on an old branch looks the same.
- A session that carries more than three branches or references (a "review every open PR"
  session) is shown on its own and tagged **Multi-topic**. Letting it link would glue unrelated
  work into one item.

## What the view shows

- **Tiles:** active now, recent, stale, cross-editor, weak, and the sessions that have no pull
  request, issue or branch signal at all.
- **Status:** active (last activity within 2 hours), recent (within 7 days), stale (older). This
  is activity only; the view does not know whether a pull request is open or merged.
- **Filters:** status, editor, cross-editor only, hide weak.
- **Table:** work items grouped by repository. Expand a row to see its sessions.

## Limits

- VS Code Copilot Chat, Windsurf and Claude Desktop sessions record no branch, so they only join
  an item through a reference in their title.
- Codex sessions that exist only as database rows (no rollout file) carry no branch.
- Similar work with no shared key is not linked: there is no file-overlap or prompt-similarity
  matching yet.
- The view is in the VS Code extension only. The shared code (`src/workItems.ts`,
  `src/workItemCollector.ts`, `src/workItemsViewBuilder.ts`) is editor-neutral.

Titles, branch names and repository names are derived locally and are never uploaded.
