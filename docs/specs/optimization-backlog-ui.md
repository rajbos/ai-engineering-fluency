---
title: Optimization Backlog — extension UI spec (follow-up for #2806)
description: Spec for the VS Code extension "Optimization" section that lists backlog items with an Apply button and a diff preview before writing — the remaining open slice of #2806 after #2848/#2854 landed the shared module and CLI command on main
created: 2026-12-01
status: implemented (extension Usage Analysis → Insights "Optimization" section; the optional per-item PR button is not implemented yet)
---

# Optimization Backlog — extension UI (follow-up for #2806)

Landed on main by #2848/#2854: the shared `src/optimizationBacklog.ts`
(`collectBacklog()` → items `{ id, kind, title, evidence, apply() }`, where
`apply()` only **plans** a `ChangeSet` and `writeChangeSet()` writes it — dry run
unless told otherwise, write-time symlink-aware path revalidation, no-clobber
`modify`, `.bak` preservation), `src/optimizationBacklogPr.ts` (`openBacklogPr()`
with injected git/gh), the CLI `backlog` command (`--json`, `--apply <id>` dry
run, `--write`, `--pr`, `--include-prompts` redaction), and
[docs/features/OPTIMIZATION-BACKLOG.md](../features/OPTIMIZATION-BACKLOG.md).

This document is the spec for the remaining piece: an **"Optimization"** section in
the VS Code extension that lists the backlog items with an **Apply** button which
shows the diff preview from `apply()` before writing via the existing webview
message pattern.

## Proposed surface

- **Placement**: a section on the Usage Analysis view (alongside Skill Suggestions /
  Tool Curation / Server Memories), rendered by a new module under
  `vscode-extension/src/webview/usage/` (e.g. `optimizationBacklog.ts`) — `main.ts`
  is already over the repo's `max-lines` ceiling, so it keeps only the import and a
  delegated click listener, like the other sections.
- **Data**: the host builds the backlog with `collectBacklog({ workspaceRoot,
  repeatedTasks, curation, serverMemories })` alongside the other usage-analysis
  inputs, and posts the items as plain JSON (`{ id, kind, title, evidence }` — the
  same shape as the CLI's `backlog --json`; with `promptsIncluded` gating
  prompt-derived skill names, mirroring `toBacklogJson()`). The webview never calls
  `apply()`/`writeChangeSet()` itself (no `fs` in webview bundles — only
  `import type` from `src/optimizationBacklog.ts`).
- **Empty state**: when there are no items, a friendly "Nothing actionable right now…"
  block (same wording as the CLI empty state).
- **Per item**: kind badge, title, evidence, and two buttons:
  - **Preview** — posts `{ type: 'backlogPreview', id }`; the host runs
    `item.apply()` (read-only planning) and replies with the `ChangeSet` plus
    `describeChangeSet()` text; the webview renders the per-change preview
    (action, path, `-`/`+` lines) in a `<details>`/modal.
  - **Apply** — posts `{ type: 'backlogApply', id }`; the host runs `apply()` then
    `writeChangeSet(changeSet, workspaceRoot, { dryRun: false })`, which enforces
    workspace confinement and no-clobber at write time, then replies with
    `{ type: 'backlogApplied', id, applied, skipped }`; the section re-renders and
    applied items show their result (or disappear on next refresh).
- Optionally a **PR** button per applied item that posts `{ type: 'backlogPr', id }`
  and the host calls `openBacklogPr(item, workspaceRoot, run)` — same flow as CLI
  `--pr`: new branch, commit, push, `gh pr create`; never merges, never commits to
  main.

## Host-side wiring

- New message handlers in the usage panel's message switch (same pattern as
  `draftCopilotChatWithPrompt` / `openSessionFile`): `backlogPreview`,
  `backlogApply`, `backlogPr`. All host-side calls into `src/optimizationBacklog.ts`
  / `src/optimizationBacklogPr.ts`. Put the logic in a new module under
  `vscode-extension/src/` (e.g. `backend/`), not in `extension.ts`.
- Workspace root = the open workspace folder; `writeChangeSet` re-validates every
  path (symlinks resolved) and skips anything outside it.
- `serverMemories` for `promote-memory` items require `--server`-equivalent consent
  in the UI (network + `gh`); keep them out of the default backlog list in the
  extension unless the user opted in, matching the CLI.

## Checks required when landing this (per .github/instructions/vscode-extension.instructions.md)

1. `views.config.json` (`.github/skills/visual-view-diff/views.config.json`) entry +
   fixture for the usage view's Optimization section state (a new tab/mode needs a
   registered `state` to be screenshotted). NOTE: that file is under `.github/**`,
   which `.github/workflows/guard-agent-config.yml` blocks for agent-authored PRs —
   the PR must be labeled `agent-config-approved` by a maintainer (see AGENTS.md).
2. `pnpm run check:contract` — every posted message (`backlogPreview`,
   `backlogApply`, `backlogPr` and the replies) has a handler on the other side.
3. `pnpm run check:interaction` — clicks every control, including Preview/Apply.
4. `pnpm run visual:diff` — expected changed views named in the PR body; do not
   commit PNGs by hand.
5. Localization: every new user-facing string gets a key in
   `vscode-extension/package.nls.json` **and** `package.nls.zh-cn.json`, consumed via
   `l10n.t()`, with assertions in `vscode-extension/test/unit/l10n.test.ts`
   (English + zh-CN) — this is the "localized strings" follow-up named in
   OPTIMIZATION-BACKLOG.md.
6. Webview sanitizer for the payload (allowlist fields, like
   `sanitizeRepeatedTaskCluster()`), so older/cached payloads render safely.
7. Unit tests: a `webview-optimizationBacklog.test.ts` (rendering, HTML escaping,
   empty state, preview/apply button wiring) mirroring
   `webview-skillSuggestions.test.ts`; host-side tests for the message handlers.
8. `pnpm run validate` must report 0 errors and 0 warnings; keep new rendering code
   out of `main.ts`; respect the `max-lines` ceiling.

## Out of scope (same as #2806)

- Auto-applying without user confirmation (Apply always follows the preview).
- Editing files outside the open workspace.
- Anything uploaded to the sharing server — backlog items are local-only.
