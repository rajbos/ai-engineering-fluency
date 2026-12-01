---
name: local-data-review
description: Render every VS Code extension webview headlessly over the LOCAL session data on this machine (not the synthetic fixtures), then review the screenshots, rendered text and a cross-harness comparison to find wrong numbers, views that break down on real data, and insights the product does not surface yet. Use when asked to validate the views with real data, review how the product looks on this environment, compare editors/CLIs/harnesses on efficiency, or look for new views worth building. Runs locally on demand only; its output is private and never leaves the machine.
---

# Local Data Review Skill

Renders the extension's real webview bundles over **this machine's own session
history** and hands you the result to review: one screenshot and one text dump per
view and tab, plus a comparison of the harnesses (editors, CLIs, desktop apps) the
history contains.

`visual-view-diff` answers "what changed visually?" over fixed synthetic fixtures.
This skill answers a different question: **"is what we show true, readable and
useful on real data?"** Synthetic fixtures have five models and tidy numbers; a real
history has thirty models, sessions that span days, editors that report tokens
differently, and gaps. That is where views break down.

## Privacy: read this first

Everything this skill writes is derived from private session data: session titles,
repository and workspace names, file paths, prompts-derived labels.

- The output directory (`local-review-output/`, git-ignored) must **never** be
  committed, uploaded, attached to an issue or PR, or published as an artifact.
- Do not paste screenshots, text dumps or payload excerpts into issues, PRs or
  commit messages. Describe a defect with aggregate numbers only ("four views show
  405, 492, 759 and 911 sessions for the same window"), never with titles,
  repository names or paths.
- `comparison.md` holds numbers plus editor, model and skill names. Skill names can
  be private (a company-internal skill); leave them out of anything public.
- Run it only on a machine whose owner asked for it. There is no CI workflow and
  there must not be one.

## Usage

From the repo root. Needs the built webviews, `cli/` dependencies and Playwright
(found the same way as for `visual-view-diff`, see its `lib/browser.js`):

```bash
cd vscode-extension && pnpm install && node esbuild.js && cd ..
cd cli && pnpm install && cd ..

node .github/skills/local-data-review/local-review.js
```

| Option | Meaning |
|---|---|
| `--reuse-payloads` | Skip the payload build and re-render from `<out>/payloads`. Use it while iterating on a view. |
| `--view <id>[,<id>]` | Only render these views (ids from `visual-view-diff/views.config.json`). |
| `--theme dark\|light` | Default `dark`. |
| `--window <id>` | Window of the comparison report, an Efficiency › Compare window: `last30`, `prev30`, `last90`, `thisMonth`, `lastMonth`. Default `last90`. |
| `--compare-only` | Only rewrite `comparison.md`/`comparison.json` from the previous run's `payloads/efficiency.json` (seconds). |
| `--workspace <dir>` | Folder whose MCP/skill customization the usage view reads. Default: the repo root. |
| `--out <dir>` | Default `local-review-output/`. Another directory must be empty or a previous output of this skill. |

The payload build parses the whole history three times (details, daily stats, usage
analysis) and took about 12 minutes for 7,800 session files. Start it in the
background and use `--reuse-payloads` afterwards. Rendering takes under a minute.

No editor or IDE window is opened (see "Never Launch a Real Editor/IDE Instance" in
`AGENTS.md`).

### Output

```
local-review-output/
├── report.md          start here: status of every render
├── comparison.md      per kind, per editor, same model in two harnesses, skills per harness
├── comparison.json    the same, for scripting
├── render-report.json
├── shots/<view>[--<state>].<theme>.png
├── text/<view>[--<state>].txt      the rendered text, to read numbers without the image
└── payloads/<view>.json            what each view was rendered from
```

## How it works

1. **Payloads.** `build-payloads.ts` is bundled with esbuild and run under plain
   Node against the real home directory. It calls the desktop app's panel builder
   (`desktop/src/panelPage.ts`), which uses the same shared `src/` and `cli/src`
   functions as the extension, and reads each panel's payload back out of the page
   it built. Nothing is re-implemented, so a wrong number in a screenshot is a wrong
   number in the product.
2. **Render.** `local-review.js` wraps each payload in the `visual-view-diff` page
   shell (`lib/harness.js`) with the real bundle and renders it in headless Chromium
   with the network blocked. It renders the initial state plus every `state`
   declared in `views.config.json`, except states that `post` a synthetic host
   message. The clock is **not** frozen: local payloads are relative to today.
3. **Compare.** `compare-harnesses.ts` is bundled the same way and runs the shared
   `compareHarnesses()` (Efficiency › Compare) for the per-editor and per-kind
   tables and `compareModelAcrossHarnesses()` (Efficiency › Models, "harnesses"
   mode) for the same-model tables, so the report cannot disagree with the product.
   It adds only the pair selection, top skill names and the Markdown.

### What it cannot show

- It renders what the **CLI/desktop host path** computes. Fields only the VS Code
  extension host fills (GitHub-authenticated tabs, VS Code state, debug-log TTFT,
  sub-agent session counts) appear empty or signed-out. An empty section may be a
  host gap rather than a view bug; check where the field is computed before filing.
- Views without a desktop payload are skipped and listed in `report.md`:
  `repo-heatmap`, `logviewer`, `dashboard`, `whatsnew`, `badge-setup`.
- `unreachable` states are tabs or expanders that do not exist for this data.

## Reviewing the result

Work through `report.md`, then the text dumps, opening a screenshot when layout
matters. For every view ask:

1. **Do the numbers agree with each other?** The same quantity (sessions, tokens,
   cost, interactions for a period) appears in several views. Pick it up in each
   and compare. Disagreement means two definitions in code.
2. **Is any number impossible?** A share above 100%, a part larger than its whole,
   a negative zero, a ratio whose denominator is missing for most of the data.
3. **Does the default state show what matters?** Top-N tables sorted so the real
   top entries are visible, no all-zero rows, long tails folded into "Other".
4. **Does scope match?** A summary for 30 days next to cards for all time.
5. **Does a conclusion hold when one side has no data?** Verdict sentences,
   "improved" banners, comparison defaults.
6. **Is there wasted or missing space?** Large blank areas, a tab with one line,
   23 cards where 6 carry the story.
7. **What question can the data answer that no view asks?** Compare `comparison.md`
   with what the Efficiency tabs show.

Before reporting a finding, **confirm it in code**: find where the number is
computed and say whether it is a bug, a host gap or two defensible definitions.
File issues with the `create-issue` skill, aggregate numbers only.

## Reading `comparison.md`

Headline indicators, to be read **together**:

- **$/turn**: what one human request costs. Comparable across editors: a turn is
  one human request in every adapter.
- **$/1K lines**: what a changed line costs: the cost of the sessions that measured
  lines over their lines. Which editors record lines in the window is listed in
  `comparison.md` (and `linesMeasuredBy` / `linesNotMeasuredBy` in
  `comparison.json`), taken from the data; elsewhere it reads "not measured", not zero.

Supporting indicators: **$/one-shot edit** (cost ÷ edit turns that landed without a
retry or self-correction, the closest thing to cost per result), one-shot rate,
retries per edit turn, **fresh input per turn** (excludes prompt-cache reads),
cache-read share, tool calls per turn, and per harness the share of sessions that
used a skill and skill calls per 100 turns.

Known limits of the underlying counters, each flagged in the tables:

- **Per-model rows in Copilot CLI are skewed.** Turns are booked on the selected
  model, tokens on every model that ran (sub-agents included). Trust the per-editor
  table over the same-model table for Copilot CLI.
- **OpenCode and Kilo report more cached than input tokens**, so fresh input and
  cache share are "—" for them.
- **One-shot and retry detection depends on each adapter's tool names** and on
  whether it keeps MCP calls. Small differences between harnesses are noise.
- **Skill counts are detection counts.** 0 can mean the adapter does not detect
  skills for that harness.
- Below the shared sample floors (20 turns, 10 edit turns, 5 sessions for skills)
  a ratio is "—" and the row is flagged.

## Files

- `local-review.js`: orchestrator (payloads, render, reports).
- `build-payloads.ts`: payload builder, bundled at run time.
- `compare-harnesses.ts`: comparison report over the shared Compare-tab code,
  bundled at run time; rerun it alone with `local-review.js --compare-only`.
- `bundle.js`: the esbuild settings both TypeScript entry points are bundled with.
- Tests: `node --test .github/skills/local-data-review/` (needs `pnpm install` in
  `vscode-extension/` for esbuild).
- `SECURITY.md`: what the scripts read, write and run.
