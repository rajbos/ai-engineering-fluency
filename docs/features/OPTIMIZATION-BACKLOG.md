# Optimization backlog

The insight engines find improvements but mostly stop at reporting. The optimization backlog turns four of them into a change you can review (issue #2806).

| Kind | Source | Planned change |
|---|---|---|
| `create-skill` | Repeated tasks (`src/repeatedTasks.ts`) | New `.github/skills/<name>/SKILL.md` scaffold with frontmatter. It holds shared keywords only, never prompt text. |
| `remove-unused-mcp` | Tool curation (`src/toolCuration.ts`) | Remove the server from workspace MCP config files; the original is kept as `<file>.bak`. |
| `remove-unused-skill` | Tool curation | Rename the workspace `SKILL.md` to `SKILL.md.bak`. |
| `promote-memory` | Copilot server memories (`src/copilotServerMemories.ts`) | Append the promotion block to `AGENTS.md` or `.github/copilot-instructions.md`. See below. |

## What `promote-memory` does for you

Copilot keeps a **server-side memory store per repository**: facts it learned while
working in that repo (conventions, decisions, gotchas). When a fact is not yet written
down in the repo, Copilot re-learns it from scratch in later sessions — you pay for it
again and again, in tokens and in repetition.

The `promote-memory` item finds exactly those: with `backlog --server` (CLI) the
server-side store is read through the GitHub CLI, and memories that (a) do not cite an
existing instruction/documentation file and (b) were re-learned more than once become
**promotion candidates**. `apply()` plans one append to the repo's instruction file
(`AGENTS.md`, or `.github/copilot-instructions.md` — whichever the analysis names as
the target) with a ready-to-review Markdown block (`renderPromotionMarkdown()`): the
grouped facts, each with the source memories behind it. Nothing is deleted or moved —
the server-side memories stay where they are; the point is to document them once in the
repo so Copilot stops re-learning them. In the extension this item only appears when
the user opts into the server read (network + `gh`), matching the CLI's `--server`.

## How it works

`collectBacklog()` in `src/optimizationBacklog.ts` returns items `{ id, kind, title, evidence, apply() }`. `apply()` only **plans** a `ChangeSet`; `writeChangeSet()` writes it and is a dry run unless told otherwise. Ids are `<kind>-<hash of the finding>`, so they stay stable between runs. Every path is confined to the workspace (symlinks resolved), and a file edited since planning is not overwritten.

Backlog items are local-only; nothing is uploaded.

## CLI

See [`backlog` in the CLI reference](../cli/README.md#backlog--optimization-backlog). `--apply <id>` is a dry run until `--write` is added. `--apply <id> --pr` opens a pull request through `openBacklogPr()` in `src/optimizationBacklogPr.ts` (git and `gh` are injected, so it is testable and host-neutral).

## Extension UI

Usage Analysis → Insights has an **Optimization** section (issue #2806, specified in
[../specs/optimization-backlog-ui.md](../specs/optimization-backlog-ui.md)). The host
projects the items with the shared `toBacklogJson()` into the usage payload; the section
renders one card per item with a kind badge, title, evidence, **Preview** and **Apply**.

- **Preview** asks the host for the planned `ChangeSet` plus `describeChangeSet()` text;
  the host dry-runs `writeChangeSet()` and replies with the change set — **redacted**
  (`redactChangeSet()`) unless the new `aiEngineeringFluency.optimizationBacklog.includePromptContent`
  setting is on — and the webview renders the per-change action, path and `-`/`+` lines.
- **Apply** always follows the preview: the confirm button inside the preview posts
  `backlogApply`; the host re-plans from a fresh read, dry-runs first (any skipped change
  refuses the whole item), then writes with `writeChangeSet(..., { dryRun: false })`,
  which re-validates every path against the workspace and refuses clobbers at write time.
  The analysis then refreshes so the applied item disappears.

All planning and writing lives in `src/optimizationBacklog.ts`; the host side is
`vscode-extension/src/backend/optimizationBacklog.ts`, the webview side
`vscode-extension/src/webview/usage/optimizationBacklog.ts`. The webview only imports
types from the shared module, so no `fs` reaches the webview bundle.
