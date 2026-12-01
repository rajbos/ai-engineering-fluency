---
title: Optimization Backlog
description: Turn insight-engine findings (skill suggestions, unused MCP servers/skills, memory files) into reviewable one-click changes with dry-run plans, workspace-confined applies and PR-via-gh flow
created: 2026-11-30
status: current
---

# Optimization Backlog

The insight engines detect improvement opportunities but mostly stop at **reporting**:
repeated tasks → skill candidates (`src/repeatedTasks.ts`; the "Create skill with Copilot"
button from #2287 only drafts a chat prompt), unused MCP servers/skills
(`src/toolCuration.ts`), stale memory files (`src/copilotMemoryFiles.ts`). The
**optimization backlog** (issue #2806) turns those findings into a typed list of
actionable items whose `plan()` produces a reviewable **ChangeSet** — the exact file
edits, with before/after content — that remediates the finding.

Shipped in this slice: the shared module, its unit tests, and the CLI `backlog`
command. The extension "Optimization" section with an Apply button + diff preview is
specified in [../specs/optimization-backlog-ui.md](../specs/optimization-backlog-ui.md)
and lands as a follow-up.

## Data flow

```
repeatedTasks (buildRepeatedTaskReport) ─┐
curation (analyzeToolCuration) ──────────┼─► buildOptimizationBacklog(input, { workspaceRoot })
memoryFiles (analyzeMemoryFiles) ────────┘         │
                                                   ▼
                              OptimizationBacklogItem[]  { kind, id, title, evidence, plan() }
                                                   │  plan() → ChangeSet { edits: [{ action, path, before, after, toPath? }] }
                                                   ▼
                              CLI: backlog [--json] | backlog --apply <id> [--dry-run] [--pr]
                              (future) extension: Optimization section, Apply → diff preview → apply
```

- **Shared, host-neutral**: everything lives in `src/optimizationBacklog.ts` (pure
  Node `fs`/`path`, no `vscode` import), so the CLI, the extension host and the
  desktop app all build the same backlog from the same inputs. Hosts differ only in
  how they gather the inputs — the CLI uses `discoverSessionFiles()` +
  `calculateUsageAnalysisStats({ includeRepeatedTasks: true })` +
  `buildMcpEntriesFromJson()`/`discoverSkillEntries()` +
  `discoverAllMemoryFiles()`, exactly like the `skill-suggestions`, `curation` and
  `memory-files` commands.
- **Kinds and stable ids**: `create-skill:<suggested-name>` (from
  `suggestSkillName(cluster)`), `remove-unused-mcp:<server>`,
  `remove-unused-skill:<skill>`, `promote-memory:<fnv1a of the memory file path>`.
  Ids derive only from the finding, so the same data yields the same ids across
  runs; duplicate ids (two clusters suggesting the same skill name) collapse to the
  first item. Items are grouped by kind in the canonical order
  (`OPTIMIZATION_BACKLOG_KINDS`) and sorted by id, so listing is deterministic.
- **Serialization**: hosts send/print `toBacklogItemView(item)` (`{ kind, id, title,
  evidence }`) — never the `plan` function. The webview only ever `import type`s from
  the module, so its `fs` import never reaches a webview bundle.

## Item kinds and what `plan()` produces

| Kind | Source | Plan (ChangeSet edits) |
|---|---|---|
| `create-skill` | each repeated-task cluster | `create .github/skills/<name>/SKILL.md` — Agent Skills frontmatter (`name`, quoted single-line `description` built from the representative prompt) over a review-me scaffold grounded in the cluster's prompts/keywords/evidence. No-op with a note when the file already exists. |
| `remove-unused-mcp` | curation servers with 0 used tools and a config file **inside the workspace** | per config file: strict JSON → `create <file>.bak` (original preserved verbatim) + `edit <file>` with the `servers["<name>"]` entry removed; JSONC → single `edit <file>` with the entry appended as a commented-out block. Everything outside the removed span is preserved byte-for-byte. |
| `remove-unused-skill` | curation `unusedTools` with `source: 'skill'` inside the workspace | `move <skill>/SKILL.md → <skill>/SKILL.md.disabled` — the skill stops being discovered, content preserved. |
| `promote-memory` | repo-scope memory files whose `workspaceName` resolves to the workspace root, stalest first | `edit AGENTS.md` (or `create` when missing): appends a `<!-- ai-engineering-fluency:promoted-memory <id> -->`-marked section with the memory content. The original memory file is never touched. No-op with a note when already promoted. |

## Safety rules (enforced in the shared module, not by callers)

1. **`plan()` is a dry run** — it only reads, never writes.
2. **Workspace confinement**: every edit path (and every `move` destination) goes
   through `resolveInsideWorkspace()`, which throws `OptimizationBacklogError` for
   `..`, absolute paths or anything resolving outside the workspace root. The CLI's
   workspace root is the git toplevel of the cwd (else the cwd). `applyChangeSet()`
   re-validates every path at write time, so even a crafted ChangeSet cannot write
   outside the workspace. Applying never touches files outside the current workspace
   (user-level `~/.mcp.json`, other repos' skills, etc. are simply not planned).
3. **Never silent deletion**: removed MCP entries are preserved as a `.bak` copy or
   commented-out block; removed skills are moved to `SKILL.md.disabled`; promoted
   memory files stay in place. `applyChangeSet` performs no deletions at all.
4. **No clobbering**: `edit` checks the on-disk content against the planned `before`
   and fails loudly when the file changed since `plan()`; `create` refuses to
   overwrite an existing file with different content.
5. **PR flow** (`--pr`): refuses to run on `main`/`master`; commits only on a fresh
   `feat/optimization-backlog-<id>` branch; opens the PR with `gh pr create`; **never
   merges and never commits to main**.

## CLI surface

```bash
ai-engineering-fluency backlog                          # text list
ai-engineering-fluency backlog --json                   # { workspaceRoot, count, items, groups }
ai-engineering-fluency backlog --apply <id> --dry-run   # print the ChangeSet, write nothing
ai-engineering-fluency backlog --apply <id>             # write inside the workspace only
ai-engineering-fluency backlog --apply <id> --pr        # apply + branch + commit + gh pr create
ai-engineering-fluency backlog --apply <id> --json      # { item, dryRun, changeSet, applied }
ai-engineering-fluency backlog --window 7               # curation look-back window (default 30)
ai-engineering-fluency backlog --json --include-prompts # do not redact ChangeSet content
```

`--json` redacts ChangeSet file content (`<redacted N chars, fnv1a:…>`) unless
`--include-prompts` is passed — same convention as `skill-suggestions --json`, since
skill scaffolds embed the user's own prompts and memory promotions embed memory text.
Item lists (`items`/`groups`) never contain prompt text. An empty backlog renders a
friendly empty state in text mode and `count: 0` in JSON on every host.

## Privacy

- Backlog items are **local-only**; nothing new is uploaded to the sharing server.
- Item `evidence` carries counts, repositories, file names and staleness — never full
  prompt text. `plan()`/ChangeSet content (which does embed prompts/memory text) is
  only produced on explicit `--apply` and redacted in `--json` unless opted in.

## Tests

- `src/test/optimizationBacklog.test.ts` — grouping, id stability, dedupe, plan
  output per kind (strict-JSON `.bak`, JSONC comment block, skill move, memory
  promotion, skill scaffold incl. hostile-prompt frontmatter), workspace-confinement
  and no-clobber guarantees of `applyChangeSet`, redaction and formatting.
- `cli/src/test/backlog.test.ts` — payload/report builders, apply-target resolution,
  dry-run vs real apply, `--json` redaction, workspace-root resolution, and the `--pr`
  flow with stubbed git/gh (refuses main, never merges, happy path, push failure).
- `cli/src/test/cliJsonStdout.test.ts` — `backlog --json` keeps stdout parseable.
- `cli/src/test/docsCoverage.test.ts` — the `### backlog` section in
  [docs/cli/README.md](../cli/README.md) documents the command and every option.
