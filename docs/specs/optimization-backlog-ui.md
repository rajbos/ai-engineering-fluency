---
title: Optimization Backlog UI (extension follow-up spec)
description: Spec for the VS Code extension "Optimization" section that lists backlog items with an Apply button and a diff preview before writing — the UI slice of issue #2806 that did not land in the first PR
created: 2026-11-30
status: proposed
---

# Optimization Backlog — extension UI (follow-up for #2806)

The first slice of #2806 shipped the shared `src/optimizationBacklog.ts` and the CLI
`backlog` command (see [../features/OPTIMIZATION-BACKLOG.md](../features/OPTIMIZATION-BACKLOG.md)).
This document is the spec for the remaining piece: an **"Optimization"** section in
the VS Code extension that lists the backlog items with an **Apply** button which shows
the diff preview from `plan()` before writing via the existing webview message pattern.

The webview wiring is deliberately not in the first PR: the usage webview's `main.ts`
is already over the repo's `max-lines` ceiling, and a new section needs
`views.config.json` registration, `check:contract` / `check:interaction`,
localization keys with `l10n.test.ts` coverage and visual-diff fixtures — a PR of its
own.

## Proposed surface

- **Placement**: its own section on the Usage Analysis view (next to Skill
  Suggestions / Tool Curation / Memory Files), or a new tab if the panel's
  `VIEW-HIERARCHY.md` rules favor that. Rendered from the **same JSON payload** the
  CLI emits (`createBacklogPayload()` → `{ workspaceRoot, count, items, groups }`), so
  no per-host logic exists: the extension host builds the backlog with
  `buildOptimizationBacklog()` and posts `toBacklogItemView()` items to the webview.
- **Empty state**: when `count === 0`, a friendly "Nothing actionable right now…"
  block (same wording as the CLI empty state).
- **Per item**: kind badge, title, evidence, and two buttons:
  - **Preview** — posts `{ type: 'backlogPreview', id }`; the host runs `item.plan()`
    (dry run, read-only) and replies with the `ChangeSet` (redacted client-side if
    needed); the webview renders `formatChangeSet()`-style diff (per edit: action,
    path, `-`/`+` lines) in a modal/`<details>`.
  - **Apply** — enabled only after the preview was shown for that item (or asks for
    confirmation with the diff inline); posts `{ type: 'backlogApply', id }`; the
    host runs `applyChangeSet(workspaceRoot, changeSet)` — which re-validates every
    path against the workspace root and refuses to clobber changed files — then
    replies `{ type: 'backlogApplied', id, applied }` and the section re-renders
    (applied items show as done / disappear on next refresh).

## Host-side wiring (extension.ts pattern)

- Build the backlog alongside the existing usage-analysis inputs
  (`computeCurationAnalysis` / `computeMemoryFilesAnalysis` / repeated-task report in
  `calculateUsageAnalysisStats`) and thread `BacklogItemView[]` through the usage
  payload builders, projected like `toMemoryFilesAnalysisView()` if size matters.
- New message handlers in the panel's message switch (same pattern as
  `draftCopilotChatWithPrompt` / `openSessionFile`): `backlogPreview` and
  `backlogApply`. Both are host-side calls into `src/optimizationBacklog.ts`; the
  webview never calls `plan()` itself (no `fs` in webview bundles — only
  `import type` from the module).
- Workspace root = the VS Code workspace folder(s); `applyChangeSet` enforces
  confinement. Apply writes only inside the open workspace; nothing is written to
  `~/.mcp.json` or user skill dirs (those items are not even planned by the shared
  module when outside the workspace root).

## Checks required when landing this (per vscode-extension.instructions.md)

1. `views.config.json` (`.github/skills/visual-view-diff/views.config.json`) entry +
   fixture for the usage view's Optimization section state (new tab/mode needs a
   registered `state` to be screenshotted).
2. `pnpm run check:contract` — every posted message (`backlogPreview`,
   `backlogApply`, and the replies) has a handler on the other side.
3. `pnpm run check:interaction` — clicks every control, including Preview/Apply.
4. `pnpm run visual:diff` — expected changed views named in the PR body.
5. Localization: every new user-facing string gets a key in
   `vscode-extension/package.nls.json` **and** `package.nls.zh-cn.json`, consumed via
   `l10n.t()`, with assertions in `vscode-extension/test/unit/l10n.test.ts`
   (English + zh-CN). The CLI text output stays hardcoded English, matching the
   other CLI commands; the strings that need keys are the webview ones.
6. Webview sanitizer for the payload (allowlist fields like
   `sanitizeRepeatedTaskCluster()`), so cached/older payloads render safely.
7. Unit tests: a `webview-optimizationBacklog.test.ts` (rendering, escaping, empty
   state, preview/apply button wiring) mirroring `webview-skillSuggestions.test.ts`.
8. `pnpm run validate` must report 0 errors and 0 warnings; keep new rendering code
   out of `main.ts` (new module under `vscode-extension/src/webview/usage/`), respect
   the `max-lines` ceiling.

## Out of scope (same as the issue)

- Auto-applying without user confirmation.
- Editing files outside the open workspace.
- Anything uploaded to the sharing server — backlog items are local-only.
