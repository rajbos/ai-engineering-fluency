# AI Engineering Fluency — CLI

![AI Engineering Fluency](../../assets/AI%20Engineering%20Fluency%20-%20Transparent.png)

Command-line interface that reads the session files your AI coding tools leave on disk — GitHub Copilot (VS Code, Copilot CLI, JetBrains, Visual Studio), Claude Code, Gemini CLI, Codex CLI, OpenCode, Cursor and more — and reports token usage, estimated cost, fluency scores and environmental impact. No editor required.

📦 **npm**: [@rajbos/ai-engineering-fluency](https://www.npmjs.com/package/@rajbos/ai-engineering-fluency)

**Contents:** [Quick start](#quick-start) · [Commands](#commands) · [Configuration](#configuration) · [Data sources](#data-sources) · [Scripting and JSON output](#scripting-and-json-output) · [Troubleshooting](#troubleshooting) · [Privacy](#privacy) · [Development](#development)

## Quick Start

```bash
# Run directly with npx (no install required)
npx @rajbos/ai-engineering-fluency stats

# Or install globally
npm install -g @rajbos/ai-engineering-fluency
ai-engineering-fluency stats
```

Requires **Node.js 22.14 or later**. The first run parses every session file it finds and can take a while on a machine with a long history; later runs reuse a local cache (see [Cache files](#cache-files)).

---

## Commands

| Command | Purpose | Options |
|---|---|---|
| [`stats`](#stats--session-overview) | Discovered session files, chat turns and tokens | `-v, --verbose`, `--json` |
| [`usage`](#usage--token-usage-report) | Tokens per period, per editor, per model, cost | `-m, --models`, `-c, --cost`, `--json` |
| [`environmental`](#environmental--environmental-impact) (alias `env`) | CO₂, water and tree estimates | — |
| [`fluency`](#fluency--fluency-score) | Fluency score per category | `-t, --tips`, `--json` |
| [`diagnostics`](#diagnostics--search-locations--stats) | Every search location and what was found there | `--json`, `--no-usage` |
| [`memory-files`](#memory-files--copilot-memory-files-hygiene-report) | Copilot agent memory-file hygiene | `--json`, `--stale-days`, `--large-kb`, `--server`, `--repo`, `--limit`, `--promote` |
| [`curation`](#curation--tool-curation-report) | MCP servers and skills you load but don't use | `--json`, `--window` |
| [`skill-suggestions`](#skill-suggestions--repeated-tasks) | Tasks you keep prompting for by hand (skill candidates) | `--json`, `--include-prompts` |
| [`backlog`](#backlog--optimization-backlog) | Turn insights into reviewable changes: skill scaffolds, unused MCP/skill removal, memory promotion | `--json`, `--include-prompts`, `--server`, `--repo`, `--window`, `--apply`, `--write`, `--pr` |
| [`segment`](#segment--prompt-segment) | Compact, cached one-liner for shell prompts | `--ttl`, `--refresh`, `--hide-zero`, `--json` |
| [`budget`](#budget--monthly-budget--alerts) | Monthly token/cost budget and burn-rate alerts | `--json`; subcommands `set`, `clear` |
| [`credit-ledger`](#credit-ledger--ai-credit-gap-ledger) | Daily gap between the AI Credits the Copilot quota reports and what local logs account for, beside per-repo PRs and AI runs on GitHub | `--days`, `--repo`, `--workflow`, `--show`, `--no-local`, `--csv`, `--json` |
| [`sync`](#sync--sync-to-a-private-repository) | Upload this machine's usage to a private GitHub repository you own, and show all your environments together | `--now`, `--quiet`, `--detach`; subcommand `report` |
| [`chart`](#integration-commands-chart-usage-analysis-all) | Daily usage payload (integration) | `--json`, `-v, --verbose` |
| [`usage-analysis`](#integration-commands-chart-usage-analysis-all) | Usage-analysis payload (integration) | `--json`, `--repeated-tasks`, `--workspace` |
| [`all`](#integration-commands-chart-usage-analysis-all) | Every payload in one call (integration) | `--json` (required), `--workspace` |
| [`compare`](#compare--compare-harnesses) | Efficiency › Compare per editor or kind of harness: cost per turn, cost per 1K lines, one-shot rate, skills, tool failures | `--scope` (editor or kind), `--window`, `--json` |
| [`cost-by-repo`](#cost-by-repo--cost-per-repository) | Estimated cost per repository (worktrees/clones count once), with JSON/CSV export | `--json`, `--csv`, `--pricing`, `--since`, `--groups`, `--group` |
| [`serve`](#serve--local-http-api) | Localhost HTTP API serving every payload as JSON, for widgets, dashboards and CI | `--port`, `--host`, `--token`, `--allow-remote` |
| [`work-items`](#work-items--work-items-grouped-by-pr-issue-branch) | Sessions of the recent window grouped into work items (PR / issue / branch) across editors | `--json`, `--window`, `--repository`, `--pr` |
| [`query`](#query--cross-session-search) | Full-text search over all sessions' message text, with snippets | `<text>`, `--editor`, `--repo`, `--since`, `--role`, `--limit`, `--json`, `--reindex` |

Global options, valid before any command:

| Option | Effect |
|---|---|
| `--no-cache` | Ignore the parsed-session caches (`cli-cache.json`, `cli-analysis-cache.json`) and re-parse every file; they are neither read nor written for the run. It does **not** bypass the `segment` output cache — use `segment --refresh` for that. |
| `--no-wsl` | Windows only: do not scan running WSL distros for session files (see [WSL distros](#sessions-inside-wsl-distros-windows)). |
| `-V, --version` | Print the package version. |
| `-h, --help` | Help for the CLI, or for one command: `ai-engineering-fluency usage --help`. |

---

### `stats` — Session Overview

Show discovered session files, chat turns and token counts, broken down by editor.

```bash
ai-engineering-fluency stats
ai-engineering-fluency stats --verbose  # Also list search paths and a per-folder breakdown (top 20)
ai-engineering-fluency stats --json     # Machine-readable JSON output
```

```
🔍 Copilot Token Tracker - Session Statistics

📂 Found 1,204 session file(s)

📊 Summary
──────────────────────────────────────────────────
  Session files (with data):  1,187
  Empty/skipped files:        17
  Total chat turns:           9,318
  Total tokens:               412.6M
  Thinking tokens (included): 1.2M

🖥️  By Editor
──────────────────────────────────────────────────
  VS Code                     640 files     96.1M tokens   4,102 turns
  Copilot CLI                 311 files    201.4M tokens   2,977 turns
  Claude Code                 236 files    115.1M tokens   2,239 turns
```

With `--json`:

```json
{
  "totalFiles": 1204,
  "processedFiles": 1187,
  "emptyFiles": 17,
  "totalTokens": 412600000,
  "totalThinkingTokens": 1200000,
  "totalInteractions": 9318,
  "byEditor": {
    "VS Code":     { "files": 640, "tokens": 96100000,  "interactions": 4102 },
    "Copilot CLI": { "files": 311, "tokens": 201400000, "interactions": 2977 },
    "Claude Code": { "files": 236, "tokens": 115100000, "interactions": 2239 }
  },
  "lastUpdated": "2026-09-29T10:30:00.000Z"
}
```

If no files are found, `--json` prints `{}`.

---

### `usage` — Token Usage Report

Token usage for **Today**, **This Month**, **Last Month** and **Last 30 Days**, each with an editor breakdown.

```bash
ai-engineering-fluency usage
ai-engineering-fluency usage --models  # Add a per-model token breakdown per period
ai-engineering-fluency usage --cost    # Add estimated cost per period: Copilot, all providers, and tokens without a known price
ai-engineering-fluency usage --json    # Machine-readable JSON output
```

```
📊 Copilot Token Tracker - Usage Report

📅 Today
────────────────────────────────────────
  Sessions:              10
  Avg interactions/sess: 4.2
  Total tokens:          8.4M
  Thinking tokens:       3.1K (included in total)
  Avg tokens/session:    844.9K

  Editor Breakdown:
    Claude Code                   6 sessions      5.9M tokens
    Copilot CLI                   4 sessions      2.5M tokens

📆 This Month
────────────────────────────────────────
  ...
```

Costs are estimates from the bundled model price list (`modelPricing.json`), not your bill. Requests that Copilot's **Auto** model routing handled get the shared 10% Auto discount; manual model choices and non-Copilot providers are priced undiscounted.

With `--json`, the payload gains a top-level `budget` key: the active monthly budget from the [CLI config file](#configuration) as `{ kind: "tokens" | "cost", unit, limit, spent, pct, state: "ok" | "warning" | "exceeded", warningThresholdPct, exceededThresholdPct, period: "month", monthKey }`, or `null` when no budget is configured. In the human report a **Budget (this month)** section prints `spent / limit`, the percentage and the state (colored at the warning/exceeded thresholds).

If no files are found, `--json` prints the empty payload with `budget` still present (`null` or the configured budget with zero spend).

---

### `environmental` — Environmental Impact

Estimated CO₂ emissions, water use and trees-to-offset for Today, This Month, Last Month and Last 30 Days, plus everyday comparisons (km driven, phone charges, cups of coffee, LED-bulb hours) for the last 30 days.

```bash
ai-engineering-fluency environmental
ai-engineering-fluency env  # Short alias
```

```
🌍 Copilot Token Tracker - Environmental Impact

Methodology: Jegham et al., "How Hungry is AI?" (arXiv:2505.09598), via neuland/tokendashboard-backend.
  ...

📈 Last 30 Days
───────────────────────────────────────────────────────
  Tokens used:          412.6M
  CO₂ emissions:        1.84 kgCO₂e
  Water usage:          32.719 liters
  Trees to offset:      0.087619 trees/year
```

Figures are estimates: tokens are weighted by type (output fully, fresh input and cache reads much less) and each model is scaled from a Claude Sonnet reference by its output-token price. The command prints the exact reference values and weights it used.

---

### `fluency` — Fluency Score

Your AI Engineering Fluency stage (1–4) overall and across six categories — Prompt Engineering, Context Engineering, Agentic, Tool Usage, Customization and Workflow Integration — based on the last 30 days, with the evidence behind each score. Scoring rules: [FLUENCY-LEVELS.md](../FLUENCY-LEVELS.md).

The Customization category counts the workspaces you worked in that have an instructions file. Worktrees, scratch clones and case or WSL spellings of one repository are counted as one workspace, using the same grouping rules as the VS Code extension ([workspace grouping](../features/WORKSPACE-GROUPING.md)), so the workspace counts in the evidence match the extension's.

```bash
ai-engineering-fluency fluency
ai-engineering-fluency fluency --tips  # Show how to reach the next stage in each category
ai-engineering-fluency fluency --json  # Machine-readable JSON output
```

```
🎯 Copilot Token Tracker - Fluency Score

Overall Fluency Score
───────────────────────────────────────────────────────
  ███░ Stage 3: AI Collaborator

Category Breakdown
───────────────────────────────────────────────────────
  💬 Prompt Engineering
     ███░ Stage 3/4
     ✓ 1,318 total interactions
  ...

📊 Analysis Period (Last 30 Days)
───────────────────────────────────────────────────────
  Sessions analyzed:       187
  Total interactions:      1,318
  ...
```

---

### `diagnostics` — Search Locations & Stats

Every location searched for session files, whether it exists on this machine, and per-location file counts and usage. Run this first when numbers look wrong — see [Troubleshooting](#troubleshooting).

```bash
ai-engineering-fluency diagnostics
ai-engineering-fluency diagnostics --json    # The Diagnostics view payload, built by the shared buildDiagnosticsViewData()
ai-engineering-fluency diagnostics --json --no-usage   # Same, without the tool and skill call stats (no session is parsed, so it is much faster)
```

`--json` emits the same payload shape the extension and desktop app give their Diagnostics view. State only VS Code has (backend sync, quota, budgets, per-editor skill counts) and the per-session detail table are reported as empty/`null`: not available in the CLI.

```
🔬 Copilot Token Tracker - Diagnostics

📂 Search Locations  (6 found / 24 total)
─────────────────────────────────────────────────────────────────
  Source             │ Exists │ Path
  ────────────────────────────────────────────────────────────────────────────────
  VS Code            │ yes    │ …/AppData/Roaming/Code/User
  VS Code            │ no     │ …/AppData/Roaming/Code - Insiders/User
  Copilot CLI        │ yes    │ …/.copilot/session-state
  ...
```

---

### `memory-files` — Copilot Memory Files Hygiene Report

Report on GitHub Copilot agent memory files on this machine (`memory-tool/memories/` notes written by the Copilot agent) — counts, staleness and unusually large files, by workspace. Local files are read for **metadata only** (name, size, last-modified time), never content.

```bash
ai-engineering-fluency memory-files
ai-engineering-fluency memory-files --json               # Machine-readable JSON output
ai-engineering-fluency memory-files --stale-days 30      # Flag files not edited in 30+ days (default: 90)
ai-engineering-fluency memory-files --large-kb 5         # Flag files larger than 5 KB (default: 10)
```

Optionally also read this repository's **server-side** Copilot memories — the per-repository store GitHub keeps for the Copilot coding agent. This is the CLI's only network access. It needs the [GitHub CLI](https://cli.github.com/) (`gh`) installed and signed in to github.com (`gh auth login --hostname github.com`); GitHub Enterprise Server repositories are not supported.

| Option | Effect |
|---|---|
| `--server` | Also fetch the server-side memories for this repository. |
| `--repo <owner/name>` | Repository to read. Default: the current checkout's `origin` remote. Implies `--server`. |
| `--limit <n>` | Maximum number of server memories to request. |
| `--promote` | Print the memories worth promoting into `AGENTS.md` as a ready-to-paste Markdown block. Implies `--server`. The block names the suggested target file (root `AGENTS.md`, else `.github/copilot-instructions.md`, else a new `AGENTS.md`), says it was not checked when `--repo` names a repository other than this checkout, or says there is none when the chosen file is not a regular file inside the checkout (e.g. an escaping symlink); the checkout analyzed is printed to stderr. |

With `--json` and `--server`, `--repo` or `--promote`, the output gains a `serverMemories` key (`--limit` only controls a server read requested by one of those options):

- `null` only when no repository could be determined — the current directory is not a checkout with a github.com `origin` remote, and no `--repo` was given.
- Otherwise an object with the analysis, including `repoRoot` (the checkout analyzed, when it is this one), `promotionTarget` (`{ path, exists }`, absent when it could not be safely determined; `promotionTargetBlockedPath` then names the rejected file if that was the reason) and `documentedMemories` (each memory that cites an instruction/doc file, with those `instructionFiles`). If the read failed (no `gh`, no github.com token, no Copilot access, memory disabled, or an invalid `--repo`), the object has an `error` string and zeroed counts. Check `serverMemories.error` rather than testing for `null`.

`--json` takes precedence over `--promote`: the JSON is printed and no Markdown block is written. Without `--json`, a server read failure under `--promote` prints the reason to stderr and exits with code `1`, so an empty promotion list is never mistaken for "nothing to document". If no repository can be determined, the command instead prints guidance to stdout and exits with code `0`.

Background: [COPILOT-SERVER-MEMORIES.md](../features/COPILOT-SERVER-MEMORIES.md).

```
Copilot Memory Files Report
==================================================

Total memory files: 12
Total size:          48.3 KB
Stale (>90d):        3
Large (>10KB):       1

By workspace:
  • ai-engineering-fluency
      repo-scope: 2, session-scope: 4, global-scope: 0, size: 18.2 KB
      stale: onboarding-notes, legacy-api-plan
  • User (global)
      repo-scope: 0, session-scope: 0, global-scope: 6, size: 30.1 KB
```

---

### `curation` — Tool Curation Report

Compare the MCP servers and skills you have configured with the tools your sessions actually called, and estimate the prompt overhead of the unused ones.

```bash
ai-engineering-fluency curation
ai-engineering-fluency curation --window 14   # Window shown in the report text (default: 30) — see note below
ai-engineering-fluency curation --json
```

Run it **from your project folder**: the CLI has no editor to ask for its tool list, so "available tools" come from the file system.

MCP servers are read from:

- `.vscode/mcp.json` (VS Code), `.mcp.json` and `.vs/mcp.json` (Visual Studio) and `.cursor/mcp.json` (Cursor) in the current directory
- `~/.mcp.json` (Visual Studio, user level)

Skills (folders containing a `SKILL.md`) are read from:

- `.github/skills/`, `.claude/skills/` and `.agents/skills/` in the current directory
- `~/.copilot/skills/`, `~/.claude/skills/` and `~/.agents/skills/`, including nested `skills/` folders up to four levels deep
- VS Code agent plugins installed under `~/.vscode/agent-plugins/` and `~/.vscode-insiders/agent-plugins/` (only the skills each plugin declares)
- the folders listed in VS Code's `chat.agentSkillsLocations` setting, read from the Stable and Insiders user `settings.json`

> **Note:** tool usage always comes from the **last 30 days** of sessions. `--window` currently only changes the number of days shown in the report and its recommendations, not the period that is analysed.

```
Tool Curation Report (last 30 days)
==================================================

Available tools: 48
Used tools:      19
Unused tools:    29
Est. overhead:   ~6,400 tokens/interaction

Unused MCP Servers:
  • playwright (~3,100 tokens overhead)
...
```

---

### `skill-suggestions` — Repeated Tasks

Find tasks you keep prompting for by hand — similar first prompts across several sessions, such as "run the tests and fix the failures" — as candidates for a reusable skill, prompt file or custom agent. This is the same report as the **Skill Suggestions** section of the VS Code extension's Usage Analysis view, built by the same shared code; see [features/REPEATED-TASKS.md](../features/REPEATED-TASKS.md).

```bash
ai-engineering-fluency skill-suggestions                          # Text report, prompts included
ai-engineering-fluency skill-suggestions --json                   # JSON without prompt text, keywords or session titles
ai-engineering-fluency skill-suggestions --json --include-prompts # JSON with prompt text, keywords and session titles
```

Sessions active in the current or the previous calendar month (at least the last 30 days) are scanned; for editors that keep many sessions in one database (such as OpenCode and Crush), each session's own last activity decides, not the database file's date. A task is reported once at least two sessions start with a similar prompt.

```
Skill Suggestions — repeated tasks
==================================================

2 repeated task(s) in 184 session(s) with a usable first prompt (a task needs at least 2 similar sessions).

1. "run the tests and fix the failures"
   Sessions:     4
   Keywords:     failures, tests
   Repositories: rajbos/ai-engineering-fluency
   Last seen:    2026-10-08
...
```

`--json` output has the shape `{ "promptsIncluded": false, "repeatedTasks": { "minClusterSize", "sessionsScanned", "clusters": [...] } }`; `repeatedTasks` is `null` when nothing repeats. `sessionsScanned` counts sessions whose first prompt could be clustered — slash commands, very short prompts and prompts made only of filler words are not counted. Each cluster carries `sessionCount`, `repositories` and `sessions` (`file`, `lastInteraction`, `repository`). Prompts are free text you wrote, so `representativePrompt`, the prompt-derived `sharedKeywords` and each session's `title` are only included with `--include-prompts`. Repositories are filled in only for editors whose session files record one.

---

### `backlog` — Optimization Backlog

Turn insights into changes you can review: scaffold a skill for a repeated task, remove an MCP server you never call, disable an unused workspace skill, or promote repeated Copilot server memories into `AGENTS.md`. The items and the planned changes come from the shared `src/optimizationBacklog.ts`; see [features/OPTIMIZATION-BACKLOG.md](../features/OPTIMIZATION-BACKLOG.md).

```bash
ai-engineering-fluency backlog                       # List items with stable ids
ai-engineering-fluency backlog --json                # JSON; prompt-derived skill names withheld
ai-engineering-fluency backlog --json --include-prompts
ai-engineering-fluency backlog --server              # Also consider server-side Copilot memories (network + gh)
ai-engineering-fluency backlog --apply <id>          # Dry run: print the planned change
ai-engineering-fluency backlog --apply <id> --write  # Write it, then review with git diff
ai-engineering-fluency backlog --apply <id> --pr     # New branch, commit, push, open a PR with gh (never merges)
```

`--pr` needs a clean working tree and a checked-out branch, creates `backlog/<id>`, commits only the touched files, pushes, and runs `gh pr create` against the branch you started on; it never commits to your current branch and never merges. `--apply` never writes without `--write` (or `--pr`), and writes only inside the current directory. Nothing is deleted: a removed MCP entry leaves a `.bak` copy of the whole config file, and a disabled skill's `SKILL.md` is renamed to `SKILL.md.bak`. `--window` sets the look-back (days) for "unused"; `--repo` selects the repository for server memories (and implies `--server`).

---

### `segment` — Prompt Segment

A compact token-usage string for shell prompts such as [oh-my-posh](https://ohmyposh.dev/), backed by its own short-lived cache so each prompt render returns immediately. Setup: [omp-segment/README.md](../../omp-segment/README.md).

```bash
ai-engineering-fluency segment               # "8.4M today · 1.2B month · 1.9B 30d"
ai-engineering-fluency segment --ttl 15      # Cache the output for 15 minutes (default: 5)
ai-engineering-fluency segment --refresh     # Ignore the segment cache and recompute
ai-engineering-fluency segment --hide-zero   # Print nothing when today and 30-day counts are both zero
ai-engineering-fluency segment --json        # Structured output, same cache
```

When a [budget](#budget--monthly-budget--alerts) is configured, the formatted string also shows `spent / limit` for the current month, e.g. `8.4M today · 1.2B month · 1.9B 30d · $3.20/$10.00` (or `42.0M/100.0M` for a token budget).

`--json` output:

```json
{
  "today": 8400000, "month": 1200000000, "last30Days": 1900000000,
  "todayFormatted": "8.4M", "monthFormatted": "1.2B", "last30DaysFormatted": "1.9B",
  "formatted": "8.4M today · 1.2B month · 1.9B 30d · $3.20/$10.00",
  "budget": { "kind": "cost", "unit": "USD", "limit": 10, "spent": 3.2, "pct": 32, "state": "ok", "warningThresholdPct": 80, "exceededThresholdPct": 100, "period": "month", "monthKey": "2026-09" },
  "updatedAt": "2026-09-29T10:30:00.000Z",
  "cached": true
}
```

`budget` is `null` when no budget is configured (and in segment caches written before budgets existed).

For custom prompt hooks, prefer `segment --json` over `usage --json`: it is served from the segment cache, while `usage` recomputes every period on each call.

#### API mode: read from a running `serve` instance

When both of these environment variables are set, `segment` fetches the slim
`/usage?fields=today.tokens,month.tokens,last30Days.tokens,lastUpdated,budget` payload from a
running [`serve`](#serve--local-http-api) instance instead of parsing session files in its own
process — so prompt segments, statuslines and hooks can share one long-running server:

| Variable | Effect |
|---|---|
| `AI_ENGINEERING_FLUENCY_API_URL` | Base URL of the `serve` instance, e.g. `http://127.0.0.1:4770`. API mode is off when this or the token is missing or the URL is not http(s). |
| `AI_ENGINEERING_FLUENCY_API_TOKEN` | Bearer token the server requires on every request (printed once on start, or your `--token` value). |
| `AI_ENGINEERING_FLUENCY_API_TIMEOUT_MS` | Fetch timeout in ms (default `1500`, clamped to 60000). The segment runs on the prompt path, so it must never hang. |

On any error or timeout the command silently falls back to the normal local path (segment cache +
background refresh) — the prompt never breaks because the API is down — and the fetched values are
still written to `omp-segment-cache.json`, so the fallback starts from fresh data. `segment
--refresh` always recomputes locally. Setup details and the security model (loopback + bearer
token only): [omp-segment/README.md](../../omp-segment/README.md#api-mode-read-from-a-running-serve-instance).

---

### `budget` — Monthly Budget & Alerts

Show the monthly token and/or cost budget from the [CLI config file](#configuration), this month's spend against it, and burn-rate anomalies (a day at 3x your 30-day average, a session at 5x your median rate) computed from your own session history. Nothing is uploaded anywhere; budgets and alerts are local-only.

```bash
ai-engineering-fluency budget                          # Human report: limits, spent/limit, pct, state, anomalies
ai-engineering-fluency budget --json                   # Machine-readable: { config, tokensStatus, costStatus, budget, anomalies, lastUpdated }
ai-engineering-fluency budget set --tokens 100000000   # Monthly token budget (0 clears it)
ai-engineering-fluency budget set --cost 25            # Monthly cost budget in USD, Copilot AI-Credit rates (0 clears it)
ai-engineering-fluency budget set --warning-threshold 80 --exceeded-threshold 100
ai-engineering-fluency budget clear --tokens           # Clear only the token budget
ai-engineering-fluency budget clear --cost             # Clear only the cost budget
ai-engineering-fluency budget clear                    # Clear the whole budget configuration
```

`budget` takes `--json`; `set` and `clear` write the config file and print the saved budget (or `{ "budget": … }` when the parent `--json` flag is given). When both a token and a cost limit are set, `budget` reports the one with the higher percentage spent (cost wins ties). `state` is `ok` below the warning threshold, `warning` at or above it (default 80%), and `exceeded` at or above the exceeded threshold (default 100%).

---

### `sync` — Sync to a Private Repository

Uploads this machine's usage to a **private GitHub repository you own**, so usage from containers, codespaces and other machines is kept in one place, also after the container is gone. `sync report` shows it all together.

```bash
export AI_ENGINEERING_FLUENCY_SYNC_REPO=<owner>/<repository>
ai-engineering-fluency sync                 # Upload what changed, at most every 15 minutes
ai-engineering-fluency sync --now           # Skip that wait, e.g. when a session or container ends
ai-engineering-fluency sync --quiet         # For hooks and statuslines: print nothing, always exit 0
ai-engineering-fluency sync --detach        # Upload in a background process and return at once
ai-engineering-fluency sync report          # Usage of all environments together, last 30 days
```

| Variable | Purpose |
|---|---|
| `AI_ENGINEERING_FLUENCY_SYNC_REPO` | The repository, as `<owner>/<repository>`. Sync is off without it. Create it yourself first; it may be empty. |
| `AI_ENGINEERING_FLUENCY_SYNC_TOKEN` | Optional. A fine-grained token for only that repository, with *Contents: Read and write*. Without it, the credential git has for github.com is used. |
| `AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT` | Optional name for this environment. Defaults to the codespace name or the hostname. Set it in containers, so a rebuilt one continues under the same name. Give each environment its own name: two with the same one are stored as one. |
| `AI_ENGINEERING_FLUENCY_SYNC_TITLES` | Optional. Set to `off` (or `0`, `false`, `no`) to leave session titles out of the upload. |

- **What is uploaded:** one row per session and day, with tokens, interactions, cost, editor, models, the repository (from its git remote), a hashed session ID, the time of the last activity, the kind of task, the lines of code added and removed, how often each tool was called and, for Claude Code, the session's title, plus the environment's name and type. A title that Claude Code generated can say what a prompt was about, and the name of an MCP tool contains its server's name. Never what a tool was called with, and never prompts, responses, file names or local paths.
- **Where:** `usage/v1/<environment>/<yyyy-mm>.json`, one commit per changed month. The first run uploads your whole history.
- **Refused:** any repository GitHub does not report as private, checked on every run that uploads.
- **Tokens:** read on every run and never saved. `GH_TOKEN` and `GITHUB_TOKEN` are not used.
- **Only uploaded usage is safe:** a run within 15 minutes of the last attempt, successful or not, is skipped unless you pass `--now`.
- **Nothing is removed:** sessions deleted from this machine stay in the repository.
- **Together with VS Code:** the [extension](../vscode-extension/README.md#usage-of-your-other-machines-and-containers-opt-in) can upload this machine's usage too, when you turn that on. Both count as one environment and share the 15-minute wait. Titles that are off in one are left out by both. If you use `AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT`, run `sync` once before you turn on uploading in VS Code, which may not see that variable. Do not use version 0.10.0 of this CLI beside it: that version removes titles, and VS Code puts them back.

#### `sync report`: all environments together

Shows usage per environment, repository and kind of task, the most used tools, and the sessions that ran on other environments. It reads this machine's session files and the private repository, and uploads nothing.

| Option | Effect |
|---|---|
| `--days <n>` | How many days to include, today included (default 30). |
| `--limit <n>` | How many repositories, tools and sessions to print (default 20). |
| `--json` | Everything as JSON, this machine's sessions included. |

- **Counted once:** this machine's uploaded usage is replaced by its current usage, and a session that two environments uploaded counts for the one with the highest total.
- **Offline:** the last fetched data is kept in `usage-sync-remote.json`. When GitHub cannot be reached, the report uses it and says how old it is. Only files that changed are fetched.
- **Missing titles:** sessions show `(no title, …)` when their environment uploads with an older version of this CLI, when titles are turned off there, or when the tool is not Claude Code.
- **In VS Code:** the extension shows the same on Diagnostics → Environments, see its [README](../vscode-extension/README.md#usage-of-your-other-machines-and-containers-opt-in).
- **Other commands** (`usage`, `stats`, `fluency`, …) still show this machine only.

To upload everything again, for example after you recreated the repository, delete `~/.ai-engineering-fluency/usage-sync.json`. Hook examples for Claude Code and Copilot CLI, and which credential fits which kind of container, are in the [design document](../specs/private-repo-sync.md#when-to-sync).

---

### `credit-ledger` — AI Credit Gap Ledger

The Copilot quota API reports one number: the AI Credits used so far this billing month. Much of that is spent off your machine, by Copilot code review, the code-scanning AI agents, AI security scans, the cloud agent, and workflows that run the Copilot CLI with your token. No GitHub API breaks that number down per product, repository or day. For a seat licensed through an organization, the user billing endpoints don't exist at all.

`credit-ledger` builds the breakdown over time. Each run:

1. Reads the quota total and stores it with a timestamp.
2. Counts, per repository and per day, the pull requests you opened and the runs of AI workflows. Repositories you opened a PR in are included automatically. A repository's own workflow counts when its file sets `COPILOT_GITHUB_TOKEN` or runs the `@github/copilot` CLI package; add others with `--workflow`.
3. Reads what each agent session on those repositories' pull requests cost: Copilot code review above all, also the code-scanning AI agents and the cloud agent. Every pull request updated in the window is looked up on the Copilot API (`api.githubcopilot.com`, the API GitHub's own clients use for agent sessions), and each session's AI Credits come from its agent task. Sessions the API reports no credits for (the code-scanning AI agents, so far) count as runs only.
4. Reads the usage block each AI security scan prints in its log, so those runs have an exact credit figure.
5. Sums the AI Credits this machine's session logs record per day. Only exact billing data counts, never an estimate.

Run it once a day, for example from a scheduled task. The increase between two readings, minus the local credits for the same days, is the gap. What GitHub reported for agent sessions and AI scans on those days is the **reported** part of it; the rest is **unexplained**: usage nothing reported a cost for, such as workflows that run the Copilot CLI with your token, or github.com chat. Set that beside the day's runs, and after a week or two you can see which kind of run moves it. The VS Code extension shows the ledger on Usage Analysis → GitHub → Billing, for this month or the previous one. To fill the previous month, run the command once with `--days 60`. The extension can also take the daily reading itself while VS Code runs (setting `aiEngineeringFluency.creditLedger.dailyCollection`: `auto`, the default, once a ledger exists; `on`; or `off`), so no scheduled task is needed. Both use the same code and a lock file next to the ledger (`credit-ledger.json.lock`), so they never overwrite each other's run.

```bash
ai-engineering-fluency credit-ledger                       # Take a reading, collect the last 14 days, save, print
ai-engineering-fluency credit-ledger --days 30             # Re-collect 30 days of GitHub activity and local usage
ai-engineering-fluency credit-ledger --repo owner/name     # Also include a repository you opened no PR in
ai-engineering-fluency credit-ledger --workflow ai.yml     # Count runs of ai.yml as AI runs in every repository
ai-engineering-fluency credit-ledger --show --csv out.csv  # Print and export what is stored, without reading anything
```

- `--days <n>` — days of GitHub activity and local usage to collect again, 1–90 (default 14). Older days in the ledger are kept as they are: GitHub keeps run history for a limited time, so the ledger is the only copy.
- `--repo <owner/name>` — also collect this repository (repeatable).
- `--workflow <file>` — count runs of this workflow file as AI runs, in every repository (repeatable).
- `--show` — print the stored ledger without reading the quota, GitHub or local logs.
- `--no-local` — skip reading local session logs and keep the stored local credits.
- `--csv <file>` — also write the rows as CSV (`-` for stdout): one `*` row per day with the quota increase, local credits, gap, reported agent and AI scan credits and the unexplained rest, then one row per repository.
- `--json` — `{ rows, aiScansByRepoMonth, snapshots, warnings }`.

A day's increase is measured from the previous reading, so it is only as fine as your readings. With one run a day it means "since yesterday's run", not midnight to midnight. GitHub can also bill a run some time after it finishes. A row that covers several days because readings were missed shows how many (`(3d)`). A lower total than the previous reading means the quota reset, and everything used since counts. Agent-session and AI scan credits count on the day the session or scan started, so a day whose work ran past the reading can show a negative unexplained figure that the next day makes up.

Agent sessions take one request per updated pull request and one per agent task. When GitHub rate-limits them, the command waits and retries (honouring `Retry-After`); if a repository still cannot be read, it keeps the credits stored for it and prints a warning.

The command needs a github.com token: `GH_TOKEN` / `GITHUB_TOKEN`, else the GitHub CLI's (`gh auth token`). It only reads from GitHub. The ledger is saved in `~/.ai-engineering-fluency/credit-ledger.json`.

---

### `compare` — Compare Harnesses

Compare editors, CLIs and desktop apps on what a request and a changed line cost. This is the Efficiency › Compare tab of the VS Code extension and desktop app, computed by the same shared code.

```bash
ai-engineering-fluency compare
ai-engineering-fluency compare --scope kind          # CLI vs IDE vs desktop app
ai-engineering-fluency compare --window last90
ai-engineering-fluency compare --json
```

- `--scope editor|kind` — one row per editor (default) or per kind of harness (CLI / IDE / desktop app).
- `--window <id>` — `last30` (default), `prev30`, `last90`, `thisMonth` or `lastMonth`.
- `--json` — the comparison as JSON; `-v, --verbose` — show debug log discovery details.

Cost per turn and cost per 1K changed lines are shown together; read them side by side. A harness that does not record lines changed shows **Not measured** (never 0) and is left out of the cost per line, and the output names which editors are included. Ratios with too few turns, edit turns or sessions show `—`. Skill figures are detection counts: 0 can mean the adapter does not detect skills. Skill and tool columns cover only the last 12 weeks of sessions.

### `cost-by-repo` — Cost per Repository

Estimated cost per repository on this machine. Sessions are grouped with the same workspace grouping the extension uses, so worktrees, scratch clones and remote-spelling variants of one repository count as a single row; sessions that name no workspace land in an `Unknown` row. Costs are estimates from the bundled model price list (`modelPricing.json`), not your bill.

```bash
ai-engineering-fluency cost-by-repo                          # table
ai-engineering-fluency cost-by-repo --json                   # machine-readable JSON
ai-engineering-fluency cost-by-repo --csv report.csv         # export CSV (use "-" for stdout)
ai-engineering-fluency cost-by-repo --since 2026-01-01       # only sessions active since a date
ai-engineering-fluency cost-by-repo --pricing copilot        # Copilot AI-credit rates instead of provider API rates
ai-engineering-fluency cost-by-repo --groups my-groups.json --group work   # fold repos into named buckets
```

- `--json` — the report as JSON (one row per repository group plus a total).
- `--csv <file>` — the same rows as CSV (`bucket, repository, displayName, canonicalPath, sessions, inputTokens, cachedReadTokens, cacheCreationTokens, outputTokens, thinkingTokens, tokens, costUsd, firstSeen, lastSeen, models, memberPaths`), CRLF line endings; `-` writes to stdout.
- `--pricing <source>` — `provider` (default, API rates) or `copilot` (each model's Copilot AI-credit pricing when the price list has it).
- `--since <date>` — only sessions active since `YYYY-MM-DD`.
- `--groups <file>` — repo-group rules JSON; defaults to `~/.ai-fluency/repo-groups.json` when that file exists. Shape: `{ "groups": [ { "name": "work", "remotePrefix": "github.com/myorg/" }, { "name": "client-x", "pathPrefix": "C:/clients/x/" } ] }` — first matching rule wins, unmatched repositories stay one row each. The VS Code extension reads the same default file for the Efficiency view's Vendors tab ([features/EFFICIENCY-TRENDS.md](../features/EFFICIENCY-TRENDS.md#vendors-tab-what-the-spend-at-each-vendor-went-into)).
- `--group <name>` — only show rows in that bucket.
---

### `work-items` — Work Items Grouped by PR / Issue / Branch

Agent sessions of the last 30 days grouped into **work items** — the sessions that belong to the same pull request, issue or branch, whichever editor they ran in — the same grouping the VS Code extension's Work view shows, built by the same shared code ([features/WORK-ITEMS.md](../features/WORK-ITEMS.md)). With `--json` this is the stable machine-readable payload the [GitHub Action](../../github-action/README.md) consumes (see [docs/specs/pr-ai-cost-action.md](../specs/pr-ai-cost-action.md)).

```bash
ai-engineering-fluency work-items                          # Text summary
ai-engineering-fluency work-items --json                   # Machine-readable JSON payload
ai-engineering-fluency work-items --window 90              # Longer window (default: 30, max 365)
ai-engineering-fluency work-items --repository acme/widget # Only one repository
ai-engineering-fluency work-items --pr 2805                # Only items linked to PR/issue #2805
ai-engineering-fluency work-items --json --repository acme/widget --pr 2805
```

`--json` output shape (stable, safe for scripts):

```json
{
  "lastUpdated": "2026-11-29T12:00:00.000Z",
  "windowDays": 30,
  "repository": "github.com/acme/widget",
  "pr": 2805,
  "items": [
    {
      "id": "ref:github.com/acme/widget#2805",
      "repositoryId": "github.com/acme/widget",
      "title": "…",
      "evidence": ["pull-request"],
      "confidence": "strong",
      "refs": [{ "repositoryId": "github.com/acme/widget", "number": 2805, "kind": "pull-request" }],
      "branches": ["vibe/pr-ai-cost-action-2805"],
      "editors": ["Claude Code", "Copilot CLI"],
      "sessions": [{ "sessionFile": "…", "editor": "Claude Code", "tokens": 412000, "costUsd": 1.23, "copilotCredits": 2.5, "corrections": 3 }],
      "tokens": 812000,
      "interactions": 42,
      "costUsd": 2.5,
      "copilotCredits": 2.5,
      "corrections": 4,
      "firstInteraction": "2026-11-20T09:00:00.000Z",
      "lastInteraction": "2026-11-29T11:00:00.000Z",
      "status": "active"
    }
  ],
  "ungroupedCount": 3,
  "totals": { "sessions": 5, "tokens": 812000, "interactions": 42, "costUsd": 2.5, "copilotCredits": 2.5, "corrections": 4 }
}
```

`repository` and `pr` appear only when the matching filter was given. `costUsd` is the estimate from the bundled model price list (`modelPricing.json`) at provider rates, computed per session by the shared `calculateEstimatedCost()`; `copilotCredits` is the exact billed amount (nano-AIU / 1e9) where the session recorded it; `corrections` counts detected correction moments. Those three fields are present only when at least one session carried them. Session `title`s and `sessionFile` paths are local identifiers and are included as-is — strip them before forwarding the payload anywhere shared. With no sessions in the window the payload has empty `items` and zeroed `totals`.
### `query` — Cross-Session Search

Search the message text of every discovered agent session — "which sessions touched auth.py last week?", "what did I ask about migrations?" — and print matching sessions newest first, each with the matching turns and a snippet. The results come from a local, incrementally built search index (`search-index.json`, see [Cache files](#cache-files)): only new or changed session files are re-parsed, so the first run builds the index and later runs are fast. Everything stays on your machine; nothing is uploaded (see [Privacy](#privacy)). Design and the planned editor-UI follow-up: [specs/session-search.md](../specs/session-search.md).

```bash
ai-engineering-fluency query "migration"
ai-engineering-fluency query "auth.py" --editor claudecode --since 30d
ai-engineering-fluency query '"database migration"' --role user --json
```

| Option | Effect |
|---|---|
| `<text>` | Search text (required). Bare words match whole tokens, any of them; wrap a phrase in `"quotes"` for a verbatim match. |
| `--editor <name>` | Only sessions from this editor: the adapter id (`claudecode`, `vscode`, ...) or (part of) its display name (`"Claude Code"`). |
| `--repo <name>` | Only sessions whose repository or workspace path contains this text (case-insensitive). |
| `--since <time>` | Only messages at/after this time: `24h`, `30d`, `4w`, or a `YYYY-MM-DD` / ISO date. |
| `--role <role>` | Only `user` or `assistant` messages. |
| `--limit <n>` | Maximum number of hits to show (default: 50). |
| `--json` | Machine-readable JSON on stdout: `{ query, indexStats, sessionsMatched, totalMatchingMessages, hits[] }`, each hit with `sessionFile`, `editor`, `repository`, `role`, `timestamp`, `model`, `score`, `matchedTerms` and `snippet`. |
| `--reindex` | Rebuild the whole index, ignoring stored fingerprints. |

Ranking combines term frequency, how rare each term is across your history, exact-phrase bonuses and a recency boost (newest first on ties). With `--no-cache` the on-disk index is neither read nor written for the run, same as `cli-cache.json`.

```
🔍 Search: "migration" — 2 session(s), 3 matching message(s)
   index: 1,204 session(s) · 98,412 message(s) · 41,007 term(s) · this run: 3 indexed, 1,201 unchanged, 0 removed

Claude Code · rajbos/ai-engineering-fluency
  ~/.claude/projects/…/session.jsonl
  turn 3 · user · 2026-10-08T10:30:00.000Z · claude-sonnet-4-5 · score 8.42
  …how do we handle the database migration in auth.py…
```

---

### Integration commands: `chart`, `usage-analysis`, `efficiency`, `all`

These print the JSON payloads that the editor front-ends render — the Visual Studio extension runs `all --json` to load every view in a single call. They are useful for building your own dashboards, but their shape follows the extension's views and **may change between releases** (see [Scripting and JSON output](#scripting-and-json-output)).

| Command | Output |
|---|---|
| `chart --json` | Daily token usage (labels, per-day totals, per-editor/model series). `-v, --verbose` logs debug-log discovery details to stderr. Without `--json` it prints a per-period token and cost summary. |
| `usage-analysis --json` | The VS Code extension's Usage Analysis view payload, built by the same shared `buildUsageAnalysisViewData()`: usage per period (interaction modes, tool calls, MCP usage, context references), the workspace customization matrix (one *Instructions* column — the CLI checks for AGENTS.md, CLAUDE.md and `.github/copilot-instructions.md` rather than running the extension's full scan, so `missedPotential` is always empty), tool curation for the current directory's `.vscode/mcp.json` and skills plus user-level skills, and the evaluated insight cards (all `new`: the CLI keeps no insight state). `--json` is required. `--repeated-tasks` adds the `repeatedTasks` report (the [`skill-suggestions`](#skill-suggestions--repeated-tasks) data, prompts included); it is left out by default because it carries prompt text. `--workspace <path>` (repeatable) names the open project: a host that must run the CLI from its own folder (the JetBrains plugin) uses it instead of the current directory for the `.vscode/mcp.json` and skills of tool curation, and the folder is added to the customization matrix as a workspace with no sessions of its own. |
| `efficiency --json` | The Efficiency view payload, built by the same shared `buildEfficiencyViewData()` the VS Code extension and the desktop app use: weekly cost and behavior ratios, cost attribution, per-model and per-editor comparisons, skill trends. Sessions active in the last 90 days (covering the view's default 12-week range, its month-vs-month and attribution windows, and the widest window of the Models and Compare tabs) get the full behavior analysis; older sessions still count toward tokens, cost and sessions in the 6-month and 1-year ranges but carry no behavior signals (lines changed, retries, apply rate, per-model efficiency). `--full-history` analyzes every session, as the VS Code extension and the desktop app do, which can take many minutes on a long history; per-session samples (durations, retries, apply decisions, skills) still cover the last 12 weeks, the shared builder's behavior window. The CLI has no pull-request data or debug-log TTFT scan, so those parts take their "not configured" values. `--json` is required; `-v, --verbose` logs debug-log discovery details to stderr. The Visual Studio extension runs it for its Efficiency view. |
| `all --json` | One object with `details`, `chart`, `usage`, `fluency` and `curation` keys — the payloads of `usage --json`, `chart --json`, `usage-analysis --json`, `fluency --json` and `curation --json`. `--json` is required; without it the command prints a hint to stderr and exits. `--workspace <path>` (repeatable) works as for `usage-analysis`, and also decides which folders the `fluency` score's customization matrix includes. |

---

### `serve` — Local HTTP API

Run a small HTTP server (plain `node:http`, no extra dependencies) that serves the same JSON payloads the commands above print, so external tools — Stream Deck buttons, custom widgets, CI steps, Hammerspoon/Alfred scripts, internal dashboards — can poll them instead of shelling out to the CLI per call. Full reference with curl and poller examples: [features/LOCAL-API.md](../features/LOCAL-API.md).

```bash
ai-engineering-fluency serve                   # http://127.0.0.1:4770, random token printed once on start
ai-engineering-fluency serve --port 8080
ai-engineering-fluency serve --token my-secret # fixed token instead of a generated one
ai-engineering-fluency serve --host 0.0.0.0 --allow-remote   # beyond localhost: refused without --allow-remote
```

| Option | Effect |
|---|---|
| `-p, --port <port>` | Port to listen on (default: `4770`; `0` picks a free port). |
| `--host <host>` | Address to bind (default: `127.0.0.1`). A non-loopback host is **refused** unless `--allow-remote` is also passed — the data is sensitive — and a warning is printed when remote binding is allowed. |
| `--token <token>` | Bearer token every request must send as `Authorization: Bearer <token>`. Default: randomly generated and printed once on start (never stored). A missing or wrong token gets `401`. |
| `--allow-remote` | Allow binding a non-loopback `--host`. Every request still requires the token. |
| `--watch-interval <ms>` | Re-stat the discovered session files every `<ms>` and push a `session` event on `GET /events` when one changes (default: `10000`; `0` disables). New files are picked up on the next `POST /refresh`. |

Endpoints — all JSON, all requiring the token, and **no CORS headers** are ever sent (no `Access-Control-Allow-Origin`), so only local/same-origin tools can call the API:

| Endpoint | Payload |
|---|---|
| `GET /health` | `{ status, version, lastParse, … }` |
| `GET /stats` | Same payload as `stats --json` |
| `GET /usage` | Same payload as `usage --json`. Like the CLI's JSON form, it always includes the per-model and cost breakdowns, so `?models` / `?cost` are accepted for parity with the CLI flags. |
| `GET /fluency` | Same payload as `fluency --json` |
| `GET /environmental` | Per-period CO₂/water/tree figures plus last-30-days comparisons |
| `GET /work-items` | Work items grouped by pull request, issue and branch (the Work view's report) |
| `GET /chart` | Same payload as `chart --json` |
| `GET /usage-analysis` | Same payload as `usage-analysis --json` (never includes prompt text) |
| `GET /sessions/recent?limit=N` | Most recently active sessions (default limit 10, clamped to max 200) |
| `GET /events` | Server-Sent Events stream: `hello` on connect, `parse` after each (re-)parse, `session` when a watched session file changes on disk — live refresh without polling |
| `POST /refresh` | Re-discover and re-parse the local session files. Rate-limited: at most one re-parse per 5 seconds by default — `429` with `retryAfterMs` when too soon, `202` while one is already running. |

Every data endpoint also accepts `?fields=a.b,c` — a comma-separated list of dot-separated paths into the payload — so widgets can request smaller responses, e.g. `/usage?fields=today.tokens,today.estimatedCost`. Unknown paths are ignored; an empty `?fields=` gets `400`. See [features/LOCAL-API.md](../features/LOCAL-API.md) for the SSE stream and field-filter details.

Every data response is wrapped in an envelope carrying `generatedAt` (when the response was built), `lastParse` (when the session files were last parsed — the freshness of the data) and `cache` (the parse cache's state):

```json
{ "generatedAt": "2026-10-15T10:30:00.000Z", "lastParse": "2026-10-15T10:29:58.000Z", "cache": { "enabled": true, "entries": 1204 }, "data": { } }
```

With no session files on the machine the endpoints return their usual empty payloads (`{}`, an empty chart, …) — never errors. The server is **read-only over local data**: `POST /refresh` only re-parses local files, and nothing is ever uploaded anywhere.

---

## Configuration

What the CLI finds, and where, is controlled by the command-line options above, a handful of environment variables, and opt-ins in the tools it reads. In addition, the CLI keeps **one config file** for settings that have no flag of their own — today the monthly budget (see [`budget`](#budget--monthly-budget--alerts)):

- **`~/.ai-engineering-fluency/cli-config.json`** — plain JSON, managed with `ai-engineering-fluency budget set|clear` (hand-editing works; unknown keys are preserved). Shape:

```json
{
  "version": 1,
  "budget": {
    "monthlyTokens": 100000000,
    "monthlyCostUsd": 25,
    "warningThresholdPct": 80,
    "exceededThresholdPct": 100
  }
}
```

`monthlyTokens` / `monthlyCostUsd` are the monthly limits (0 or absent = disabled; cost is estimated at Copilot AI-Credit rates from `modelPricing.json`). `warningThresholdPct` / `exceededThresholdPct` are the alert thresholds (defaults 80 / 100). The configured budget shows up as `budget: { limit, spent, pct, … }` in `usage --json`, `all --json` and `segment --json`, and in the human `usage` / `segment` output.

> Settings of the VS Code extension (`aiEngineeringFluency.*`, for example `sampleDataDirectory`) **do not apply** to the CLI.

### Environment variables

These change where session files are looked for. They are the same variables the tools themselves honour, so if the tool finds its data, the CLI does too.

| Variable | Effect |
|---|---|
| `CODEX_HOME` | Codex CLI data folder instead of `~/.codex`. |
| `HERMES_HOME` | Hermes data folder instead of `~/.hermes` (`%LOCALAPPDATA%\hermes` on Windows). |
| `VIBE_HOME` | Mistral Vibe data folder instead of `~/.vibe`. Agent of Empires sandbox stores under `<VIBE_HOME>/sandbox-v2/*/` are scanned as extra Vibe roots. |
| `AI_ENGINEERING_FLUENCY_WSL` | Windows: set to `0`, `false`, `off` or `no` to turn off scanning of WSL distros (same as `--no-wsl`). |
| `XDG_CONFIG_HOME` | Linux: base for VS Code-family, Cline and Cursor data (default `~/.config`). Linux/macOS: base for Crush's `projects.json`. |
| `XDG_DATA_HOME` | Linux/macOS: base for OpenCode and Kilo Code (default `~/.local/share`). Linux: base for Devin CLI. |
| `APPDATA` | Windows: base for VS Code-family, Cline, Cursor, Kiro and Devin CLI data. |
| `LOCALAPPDATA` | Windows: base for Visual Studio / SSMS logs, Claude Desktop Cowork, Crush and Hermes. |
| `WSL_DISTRO_NAME`, `WSL_INTEROP` | Set automatically inside WSL. When present, the CLI also searches the **Windows-side** VS Code folders under `/mnt/c/Users/<user>/AppData/Roaming/`. |
| `USERPROFILE` | Inside WSL, a value like `/mnt/d/Users/<name>` adds that drive when your Windows profile is not on `C:`. |

> Known limitation: the CLI labels sessions by recognising the default folder names (`.codex`, `.vibe`, `hermes`). If you point `CODEX_HOME`, `VIBE_HOME` or `HERMES_HOME` at a folder with a different name, the sessions may be shown as "VS Code" or not be parsed.

### Sessions inside WSL distros (Windows)

On Windows the CLI also reads session files that live inside WSL distros, for example Claude Code, Codex CLI, Copilot CLI and Mistral Vibe run in Ubuntu (including Agent of Empires sandboxes, whose Vibe logs sit in `~/.vibe/sandbox-v2/<aoe-session-id>/` on the Ubuntu side). This is the reverse of the WSL-to-Windows lookup described above.

- Only distros that are **already running** are read. They are found with `wsl.exe --list --running --quiet`. Reading a `\wsl.localhost\<distro>` path starts a stopped distro, so the CLI never touches the path of a distro that is not in that list, and never starts one. `docker-desktop` and `docker-desktop-data` are skipped.
- User homes come from the distro's `/etc/passwd` (entries with a `/home/<user>` home); `.claude`, `.codex`, `.copilot` and `.vibe` (plus the AoE sandbox stores) are checked in each.
- Sessions from Mistral Vibe show their origin in the title, e.g. `[WSL:Ubuntu · AoE:3f9a2c1b]`.
- Disable with `--no-wsl` or `AI_ENGINEERING_FLUENCY_WSL=0`. If `wsl.exe` is missing or slow (4 s timeout) the scan is silently skipped.
- Not yet scanned inside WSL: the other tools' folders (Gemini CLI, OpenCode, Pi, ...).

To check the "never starts a distro" behaviour by hand: run `wsl --terminate <distro>`, confirm it is gone with `wsl -l --running`, run `ai-engineering-fluency stats`, and confirm `wsl -l --running` is still empty afterwards. Then start the distro (for example `wsl -d <distro>`) and run `stats` again to see its sessions. (Don't terminate a distro that runs services you need.)

### Opt-ins for exact token counts

Several sources only store estimates unless you enable extra logging in the tool itself:

- **GitHub Copilot CLI** — exact counts come from `~/.copilot/session-store.db` when present, otherwise from Copilot CLI's OpenTelemetry file export in `~/.copilot/otel/`, which is off by default. How to enable it: [COPILOT-CLI-OTEL-EXPORT.md](../COPILOT-CLI-OTEL-EXPORT.md).
- **VS Code Copilot Chat** — when Copilot Chat writes debug logs (`debug-logs/<session>/main.jsonl` next to the chat sessions), their per-request token counts replace the estimate.

### Cache files

The CLI writes these files under `~/.ai-engineering-fluency/`. Versions before the rename used `~/.copilot-token-tracker/`; on first run the CLI copies that folder's files over (your budget settings included) and leaves the old folder in place for older hosts. The copy happens once: settings an older CLI saves to the old folder afterwards are not carried over, so set budgets with the current CLI. The cross-host parse lock stays in `~/.copilot-token-tracker/locks/` so hosts on older versions still see it (see [CROSS-HOST-PARSE-COORDINATION](../adr/CROSS-HOST-PARSE-COORDINATION.md)):

| File | Contents | Lifetime |
|---|---|---|
| `cli-cache.json` | Parsed per-file results, keyed on file path and modification time, so unchanged files are not re-parsed. Holds at most 20,000 entries. Saved every 30 seconds during a long run and when the CLI is stopped with Ctrl+C or `SIGTERM`, so an interrupted run keeps its progress. | Until the file changes. Discarded automatically when a new CLI version changes the cache format. |
| `cli-analysis-cache.json` | The full usage analysis of each recently active session (about the last two months), so `usage-analysis`, `fluency` and `all` do not re-analyze unchanged sessions. It can hold short excerpts of your messages (the correction moments Usage Analysis shows), but not a session's first prompt. Owner-only, and not used with `--no-cache`. | Until the session changes, or it leaves the window. Discarded when the CLI version changes. |
| `search-index.json` | The `query` command's inverted index over session message text (session file, editor, repo, timestamp, role, text, model per message). Re-indexed incrementally: only new or changed session files are re-parsed. Keeps at most the 5,000 most recently active sessions (recency cap), so the file stays bounded on machines with years of history. | Until the file changes. Rebuilt automatically when the index format version changes; `--reindex` forces a rebuild. |
| `cli-config.json` | The CLI's own settings (see [Configuration](#configuration)) — today the `budget` block. Written only by `budget set` / `budget clear`. | Until you change it. |
| `credit-ledger.json` | The [`credit-ledger`](#credit-ledger--ai-credit-gap-ledger) history: Copilot quota readings, per-day local AI Credits, per-repository PR and AI-run counts with the credits GitHub reported for agent sessions, and AI security scan usage. Cannot be rebuilt: older quota readings and run history are not available again. | Until you delete it. |
| `usage-sync.json` | What [`sync`](#sync--sync-to-a-private-repository) and the VS Code extension last uploaded: the repository, the environment's name, the time, and per month a hash and the hashed IDs of sessions that are no longer on this machine. Never a token. | Until you delete it; the next `sync` then compares every month again. |
| `usage-sync-remote.json` | The copy of your private usage repository that [`sync report`](#sync--sync-to-a-private-repository) reads: numbers, repository and tool names and session titles of all your environments. Owner-only. Not used with `--no-cache`. | Updated by every `sync report`. You can delete it; the next one fetches it again. |
| `usage-sync-id` | A random ID that keeps this installation apart from others with the same hostname. | Until you delete it; the next `sync` then counts as a new environment, unless you gave it a name. |
| `usage-sync.lock` | ID of the process that is syncing, so two syncs don't run at once. | Removed when that sync ends; taken over if its process has exited. |
| `copilot-quota.json` | The latest Copilot quota reading the VS Code extension took. With the readings in `credit-ledger.json` it puts the usage GitHub counted outside this machine in this month's Copilot cost (`month.untrackedCopilotCostUsd`). The CLI only reads it. | Until the extension's next reading. Ignored once the month is over; removed when you sign out of GitHub in the extension. |
| `copilot-quota-removed.json` | When that reading was last removed (sign-out or account switch), so a VS Code window that was still writing an older one cannot bring it back. The CLI only reads it. | Until the next removal. |
| `omp-segment-cache.json` | Last `segment` output, including the `budget` state. Once older than `--ttl`, it is still printed while one background process refreshes it. | `--ttl` minutes (default 5). |
| `omp-segment-refresh.lock` | ID of the process refreshing the `segment` output, so other terminals don't start a second scan. | Removed when that refresh ends; taken over if its process has exited. |

To bypass the parse cache for one run, use `--no-cache`. To reset everything, delete both folders — they are rebuilt on the next run (deleting only the new one copies the old files back). The [library entry point](#programmatic-use) keeps its cache in memory and never touches these files.

---

## Data Sources

The CLI uses the same discovery and parsing code as the [VS Code extension](../vscode-extension/README.md). "Actual" means the tool records real token counts; "estimated" means the CLI estimates tokens from the conversation text, so treat those numbers as approximate.

| Source | Default location | Tokens |
|---|---|---|
| **VS Code Copilot Chat** — Stable, Insiders, Exploration, VSCodium, Cursor | `<config>/<variant>/User/{workspaceStorage,globalStorage}` where `<config>` is `%APPDATA%` (Windows), `~/Library/Application Support` (macOS) or `~/.config` (Linux). Also `~/.vscode-server`, `~/.vscode-server-insiders`, `~/.vscode-remote` (remote, WSL, Codespaces) | Actual where the session or debug log records it, otherwise estimated |
| **GitHub Copilot CLI** | `~/.copilot/session-state/`, `~/.copilot/session-store.db` | Actual (see [opt-ins](#opt-ins-for-exact-token-counts)), otherwise estimated |
| **JetBrains IDEs** + Copilot | `~/.copilot/jb/` | Estimated |
| **Visual Studio / SSMS** + Copilot | `%LOCALAPPDATA%\Temp\VSGitHubCopilotLogs`, `%LOCALAPPDATA%\Microsoft\VisualStudio\<ver>\VSGitHubCopilot`, and `.vs/<solution>/copilot-chat/` folders under common source roots (`~/code`, `~/repos`, `~/src`, …) | Estimated · **Windows only** |
| **Eclipse** + Copilot | `~/eclipse-workspace/.metadata/.plugins/com.microsoft.copilot.eclipse.core/` and recent Eclipse workspaces | Estimated |
| **Claude Code** | `~/.claude/projects/` (including subagents; `CLAUDE_CONFIG_DIR`) | Actual |
| **Claude Desktop Cowork** | Windows: `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\`; macOS: `~/Library/Application Support/Claude/` | Actual · **Windows and macOS only** |
| **Gemini CLI** | `~/.gemini/tmp/<project>/chats/` | Actual |
| **Antigravity** | `~/.gemini/antigravity/brain/` | Estimated |
| **Codex CLI** | `~/.codex/sessions/`, `~/.codex/archived_sessions/`, `~/.codex/state_*.sqlite` (`CODEX_HOME`) | Actual |
| **OpenCode** | `~/.local/share/opencode/` (`XDG_DATA_HOME`) | Actual |
| **Kilo Code** | `~/.local/share/kilo/` (`XDG_DATA_HOME`) | Actual |
| **Crush** | Projects listed in `%LOCALAPPDATA%\crush\projects.json` / `~/.config/crush/projects.json` | Actual |
| **Cline** | `globalStorage/saoudrizwan.claude-dev/tasks/` in each VS Code-family folder | Actual |
| **Continue** | `~/.continue/sessions/` | Estimated |
| **Cursor** (native composer) | `<config>/Cursor/User/globalStorage/state.vscdb` | Input/context tokens only — Cursor stores no output counts |
| **Kiro IDE** | `<config>/Kiro/User/globalStorage/kiro.kiroagent/` (Linux: always `~/.config/Kiro`) | Estimated; credits tracked separately |
| **Kiro CLI** | `~/.kiro/sessions/cli/` | Estimated; credits tracked separately |
| **Mistral Vibe** | `~/.vibe/logs/session/` (`VIBE_HOME`) | Actual |
| **Pi** | `~/.pi/agent/sessions/` | Actual |
| **Hermes** | `~/.hermes/state.db`; Windows `%LOCALAPPDATA%\hermes\state.db` (`HERMES_HOME`) | Actual |
| **Devin CLI** | `%APPDATA%\devin\cli\sessions.db` / `~/.local/share/devin/cli/sessions.db` | Actual when recorded, otherwise estimated |

Windsurf (Cascade) is supported by the VS Code extension only; the CLI does not read it.

Run `ai-engineering-fluency diagnostics` to see exactly which of these locations exist on your machine. File formats are documented in [logFilesSchema/](../logFilesSchema/README.md).

---

## Scripting and JSON output

- With `--json`, progress output is suppressed and the result is written to **stdout** as a single JSON document, so `ai-engineering-fluency usage --json > usage.json` is safe. Errors and diagnostic log lines (such as a skipped oversized session file) go to **stderr**.
- Token counts are plain numbers; the `…Formatted` fields in `segment --json` are display strings.
- `stats --json`, `segment --json` and `memory-files --json` have small, documented shapes (above) that are intended for scripts. The integration payloads (`chart`, `usage-analysis`, `efficiency`, `all`, and the `usage` / `fluency` payloads) mirror the extension's views and can change between releases — pin the package version if you depend on them.
- For continuous consumption (a widget, a dashboard, a CI step that polls), run [`serve`](#serve--local-http-api) once and poll its localhost HTTP API instead — same payloads, continuously available, bearer-token auth. See [features/LOCAL-API.md](../features/LOCAL-API.md).
- Exit code is `0` on success, including when no sessions are found (the JSON is then an empty object or empty payload), and when a `memory-files --json --server` read fails (see `serverMemories.error`). It is `1` when `memory-files --promote` cannot read the server memories, and on any unexpected error, which is printed to stderr.

---

## Programmatic use

Since 0.7.0 the package also works as a Node library. The `@rajbos/ai-engineering-fluency/session` entry point returns token usage and cost for one session file, so another app can show per-session cost without running the CLI. It works with `require()` and `import`, ships its own TypeScript types, and contains none of the CLI code.

```bash
pnpm install @rajbos/ai-engineering-fluency
```

```js
const { analyzeSessionFile, analyzeSessionFiles } = require('@rajbos/ai-engineering-fluency/session');

const usage = await analyzeSessionFile('/home/me/.copilot/session-state/<id>/events.jsonl');
if (usage) {
  console.log(usage.editorSource, usage.totalTokens, usage.estimatedCostUsd.provider);
  if (usage.copilotCredits !== null) {
    console.log(`${usage.copilotCredits} AI credits billed`);
  }
}

// Several files at once. The Map only holds the files that parsed.
const byPath = await analyzeSessionFiles([claudeSessionPath, copilotEventsPath]);
```

Pass absolute paths (for example built with `os.homedir()`). Node does not expand `~`. `analyzeSessionFile(filePath, { cache? })` resolves to a `SessionUsage`, or to `null` for a missing, unknown or unparsable file, a session file over 100 MB, and a session with no activity recorded yet (no turns, tokens, models or billing). Database-backed sessions (`…/state.db#<id>`, `session-store.db#<id>`, …) are not size-capped, because one database holds every session. A Copilot CLI event log (`session-state/<id>/events.jsonl`) over 100 MB is not loaded either, but it is still counted: it is read as a stream for its exact usage records and weighed against Copilot's billing table and OpenTelemetry export, and it is `null` only when none of those has any usage for it. It never throws for a bad file, never writes to the console and never exits the process. Each `SessionUsage` has these fields:

| Field | Meaning |
|---|---|
| `filePath` | The path you passed in. |
| `editorSource` | Friendly tool name, the same one the CLI shows: `Claude Code`, `Copilot CLI`, `VS Code`, and so on. |
| `interactions` | Number of user turns. |
| `models` / `modelUsage` | Model ids, and per model: `inputTokens` (including cache reads and writes), `outputTokens`, `cachedReadTokens`, `cacheCreationTokens`, and so on. |
| `totalTokens` | Session total. Exact where the tool records it, otherwise estimated (see [Data Sources](#data-sources)). |
| `copilotNanoAiu` | Exact GitHub Copilot billed amount, in nano-AI-units, from the latest Copilot CLI `session.usage_checkpoint` or `session.shutdown` event, the Copilot CLI billing store, or a Copilot Chat debug log. `0` when not available. |
| `copilotCredits` | `copilotNanoAiu / 1e9` (1 AI credit = $0.01), or `null` when not available. |
| `estimatedCostUsd` | `{ provider, copilot }`: an estimate from the per-model token counts, at provider API rates and at Copilot rates, using the same pricing table as the CLI. |
| `lastModified` | File modification time, ISO 8601. |

**Polling.** Results are cached in memory, per path. A cached result is reused while the session file's modification time and size stay the same, and so do those of the side files it draws on: for Copilot CLI sessions, `~/.copilot/session-store.db` and the OTel export in `~/.copilot/otel/`; for VS Code chat sessions, the Copilot Chat debug log. A repeated call on an unchanged session therefore costs a few `stat` calls. When any of those files changes, including a Claude Code or Copilot CLI log that is still being appended to, the session is re-parsed on the next call. The OTel export is re-indexed at most every 30 seconds. Concurrent calls on the same file share one parse. Pass `{ cache: false }` to always re-parse. Returned objects are frozen, and repeated calls may hand back the same object.

The library does not read or write the CLI's `cli-cache.json`, so it is safe to use while the CLI is running. It never reads anything stored in the OS temp directory, including databases behind `…#<id>` paths, so Visual Studio's logs under `%LOCALAPPDATA%\Temp` are not supported by the library. The CLI still reads those.

---

## Troubleshooting

**"No session files found" or a tool is missing**
1. Run `ai-engineering-fluency diagnostics` and check whether the tool's location is listed and marked as found.
2. If the tool stores its data somewhere custom, set the matching [environment variable](#environment-variables) before running the CLI.
3. In WSL, confirm `WSL_DISTRO_NAME` is set (`echo $WSL_DISTRO_NAME`) so the Windows-side VS Code folders are searched.
4. Some sources are platform-specific — see the [Data Sources](#data-sources) table.

**Numbers didn't change after new activity, or look stale**
Run once with `--no-cache`. For `segment`, use `--refresh` or wait for the `--ttl` to expire.

**Token counts look low or rough for a tool**
Check the "Tokens" column in [Data Sources](#data-sources): estimated sources are approximations. For Copilot CLI, enable the [OpenTelemetry export](#opt-ins-for-exact-token-counts).

**The first run is slow**
Every session file is parsed once; later runs only re-parse files that changed.

---

## Privacy

- Everything runs locally unless you turn on [`sync`](#sync--sync-to-a-private-repository). The CLI reads session files from your disk and writes only its [cache files](#cache-files).
- `query` searches a 100% local index (`search-index.json`): queries never leave your machine and the index is never added to any upload or sharing payload.
- `sync` is the only command that uploads usage. It does nothing until you set `AI_ENGINEERING_FLUENCY_SYNC_REPO`, and then uploads per-session numbers, tool names and Claude Code session titles, never prompts or paths, to that private repository. `AI_ENGINEERING_FLUENCY_SYNC_TITLES=off` leaves the titles out. The VS Code extension can upload the same, with a setting of its own that is off by default.
- `memory-files --server` (and `--repo` / `--promote`) takes your github.com token from the GitHub CLI (`gh auth token`) and reads the repository's Copilot memories from `api.githubcopilot.com`. It is read-only.
- `credit-ledger` also calls GitHub, read-only, with your github.com token (`GH_TOKEN` / `GITHUB_TOKEN`, else `gh auth token`). It reads your Copilot quota, the pull requests you opened, workflow runs and workflow files, and AI security scan logs from `api.github.com`, and your agent sessions on those repositories' pull requests and their tasks' usage from `api.githubcopilot.com`, and saves the counts and credit totals locally.
- [`serve`](#serve--local-http-api) exposes the same local data over a localhost HTTP API: loopback-only by default, a bearer token required on every request, no CORS headers, and read-only — its only mutating endpoint (`POST /refresh`) re-parses local files. It never uploads anything either.
- `memory-files` reads local memory files' metadata only, never their content.
- `skill-suggestions` prints the first prompt of your sessions in its text report. Its `--json` output leaves prompt text, the keywords taken from it and session titles out unless you pass `--include-prompts`, and `usage-analysis --json` only includes them with `--repeated-tasks`.

---

## Development

```bash
# From the repository root
pnpm run cli:build           # Build the CLI
pnpm run cli:stats           # Run stats command
pnpm run cli:usage           # Run usage command
pnpm run cli:environmental   # Run environmental command
pnpm run cli:fluency         # Run fluency command
pnpm run cli:diagnostics     # Run diagnostics command
pnpm run cli -- --help       # Run any CLI command
```

From `cli/`: `pnpm run build`, `pnpm test`, `pnpm run check-types`, `pnpm run lint`. The CLI is a thin wrapper around the shared modules in the repository's [`src/`](../../src/) folder — parsing and cost logic belong there, not in `cli/`. See the [CLI contributor guide](../../.github/instructions/cli.instructions.md).

When you add or change a command or option, update this page: a unit test (`cli/src/test/docsCoverage.test.ts`) fails if a command or option is missing here.

---

## License

MIT — see [LICENSE](../../LICENSE) for details.
