# Oh-My-Posh Token Usage Segment

Display your AI token usage (today and last 30 days) directly in your terminal prompt, powered by the [`@rajbos/ai-engineering-fluency`](https://www.npmjs.com/package/@rajbos/ai-engineering-fluency) CLI.

Example output in your prompt:

```
 󱊤 1.2K today · 4.5K month · 45.3K 30d 
```

The segment reads **local session files** on your machine — no internet connection or API token required. It tracks tokens from VS Code Copilot Chat, Claude Code, Gemini CLI, OpenCode, and [all other supported editors](../cli/README.md).

---

## How It Works

The CLI's `segment` command outputs a compact formatted string. Oh-my-posh calls it via the `{{ cmd }}` template helper and caches the result, so your prompt stays fast.

Two caches work together:
| Cache | Location | TTL | Purpose |
|---|---|---|---|
| **Oh-my-posh segment cache** | in-memory, per shell session | 5 min (configurable) | Prevents calling the CLI on every keystroke |
| **CLI segment cache** | `~/.ai-engineering-fluency/omp-segment-cache.json` | 5 min (configurable) | Prevents re-parsing session files when OMP cache expires |

> **Method 2 (env vars) warning:** Do **not** add a `"cache"` block to the env var segment in your OMP theme. OMP's segment cache stores the rendered string for the full duration — so if `Set-PoshContext` updates `$env:COPILOT_TOKENS_TODAY`, the prompt still shows the stale cached value until the OMP cache expires. Since `Set-PoshContext` already controls the refresh rate, the OMP cache only adds extra staleness here without any benefit.

A session parsing run (cache miss) typically takes < 1 second, but **can take tens of seconds or more** on a machine with a large amount of accumulated session history, since a cache miss still re-parses every session file before returning. Always use `segment` (not `usage`, which has no output cache at all — see the warning below) and never call the CLI synchronously from something that runs on every prompt/shell start; [Method 2](#method-2-powershell-pre-prompt-hook--recommended) below reads from a local cache file instantly and refreshes it in a detached background process instead.

> ⚠️ **Don't use `usage --json` for a prompt hook.** `usage` (unlike `segment`) has no output cache — it re-discovers and re-aggregates every session file on **every single call**. An earlier version of the Method 2 hook script called `usage --json` synchronously, which made every new terminal or profile reload hang for 45-80+ seconds on a machine with substantial session history. Use `segment --json` (see [Options Reference](#options-reference)) together with the background-refresh pattern in [`posh-hook.ps1`](./posh-hook.ps1) instead.

---

## Prerequisites

1. **Node.js 22+** — [nodejs.org](https://nodejs.org)
2. **Oh-my-posh** — [ohmyposh.dev/docs/installation](https://ohmyposh.dev/docs/installation)
3. **The CLI installed globally:**

```powershell
npm install -g @rajbos/ai-engineering-fluency
```

Verify it works:

```powershell
ai-engineering-fluency segment
# e.g.: 1.2K today · 4.5K month · 45.3K 30d
```

> **Note:** If you use `npx` instead of a global install, replace `"ai-engineering-fluency"` with `"npx"` and add `"-y"`, `"@rajbos/ai-engineering-fluency"` as additional arguments in the `cmd` call below. `npx` is significantly slower due to package resolution on first run.

---

## Method 1: Using `{{ cmd }}`

> **Note:** The `{{ cmd }}` template function is not available in all oh-my-posh builds. If you see `invalid template text` in your prompt, your version does not support it — use [Method 2](#method-2-powershell-pre-prompt-hook) instead.

This is the cleanest approach if your OMP version supports it. Add the segment config to your oh-my-posh theme file.

### Step 1: Find your theme file

```powershell
# Show the currently active theme path
$env:POSH_THEME

# Or export your current config to edit it
oh-my-posh config export --output "$env:USERPROFILE\.omp.json"
```

### Step 2: Add the segment

Open your theme JSON (or YAML/TOML) and add the following to a `segments` array inside a `block`. The content of [`segment.omp.json`](./segment.omp.json) can be pasted directly:

```json
{
  "type": "text",
  "style": "diamond",
  "leading_diamond": "\ue0b6",
  "trailing_diamond": "\ue0b4",
  "foreground": "#ffffff",
  "background": "#005ca5",
  "cache": {
    "duration": "5m",
    "strategy": "session"
  },
  "template": " \uec1e {{ cmd \"ai-engineering-fluency\" \"segment\" }} "
}
```

> The `\uec1e` character is the Copilot icon from [Nerd Fonts](https://www.nerdfonts.com). Remove it (or replace with `🤖`) if you are not using a Nerd Font.

### Step 3: Reload your shell

```powershell
# Reload your profile
. $PROFILE

# Or open a new terminal window
```

---

## Method 2: PowerShell Pre-Prompt Hook — Recommended

Use this if `{{ cmd }}` is not supported in your OMP version, or if you want more control over the output.

> This hook never calls the CLI synchronously — it reads the last known values from a small on-disk cache file (instant) and refreshes that cache in a fully detached background process whenever it's stale. See the comment header in [`posh-hook.ps1`](./posh-hook.ps1) for why this matters: an earlier version of this hook called the uncached `usage --json` command directly, which could hang shell startup for 45-80+ seconds on machines with a lot of session history.

### Step 1: Copy both files next to your PowerShell profile

Copy [`Update-PoshContextCache.ps1`](./Update-PoshContextCache.ps1) into the same folder as your `$PROFILE` (the hook locates it via `$PSScriptRoot`, so it must sit next to the profile file itself, not just anywhere on `PATH`):

```powershell
# Find your profile's folder and copy the background-refresh worker there
Copy-Item .\Update-PoshContextCache.ps1 -Destination (Split-Path $PROFILE.CurrentUserCurrentHost -Parent)
```

### Step 2: Add the hook to your PowerShell profile

Copy the `Set-PoshContext` and `Register-PoshContextPrompt` functions from [`posh-hook.ps1`](./posh-hook.ps1) into your `$PROFILE`:

```powershell
# Open your profile to edit
notepad $PROFILE
```

Paste both functions **after** the `oh-my-posh init pwsh ... | Invoke-Expression` line, then call `Register-PoshContextPrompt` immediately after them:

```powershell
# ... Set-PoshContext and Register-PoshContextPrompt functions above ...

# Refresh token env vars before every prompt render, including the first one
Register-PoshContextPrompt
```

`Register-PoshContextPrompt` wraps the Oh My Posh prompt so `Set-PoshContext` runs before every render. Oh My Posh only calls its own built-in, empty `Set-PoshContext`, so without the wrapper your function runs once at profile load and an already-open shell keeps showing old values, including a `?` from a failed refresh. The wrapper passes the previous command's status and exit code through, so Oh My Posh's error indicator still works. It must run after `oh-my-posh init`, because it wraps the prompt that `init` installs.

Save the file.

### Step 3: Add the environment-variable segment to your theme

```json
{
  "type": "text",
  "style": "diamond",
  "leading_diamond": "\ue0b6",
  "trailing_diamond": "\ue0b4",
  "foreground": "#ffffff",
  "background": "#005ca5",
  "template": " \uec1e {{ .Env.COPILOT_TOKENS_TODAY }} today · {{ .Env.COPILOT_TOKENS_MONTH }} month · {{ .Env.COPILOT_TOKENS_30D }} 30d "
}
```

The hook re-reads the cache file before every prompt, so an open shell shows new values on the next prompt after a refresh. It refreshes that cache at most once every 5 minutes, from a background process that never blocks your prompt.

---

## API mode: read from a running `serve` instance

If you already run the CLI's local HTTP API (`ai-engineering-fluency serve`, see [docs/features/LOCAL-API.md](../docs/features/LOCAL-API.md)) — e.g. for a Stream Deck button or a dashboard widget — the segment can read its values from that long-running process instead of starting a CLI process that parses session files on every prompt tick.

Set two environment variables (in your `$PROFILE`, or as user environment variables) and **every** segment method above — Method 1's `{{ cmd "ai-engineering-fluency" "segment" }}`, the Method 2 hook, and both statuslines — picks up API mode automatically, because they all call the `segment` command:

```powershell
# In $PROFILE:
$env:AI_ENGINEERING_FLUENCY_API_URL   = 'http://127.0.0.1:4770'   # where `serve` listens
$env:AI_ENGINEERING_FLUENCY_API_TOKEN = '<token>'                  # see below
# Optional: how long the segment waits for the API before falling back (default 1500 ms)
$env:AI_ENGINEERING_FLUENCY_API_TIMEOUT_MS = '1500'
```

### How to start `serve` and where the token lives

```powershell
ai-engineering-fluency serve
# Local API listening on http://127.0.0.1:4770
# Bearer token (shown once, do not share): 3xKq…
```

- The server generates a random token and prints it **once** on start — it is never stored anywhere. Copy it into `$env:AI_ENGINEERING_FLUENCY_API_TOKEN` right away, or start the server with a token of your own so it is reproducible: `ai-engineering-fluency serve --token <your-token>`.
- Run `serve` as a background process that survives logoff if you want the segment to use it in every terminal (a scheduled task, a login item, or a terminal that stays open). The port defaults to `4770` (`-p, --port <port>` to change).
- Sanity-check the wiring before relying on it:

```powershell
curl -s -H "Authorization: Bearer $env:AI_ENGINEERING_FLUENCY_API_TOKEN" `
  "$env:AI_ENGINEERING_FLUENCY_API_URL/usage?fields=today.tokens,month.tokens,last30Days.tokens"
ai-engineering-fluency segment    # with the env vars set, this now reads from the API
```

### What the segment does with it

- It fetches `GET {URL}/usage?fields=today.tokens,month.tokens,last30Days.tokens,lastUpdated,budget` — a slim slice of the same `usage --json` payload — with the bearer token and a short timeout (default 1.5 s, `AI_ENGINEERING_FLUENCY_API_TIMEOUT_MS` to change). The heavy parsing happens once inside the `serve` process (kept fresh via `POST /refresh` / its file watcher), not in a CLI process per prompt tick.
- **Fallback:** on *any* error — server down, wrong token, timeout, malformed response — the segment silently falls back to the existing local CLI path (segment cache + background refresh), so the prompt never breaks and never hangs. The last API values are also written to the usual segment cache, so the fallback starts from fresh data. `segment --refresh` still recomputes locally on purpose.
- With no session files on the machine, `serve` answers `/usage` with `{}`; the segment maps that to `0 today · 0 month · 0 30d` (and `--hide-zero` hides it) rather than triggering a local re-parse.

### Security note

The API serves sensitive data (session titles, repositories, token counts, costs), so it is locked down — and the segment inherits that posture:

- **Loopback only by default.** `serve` binds `127.0.0.1`; a non-loopback `--host` is refused unless `--allow-remote` is passed explicitly. Don't expose the port on your network.
- **Bearer token on every request.** Missing/wrong token → `401`. Treat the token like a password: it grants access to *all* endpoints, not just `/usage`. It lives only in your shell profile / user environment variables — never commit it, never put it in a theme file or script that you share.
- **No CORS.** The server never sends `Access-Control-Allow-Origin`, so browser pages from other origins cannot read the responses; and responses are `Cache-Control: no-store` with `X-Content-Type-Options: nosniff`.
- The server makes no outbound network connections at all — nothing is uploaded anywhere.

---

## Style Variants

### Powerline style (arrow separators)

```json
{
  "type": "text",
  "style": "powerline",
  "powerline_symbol": "\ue0b0",
  "foreground": "#ffffff",
  "background": "#005ca5",
  "cache": { "duration": "5m", "strategy": "session" },
  "template": " \uec1e {{ cmd \"ai-engineering-fluency\" \"segment\" }} "
}
```

### Plain / no background

```json
{
  "type": "text",
  "style": "plain",
  "foreground": "#005ca5",
  "cache": { "duration": "5m", "strategy": "session" },
  "template": "\uec1e {{ cmd \"ai-engineering-fluency\" \"segment\" }} "
}
```

### Hide when no data

```json
{
  "type": "text",
  "style": "diamond",
  "leading_diamond": "\ue0b6",
  "trailing_diamond": "\ue0b4",
  "foreground": "#ffffff",
  "background": "#005ca5",
  "cache": { "duration": "5m", "strategy": "session" },
  "template": "{{ $out := cmd \"ai-engineering-fluency\" \"segment\" \"--hide-zero\" }}{{ if $out }} \uec1e {{ $out }} {{ end }}"
}
```

---

## Options Reference

```
ai-engineering-fluency segment [options]

Options:
  --ttl <minutes>   Segment cache TTL in minutes (default: 5)
  --refresh         Force refresh — bypass the segment output cache
  --hide-zero       Output nothing when both token counts are zero
  --json            Output structured JSON (today/month/30d, raw + formatted, plus the
                     `budget` key) instead of the formatted string. Uses the same fast
                     cache — use this (not `usage --json`) if you need per-field values,
                     e.g. for a custom prompt hook like posh-hook.ps1.
  --no-cache        Also bypass the underlying session file cache
  -h, --help        Show help
```

### Budget in the segment

When a monthly budget is configured (`ai-engineering-fluency budget set --tokens <n>` or
`--cost <usd>`, or `aiEngineeringFluency.budget.*` in VS Code — see
[docs/cli/README.md](../docs/cli/README.md#budget--monthly-budget--alerts)), the formatted
segment appends `spent / budget` for the current month, and `segment --json` carries it as
`budget: { kind, limit, spent, pct, state, … }` (`null` when no budget is set):

```
 󱊤 1.2K today · 4.5K month · 45.3K 30d · $3.20/$10.00
```

The segment shows the warning/exceeded state only via the `budget.state` field in `--json`;
the OMP template itself just renders the string. Budgets are local-only — nothing is uploaded.

### Force a refresh

```powershell
# Refresh the segment output cache immediately
ai-engineering-fluency segment --refresh

# Force a full re-parse of all session files
ai-engineering-fluency --no-cache segment --refresh
```

---

## Local Validation

### Test the CLI output directly

```powershell
# Check basic output
ai-engineering-fluency segment

# Force refresh to see current numbers
ai-engineering-fluency segment --refresh

# Inspect the cache file
Get-Content "$env:USERPROFILE\.ai-engineering-fluency\omp-segment-cache.json" | ConvertFrom-Json
```

### Preview the segment in your theme

```powershell
# Export your current config (if you haven't already)
oh-my-posh config export --output "$env:TEMP\test.omp.json"

# Add the segment to test.omp.json (open in your editor)
code "$env:TEMP\test.omp.json"

# Preview the prompt without changing your active theme
oh-my-posh prompt print primary --config "$env:TEMP\test.omp.json"

# Full debug output showing all segment values
oh-my-posh debug --config "$env:TEMP\test.omp.json"
```

### Measure render time

```powershell
# Time a single prompt render (OMP cache cold)
oh-my-posh cache clear
Measure-Command { oh-my-posh prompt print primary --config "$env:TEMP\test.omp.json" }

# Time a render with OMP cache warm (should be near-instant)
Measure-Command { oh-my-posh prompt print primary --config "$env:TEMP\test.omp.json" }
```

### Activate the test theme in your shell

```powershell
oh-my-posh init pwsh --config "$env:TEMP\test.omp.json" | Invoke-Expression
# Open a new terminal to test, then restore your normal theme
```

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Command not found: `ai-engineering-fluency` | CLI not installed globally | `npm install -g @rajbos/ai-engineering-fluency` |
| Segment shows `0 today · 0 month · 0 30d` | No session files found | Run `ai-engineering-fluency diagnostics` to check paths |
| Segment shows `invalid template text` | `{{ cmd }}` not supported in your OMP version | Switch to [Method 2](#method-2-powershell-pre-prompt-hook--recommended) |
| Segment shows `today · month · 30d` without values | `Register-PoshContextPrompt` not called after `oh-my-posh init` | Add the `Register-PoshContextPrompt` call at the end of `$PROFILE`, after the `oh-my-posh init` line |
| An open shell keeps showing `?` or old totals while new terminals are correct (Method 2) | The profile calls `Set-PoshContext` only at load, so the open shell never re-reads the cache | Use `Register-PoshContextPrompt` from the current [`posh-hook.ps1`](./posh-hook.ps1). To recover an open shell without it, run `Set-PoshContext` twice a few seconds apart: the first call starts a refresh, the second loads the result |
| Segment never updates | OMP cache too long | Set `cache.duration` to `"1m"` or use `--hide-zero` |
| Stale numbers | CLI cache still valid | Run `ai-engineering-fluency segment --refresh` |
| Prompt shows stale data even after refresh | OMP `cache` block on a Method 2 env var segment | **Remove** the `"cache"` block from the env var segment — OMP caches the rendered string, bypassing env var updates from `Set-PoshContext` |
| Prompt keeps showing `?` for token totals | Older Method 2 hook cannot launch the npm CLI from a `-NoProfile` worker, its profile path contains spaces, or an abandoned `posh-hook-cache.lock` blocks refreshes | Copy the current [`posh-hook.ps1`](./posh-hook.ps1) function and [`Update-PoshContextCache.ps1`](./Update-PoshContextCache.ps1) next to your profile; the current hook clears locks older than 10 minutes |
| Icon shows as a box / `?` | Not using a Nerd Font | Replace `\uec1e` with `🤖` or remove the icon |
| Prompt slows down | OMP cache not set (Method 1 only) | Add `"cache": {"duration": "5m", "strategy": "session"}` to the `{{ cmd }}` segment |
| New terminal / profile reload hangs for 45s+ | Method 2 hook calling `usage --json` synchronously (old version) | Update to the current [`posh-hook.ps1`](./posh-hook.ps1) + [`Update-PoshContextCache.ps1`](./Update-PoshContextCache.ps1), which read from a cache file and refresh in a detached background process instead |
| Segment ignores my running `serve` instance | `AI_ENGINEERING_FLUENCY_API_URL` / `AI_ENGINEERING_FLUENCY_API_TOKEN` not set in that shell, `serve` not running, or token mismatch | Set both env vars (see [API mode](#api-mode-read-from-a-running-serve-instance)); verify with `curl -H "Authorization: Bearer $env:AI_ENGINEERING_FLUENCY_API_TOKEN" "$env:AI_ENGINEERING_FLUENCY_API_URL/health"`. On any error the segment silently falls back to the local path, so a stale-looking segment usually means the API call is failing |
| Prompt froze after enabling API mode | `serve` hung (e.g. mid-re-parse of a huge history) | The fetch has a short timeout (default 1.5 s, `AI_ENGINEERING_FLUENCY_API_TIMEOUT_MS`) and falls back to the local path, so the prompt cannot hang on the API; check `serve`'s terminal and `POST /refresh` rate limiting |

---

## Publishing / Sharing

The oh-my-posh **theme marketplace is closed** to new submissions, but you can share your setup:

- Post in [oh-my-posh Discussions → Themes](https://github.com/JanDeDobbeleer/oh-my-posh/discussions/categories/themes)
- Share in the [oh-my-posh Discord](https://discord.com/channels/1023597603331526656/1055533233309233252) `#themes` channel

If you'd like to contribute this as a **native Go segment** to the oh-my-posh project (so it appears in the official docs), the contribution guide is at [ohmyposh.dev/docs/contributing/segment](https://ohmyposh.dev/docs/contributing/segment). A native Go segment would call `exec.Command("ai-engineering-fluency", "segment")` and parse its output, making it available as a first-class `"type": "copilot-tokens"` (or similar) segment.
## GitHub Copilot CLI Statusline (Experimental)

GitHub Copilot CLI has an experimental `STATUS_LINE` feature that calls a local command and renders its output at the bottom of the Copilot terminal UI. This folder includes ready-to-use scripts that combine the standard Copilot session data (context tokens, session duration, line changes) with your total daily / 30-day token usage from `ai-engineering-fluency`.

> **Credit:** Setup pattern from [Scott Hanselman's gist](https://gist.github.com/shanselman/9623ac74888a07ba82f63f5310fda11b).

Example statusline:

```
main +2/-1 > ctx 123.5k/200.0k > ######.... > 00:12:34 > +42/-8 > 12.9M today · 45.3M month · 1443.5M 30d
```

The context count and gauge use the values Copilot provides. If the context-window limit or usage percentage is unavailable, the statusline omits that value rather than displaying a misleading `?` or empty gauge.

### Files

| File | Purpose |
|---|---|
| [`statusline.cmd`](./statusline.cmd) | Windows wrapper — points `statusLine.command` at the PowerShell script |
| [`statusline.ps1`](./statusline.ps1) | Reads Copilot's JSON stdin, sets env vars, calls `ai-engineering-fluency segment`, renders via oh-my-posh |
| [`statusline.omp.json`](./statusline.omp.json) | Compact oh-my-posh theme — git, context gauge, duration, changes, token totals |

### Requirements

In addition to the [prerequisites above](#prerequisites):

- **GitHub Copilot CLI** with the experimental `STATUS_LINE` feature flag
- **oh-my-posh** available on `PATH` (`oh-my-posh version` should return output)

### Setup

#### Step 1 — Copy the files to your Copilot folder

```powershell
$dest = "$env:USERPROFILE\.copilot"
New-Item -ItemType Directory -Force $dest | Out-Null

# Adjust the source path to match where you cloned this repo
$src = "path\to\ai-engineering-fluency\omp-segment"
Copy-Item "$src\statusline.cmd"      $dest
Copy-Item "$src\statusline.ps1"      $dest
Copy-Item "$src\statusline.omp.json" $dest
```

#### Step 2 — Edit `%USERPROFILE%\.copilot\settings.json`

Create or update the file (replace `YOURUSER` with your Windows username):

```json
{
  "statusLine": {
    "type": "command",
    "command": "C:\\Users\\YOURUSER\\.copilot\\statusline.cmd",
    "padding": 1
  },
  "feature_flags": {
    "enabled": ["STATUS_LINE"]
  },
  "experimental": true
}
```

If you already have a `feature_flags.enabled` array, **add** `"STATUS_LINE"` to it instead of replacing the array.

#### Step 3 — Restart Copilot CLI

```
/restart
```

### Test Without Copilot

Pipe a sample JSON payload directly to the command to verify output before wiring it into Copilot:

```powershell
@'
{
  "cwd": "C:\\src\\my-repo",
  "context_window": {
    "current_context_tokens": 123456,
    "displayed_context_limit": 200000,
    "current_context_used_percentage": 61.7
  },
  "cost": {
    "total_duration_ms": 754000,
    "total_lines_added": 42,
    "total_lines_removed": 8
  }
}
'@ | & "$env:USERPROFILE\.copilot\statusline.cmd"
```

Expected output (appearance depends on your Nerd Font):

```
main +2/-1 > ctx 123.5k/200.0k > ######.... > 00:12:34 > +42/-8 > 12.9M today · 45.3M month · 1443.5M 30d
```

### Customising the Theme

Open `%USERPROFILE%\.copilot\statusline.omp.json` to adjust colours, icons, or segments.

To use Nerd Font glyphs instead of plain ASCII separators, replace the diamond and powerline values:

```json
"leading_diamond": "\ue0b6",
"trailing_diamond": "\ue0b0",
"powerline_symbol": "\ue0b0"
```

> **Keep the theme small.** The statusline must render quickly — remove any segment that makes network calls or scans large directories.

### How the Token Cache Works Here

In the standard shell prompt setup, oh-my-posh's segment-level `cache` block prevents calling the CLI on every keystroke. That OMP cache **does not apply** in the Copilot CLI statusline context — each Copilot status refresh calls the script fresh.

What does help is the CLI's own segment cache (`~/.ai-engineering-fluency/omp-segment-cache.json`, default 5-minute TTL). After the first call, subsequent statusline renders return the cached value in ~150 ms instead of the full ~7 s cold parse.

Once the cached value is older than the TTL, `segment` still prints it immediately and starts **one** low-priority background process to recompute it. A lock file (`~/.ai-engineering-fluency/omp-segment-refresh.lock`, holding the refreshing process ID) stops the other terminals and statuslines from starting their own scan while that refresh runs; it is taken over only once its process has exited. The parsed-session cache is saved every 30 seconds during a scan, so a refresh that gets killed doesn't make the next one start from zero.

Tune the TTL with the `--ttl` flag inside `statusline.ps1` if you want more or less freshness:

```powershell
# Inside statusline.ps1 — change the ai-engineering-fluency segment call:
$tokenOutput = & ai-engineering-fluency segment --ttl 2 2>$null   # refresh every 2 min
```

---

## Claude Code CLI Statusline

Claude Code CLI has a native `statusLine` feature that pipes session JSON to a local command and renders its output at the bottom of the Claude Code terminal UI. This folder includes ready-to-use scripts that combine Claude Code session data (model name, context tokens, cost, duration, line changes) with your total daily / 30-day token usage from `ai-engineering-fluency`.

Two variants are available — pick the one that fits your setup:

| Variant | Files | Requirement |
|---|---|---|
| **Plain PowerShell** | `statusline-claude-plain.*` | None beyond `pwsh` |
| **oh-my-posh** | `statusline-claude.*` | oh-my-posh on PATH |

### JSON Fields from Claude Code

Claude Code pipes this structure to stdin on each status refresh:

| Field | Description |
|---|---|
| `model.display_name` | Current model name (e.g. `claude-sonnet-4-6`) |
| `context_window.total_input_tokens` | Current input tokens used |
| `context_window.context_window_size` | Max context window (default 200 000) |
| `context_window.used_percentage` | Pre-calculated percentage used |
| `cost.total_cost_usd` | Estimated session cost in USD |
| `cost.total_duration_ms` | Total wall-clock time since session start |
| `cost.total_lines_added` / `total_lines_removed` | Code changes this session |
| `rate_limits.five_hour.used_percentage` | 5-hour rolling window usage (Claude.ai plans only) |
| `rate_limits.five_hour.resets_at` | Unix timestamp when the 5-hour window resets |
| `rate_limits.seven_day.used_percentage` | 7-day rolling window usage (Claude.ai plans only) |
| `rate_limits.seven_day.resets_at` | Unix timestamp when the 7-day window resets |

---

### Option A: Plain PowerShell (no oh-my-posh)

> **Credit:** Approach inspired by [Andrew Connell's guide](https://www.voitanos.io/blog/claude-code-cli-statusline/).

No external tools required — pure PowerShell with ANSI truecolor output. Renders two lines:

```
claude-sonnet-4-6  ██████░░░░ ctx: 123.5k/200.0k 62%  time: 00:12:34  lines: +42/-8  cost: $0.42
5h-limit: ███░░░░░ 38% resets 2h59m  |  7d-limit: ███████░░ 72% resets 3d0h  |  tokens: 12.9M today · 45.3M month · 1.4B 30d
```

- **Line 1:** model name · color-coded context bar (green → yellow → red) · `ctx:` token counts · `time:` session duration · `lines:` code changes · `cost:` session cost
- **Line 2:** `5h-limit:` and `7d-limit:` rate limit bars with reset countdowns · `tokens:` `ai-engineering-fluency` daily totals

Rate limit bars only appear when Claude Code provides that data (Claude.ai Pro/Max plans).

#### Files

| File | Purpose |
|---|---|
| [`statusline-claude-plain.cmd`](./statusline-claude-plain.cmd) | Windows wrapper |
| [`statusline-claude-plain.ps1`](./statusline-claude-plain.ps1) | Pure-PowerShell renderer — no oh-my-posh dependency |

#### Requirements

- **Claude Code CLI** — `npm install -g @anthropic-ai/claude-code`
- **PowerShell 7+** (`pwsh`) — included with Windows 11; `pwsh --version` to confirm

#### Setup

Add the `statusLine` key to `%USERPROFILE%\.claude\settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "C:\\Users\\YOURUSER\\path\\to\\ai-engineering-fluency\\omp-segment\\statusline-claude-plain.cmd"
  }
}
```

Restart Claude Code (or run `/reload`) to activate.

#### Test Without Claude Code

```powershell
@'
{
  "model": { "id": "claude-sonnet-4-6", "display_name": "claude-sonnet-4-6" },
  "cwd": "C:\\src\\my-repo",
  "context_window": {
    "total_input_tokens": 123456,
    "context_window_size": 200000,
    "used_percentage": 61.7
  },
  "cost": {
    "total_cost_usd": 0.42,
    "total_duration_ms": 754000,
    "total_lines_added": 42,
    "total_lines_removed": 8
  },
  "rate_limits": {
    "five_hour":  { "used_percentage": 38, "resets_at": 1749340800 },
    "seven_day":  { "used_percentage": 72, "resets_at": 1749600000 }
  }
}
'@ | & "path\to\ai-engineering-fluency\omp-segment\statusline-claude-plain.cmd"
```

#### Customising

Open `statusline-claude-plain.ps1` to adjust:

- **Bar width** — change the `$Width = 10` default in `New-Bar`
- **Color thresholds** — the `if ($bounded -lt 60)` / `if ($bounded -lt 80)` breakpoints in `New-Bar`
- **Line layout** — edit the `Write-Host` calls at the bottom of the script

---

### Option B: oh-my-posh (rich theme)

Uses oh-my-posh's powerline rendering for a styled, multi-segment bar. Falls back to the same plain-text output as Option A when oh-my-posh is not found.

Example output (with Nerd Font):

```
claude-sonnet-4-6 > ctx: 123.5k/200.0k > ######.... > time: 00:12:34 > lines: +42/-8 > cost: $0.42 > tokens: 12.9M today · 45.3M month · 1.4B 30d
```

#### Files

| File | Purpose |
|---|---|
| [`statusline-claude.cmd`](./statusline-claude.cmd) | Windows wrapper |
| [`statusline-claude.ps1`](./statusline-claude.ps1) | Sets env vars, calls `ai-engineering-fluency segment`, renders via oh-my-posh |
| [`statusline-claude.omp.json`](./statusline-claude.omp.json) | Compact oh-my-posh theme — model name, context gauge, duration, changes, cost, token totals |

#### Requirements

In addition to the [prerequisites above](#prerequisites):

- **Claude Code CLI** — `npm install -g @anthropic-ai/claude-code`
- **oh-my-posh** available on `PATH` (`oh-my-posh version` should return output)

#### Setup

Add the `statusLine` key to `%USERPROFILE%\.claude\settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "C:\\Users\\YOURUSER\\path\\to\\ai-engineering-fluency\\omp-segment\\statusline-claude.cmd"
  }
}
```

Restart Claude Code (or run `/reload`) to activate.

#### Test Without Claude Code

```powershell
@'
{
  "model": {
    "id": "claude-sonnet-4-6",
    "display_name": "claude-sonnet-4-6"
  },
  "cwd": "C:\\src\\my-repo",
  "context_window": {
    "total_input_tokens": 123456,
    "context_window_size": 200000,
    "used_percentage": 61.7
  },
  "cost": {
    "total_cost_usd": 0.42,
    "total_duration_ms": 754000,
    "total_lines_added": 42,
    "total_lines_removed": 8
  }
}
'@ | & "path\to\ai-engineering-fluency\omp-segment\statusline-claude.cmd"
```

#### Environment Variables Set by the Script

| Variable | Value | Example |
|---|---|---|
| `CLAUDE_STATUS_MODEL` | Model display name | `claude-sonnet-4-6` |
| `CLAUDE_STATUS_CONTEXT` | `used/limit` formatted | `123.5k/200.0k` |
| `CLAUDE_STATUS_GAUGE` | 10-char ASCII gauge | `######....` |
| `CLAUDE_STATUS_DURATION` | `HH:MM:SS` | `00:12:34` |
| `CLAUDE_STATUS_CHANGES` | `+added/-removed` or empty | `+42/-8` |
| `CLAUDE_STATUS_COST` | Cost in USD or empty | `$0.42` |
| `COPILOT_TOKEN_USAGE` | Output of `ai-engineering-fluency segment` | `12.9M today · 45.3M month · 1.4B 30d` |

#### Customising the Theme

Open `statusline-claude.omp.json` to adjust colours, icons, or segments.

To use Nerd Font glyphs instead of plain ASCII separators, replace the diamond and powerline values:

```json
"leading_diamond": "",
"trailing_diamond": "",
"powerline_symbol": ""
```

---

### Differences vs Copilot CLI Statusline

| Aspect | Copilot CLI | Claude Code |
|---|---|---|
| Context tokens field | `context_window.current_context_tokens` | `context_window.total_input_tokens` |
| Context limit field | `context_window.displayed_context_limit` | `context_window.context_window_size` |
| Percentage field | `context_window.current_context_used_percentage` | `context_window.used_percentage` |
| Extra fields | git info via oh-my-posh | `model.display_name`, `cost.total_cost_usd` |
| Settings file | `%USERPROFILE%\.copilot\settings.json` | `%USERPROFILE%\.claude\settings.json` |
| Feature flag needed | Yes (`STATUS_LINE`) | No — `statusLine` is stable |

---

## Related

- [AI Engineering Fluency CLI docs](../docs/cli/README.md)
- [npm package: `@rajbos/ai-engineering-fluency`](https://www.npmjs.com/package/@rajbos/ai-engineering-fluency)
- [oh-my-posh template functions](https://ohmyposh.dev/docs/configuration/templates)
- [oh-my-posh segment configuration](https://ohmyposh.dev/docs/configuration/segment)
