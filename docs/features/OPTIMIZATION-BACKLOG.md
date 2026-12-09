# Optimization backlog

The insight engines find improvements but mostly stop at reporting. The optimization backlog turns four of them into a change you can review (issue #2806).

| Kind | Source | Planned change |
|---|---|---|
| `create-skill` | Repeated tasks (`src/repeatedTasks.ts`) | New `.github/skills/<name>/SKILL.md` scaffold with frontmatter. It holds shared keywords only, never prompt text. |
| `remove-unused-mcp` | Tool curation (`src/toolCuration.ts`) | Remove the server from workspace MCP config files; the original is kept as `<file>.bak`. |
| `remove-unused-skill` | Tool curation | Rename the workspace `SKILL.md` to `SKILL.md.bak`. |
| `promote-memory` | Copilot server memories (`src/copilotServerMemories.ts`) | Append the promotion block to `AGENTS.md` or `.github/copilot-instructions.md`. |

## How it works

`collectBacklog()` in `src/optimizationBacklog.ts` returns items `{ id, kind, title, evidence, apply() }`. `apply()` only **plans** a `ChangeSet`; `writeChangeSet()` writes it and is a dry run unless told otherwise. Ids are `<kind>-<hash of the finding>`, so they stay stable between runs. Every path is confined to the workspace (symlinks resolved), and a file edited since planning is not overwritten.

Backlog items are local-only; nothing is uploaded.

## CLI

See [`backlog` in the CLI reference](../cli/README.md#backlog--optimization-backlog). `--apply <id>` is a dry run until `--write` is added. `--apply <id> --pr` opens a pull request through `openBacklogPr()` in `src/optimizationBacklogPr.ts` (git and `gh` are injected, so it is testable and host-neutral).

## Extension (VS Code)

The Usage Analysis view's Insights tab has an **Optimization backlog** section listing the same items. **Preview** plans the item host-side (`apply()` — a dry run) and shows the exact per-file changes; **Apply** writes them through `writeChangeSet(..., { dryRun: false })` inside the open workspace only. The webview renders from the shared payload's `optimizationBacklog` field (item list only — plans are recomputed host-side on every click) and posts `backlogPreview`/`backlogApply`; the host replies with `backlogPreviewResult`/`backlogApplyResult`. Strings are localized (`usage.optimization.*` in `package.nls.json` + `zh-cn`).

## Not yet done

Follow-ups from #2806: the same view in the other hosts (desktop, Visual Studio, JetBrains — they can render the shared `optimizationBacklog` payload / CLI `backlog --json` with no per-host logic), and a PR button in the extension UI (the CLI already has `--pr`).
