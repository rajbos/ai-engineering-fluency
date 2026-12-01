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

## Not yet done

Follow-ups from #2806: the extension/other-host view with an Apply button and diff preview, and localized strings for it.
