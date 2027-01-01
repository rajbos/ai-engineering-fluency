# Change Log

All notable changes to the CLI (@rajbos/ai-engineering-fluency) will be documented in this file.

## [Unreleased]

### Features
- `sync report --json` has the time of each environment's last upload (`uploadedAt`)
- `sync report` shows lines of code and tool calls per environment, usage per kind of task, and the most used tools
- `usage --cost` adds the estimated cost across all providers when you used more than GitHub Copilot, so a period with only Claude Code usage shows a cost too, and says how many tokens the cost leaves out because their model has no known price. `usage --json` and `all --json` have these as `unpricedTokens` per period

### Changed
- Sessions you run in VS Code with the **Copilot** harness are now labelled **VS Code** instead of **Copilot CLI**. VS Code keeps them in the Copilot CLI's folder, and they replace the Local harness that VS Code removes in February 2027. Their tokens and cost don't change. VS Code Insiders sessions get the same label, because VS Code marks both the same way
- `sync` also uploads the kind of task, the lines of code added and removed, and how often each tool was called. Only the tool's name is uploaded, never what it was called with. The name of an MCP tool contains its server's name. Slash commands are left out. The first sync or `sync report` after this update analyzes every session once, which can take a few minutes on a long history
- `sync` also uploads reasoning tokens and the one-hour cache writes, which cost more. The first sync after this update sends months whose session logs still exist once more

### Removed
- The `digest` block in `cli-config.json`, which the CLI read but never used to send anything. A block you added by hand is left in the file; delete it if it holds a webhook URL

## [0.11.0] - 2026-12-29

### Features
- New `sync report` command: shows the usage of all environments that `sync` to your private repository together with this machine's, per environment and per repository, and lists the sessions that ran elsewhere. A session is counted once, only changed files are fetched, and it works offline with the last fetched data. `--days`, `--limit` and `--json`

### Changed
- `sync` also uploads when a session was last active, which session a sub-agent belongs to and, for Claude Code, the session's title. A generated title can say what a prompt was about: set `AI_ENGINEERING_FLUENCY_SYNC_TITLES=off` to leave titles out. The first sync after this update adds them for sessions whose logs still exist, which reads every session file once and can take a few minutes on a long history
- `sync` puts a session whose tool keeps no dates per use, such as an OpenCode session, on the day it was last active, not on the day the tool's database last changed
- `sync` takes turns with the VS Code extension, which can now upload this machine's usage too: they share one environment and the 15-minute wait. Titles that are turned off in one are left out by both

### Bug Fixes
- `diagnostics --json` lists a session folder that several tools share (such as Claude Code and Claude Desktop) once per tool with its own file count, instead of under the name of one of them (#3304)
- Insights in `usage-analysis --json` name GitHub Copilot connector tools without the ID in their tool name (#3318)

## [0.10.0] - 2026-12-27

### Features
- New `sync` command: uploads this machine's usage to a private GitHub repository you own, so usage from containers, codespaces and other machines is kept in one place. One row per session and day with tokens, cost, models and repository; never prompts, file names or local paths. It refuses repositories that are not private, uses the credential git already has (or `AI_ENGINEERING_FLUENCY_SYNC_TOKEN`) without saving it, and has `--quiet`, `--now` and `--detach` for hooks. It only uploads for now: a combined view comes later
- This month's GitHub Copilot cost now includes the usage GitHub counted that is not in this machine's sessions (other devices, web chat, code review, cloud agent), in `usage`, `all`, `serve`, `budget` and `segment`. It comes from the newest stored quota reading of the month, taken by the VS Code extension or the `credit-ledger` command; without one nothing changes. The JSON has the added part as `month.untrackedCopilotCostUsd`
- New `credit-ledger` command: run it once a day to record the gap between the AI Credits the Copilot quota reports and what this machine's session logs account for. Each day sits beside your pull requests and the AI runs on GitHub per repository: Copilot code review, the code-scanning AI agents, AI security scans (with the credits each scan prints in its log), code quality, the cloud agent, and workflows that run the Copilot CLI with your token. Saved in `~/.ai-engineering-fluency/credit-ledger.json`, with `--csv` and `--json` export
- `credit-ledger` reads what each agent session on your repositories' pull requests cost, from the agent task it belongs to: Copilot code review above all, which is most of what the quota reports beyond this machine. Each day now shows the reported part of the gap and the unexplained rest, per repository too, and in the CSV (`agent_credits`, `unexplained_credits`). Rate-limited requests are retried, and a repository whose credits cannot be read keeps the stored ones
- `credit-ledger` holds a lock file while it updates the ledger, shared with the VS Code extension's new daily collection, so two runs never overwrite each other; a run that finds the lock held says so and exits
- `efficiency --json` prints the Efficiency view payload (cost and behavior per model, editor and week), built by the same shared code as the VS Code extension. The Visual Studio extension uses it for its new Efficiency view
- `all` and `usage-analysis` accept `--workspace <path>` (repeatable) to name the project folder to look at for MCP servers, skills and customization files, instead of the current folder (#3155)
- Prices and token estimates for Claude Opus 5.6, Claude Sonnet 5.6, Mistral 5 Nano, Mistral 5 Flash, Kimi K3.1 Pro and Gemini Helium. These models showed a cost of $0 before (#3143, #3169, #3174, #3226)

### Changed
- The data folder is now `~/.ai-engineering-fluency` instead of `~/.copilot-token-tracker`. Your settings and caches are copied over on first use, and the old folder is left in place (#3186)
- The first run after this update parses your session files again, which can take several minutes on a long history. Later runs use the cache

### Bug Fixes
- Security: on Linux and macOS, the settings file, caches and search index can only be read by your own account (#3081)
- Security (CWE-73): on Windows, folders named in session logs or workspace files are no longer looked up when they are on a network share, which could send your Windows credentials to that server. This also applies to a `\\server\share` folder passed with `--workspace`; a mapped drive still works (#3116, #3262)
- Security: names in session files such as `__proto__` or `constructor` can no longer change the CLI's own objects or corrupt counts (#3056, #3115)
- Security: crafted session files can no longer keep the parser busy for minutes or use up its memory (#3057)
- Security (CWE-400): Visual Studio Copilot Chat session files are read with a 100 MB size limit and decoded with a limit on the number of messages and values, attached context included. A crafted file in a repository's `.vs` folder could use up the memory of the CLI; it is now skipped. Sessions are re-parsed once after the update
- Security (CWE-1236): the CSV export of `cost-by-repo` writes repository, folder, bucket and model names that start like a spreadsheet formula as plain text. Numbers are unchanged
- `cost-by-repo --csv -` writes only the CSV to stdout. The progress lines and the summary table were mixed into it
- Names and text read from repository files, session logs and GitHub (MCP servers, skills, session titles, models, paths, error messages) are printed without their control characters, so an escape sequence in them can no longer act on your terminal (for example write to the clipboard). `--json` output is unchanged
- Security (CWE-426): on Windows, running a command inside a repository could start a `git.exe`, `gh.exe` or other tool placed in that folder instead of the installed one. Every program the CLI starts is now looked up on `PATH` only
- `chart --json` and `all --json` attribute sessions older than the recent-analysis window (start of last month or 30 days) to their repository instead of **Unknown**, without the full usage analysis; `efficiency --json` daily data does the same
- `chart --json` and `all --json` are much faster on large histories. Copilot CLI sessions that live only in `session-store.db` are no longer re-parsed (and counted as recently active) whenever any other session writes to that database, each Claude transcript is parsed once instead of once per question, and usage analyses of recent sessions are kept between runs in `cli-analysis-cache.json`
- Antigravity sessions use the token counts and model that newer transcripts record instead of text estimates, count the subagent sessions an Antigravity session starts (their parent's messages are their interactions), and include Antigravity CLI sessions from `~/.gemini/antigravity-cli`; sessions are re-parsed once after the update
- `usage-analysis` counts a GitHub Copilot app project session (coordinator or child) only for the days inside each period, instead of its whole lifetime under the day it was last used, and adds a `copilotProjects` list (active days, tokens, cost, compactions, children, latest child)
- `usage-analysis --repeated-tasks` lists the GitHub Copilot app's current automations (`session_automations`) under scheduled tasks, with their project, last reply and the cost of the session they run in
- Copilot CLI sessions count their automatic context compactions (`session.compaction_complete`); sessions are re-parsed once after the update
- `usage-analysis` also counts a Claude Code session that started side sessions in the Claude desktop app (and those side sessions) only for the days inside each period, with a link from the coordinator to its latest side session; the links come from the desktop app's session metadata
- Claude Code sessions that span several days put each day's own tokens, models and turns on that day instead of spreading the session by each day's token share; sessions are re-parsed once after the update
- `usage`, `stats` and the chart data (and the desktop app's charts) give each day and period only the models used then, for sessions that date every call (Copilot CLI usage records, Claude Code), instead of the session's whole model mix scaled by the day's token share
- The desktop app's longer Recent Sessions look-backs (last 90 days) show project sessions (Copilot app and Claude Code) for that window only, with the project badge and latest-child link
- Copilot CLI sessions that span several days put their tokens, models and exact cost on the day they were used, read from their `session.usage_record` events, instead of spreading the session total by each day's number of turns. Each day keeps its own turn count. This affects `usage`, the chart data, the period totals and Copilot project slices. Sessions without usage records are split by turns as before; sessions are re-parsed once after the update
- `usage-analysis` also counts a Mistral Vibe desktop coordinator session (one that started other sessions) and the sessions it started per period, lists it in `copilotProjects` with `source: "mistralvibe"`, and counts Vibe context compactions on the day they happened (a compaction-only day adds no active day or Recent Sessions row); other Vibe sessions are unchanged. The desktop app's longer Recent Sessions look-backs (`calculateRecentSessionSummaries`) now count project sessions (Copilot app and Vibe) only for the days inside the look-back, with their badge and latest child, as `usage-analysis` does
- Sessions imported from the VS Code extension's cache keep the extension's per-day turns, models and exact cost, so Copilot project slices and period turn counts match the extension instead of splitting the session by token share
- Daily stats and period totals give each day its own models and exact cost for Copilot CLI sessions placed by their usage records, count days with turns but no tokens, and Copilot project slices keep a day's usage when it had no turn of its own
- Mistral Vibe desktop sessions count their cumulative `tokenUsage` instead of `contextUsage` (only the current context-window fill), so long sessions are no longer under-reported by up to two orders of magnitude in tokens and cost. Older Vibe versions without `tokenUsage` keep the previous reading; sessions are re-parsed once after the update
- `usage`, `stats` and the other commands label sessions started from the GitHub Copilot app as **Copilot App** instead of **Copilot CLI**, as the VS Code extension already did, including chat-only sessions kept in `session-store.db`

## [0.9.0] - 2026-12-12

### Bug Fixes
- Claude Code sub-agent transcripts now count toward token totals. They were dropped everywhere because they record no interactions of their own; they still do not count as extra sessions (#2851)
- Sessions from the GitHub Copilot app are labelled **Copilot App** everywhere, instead of "Copilot CLI (App)" (#2989)
- Copilot **Edit mode**, which Copilot no longer offers, is no longer shown or counted in `fluency` output (#2864)
- Mistral Large 4 uses its official rates ($0.70 input, $0.07 cached, $2.10 output per million tokens) (#2870)
- A Copilot CLI session whose event log is over 100 MB is no longer left out of every command. Such a log is still not loaded into memory; it is read as a stream for its exact usage records (and its number of turns), and the session is reported from those, the billing table or the OpenTelemetry export, whichever holds the most. Nothing is estimated for it, so a log this size with no exact usage anywhere is still skipped and listed under skipped session files. Other tools' session files over 100 MB are skipped as before.
- Copilot CLI token counts no longer shrink when one of Copilot's own records is incomplete. A session's exact usage is read from the billing table in `session-store.db`, the optional OpenTelemetry file export and the session's own event log (`session.usage_record` events from Copilot CLI 1.0.93 on, else the shutdown totals), and the fullest one is reported, for the token total and the per-model breakdown alike. Before, the first record that had anything was used, even when it held a fraction of the session.
- OpenCode: reading each database session's last activity no longer opens four database connections per session. All sessions' times are read in one pass per database version, which took a session walk over a real 350 MB `opencode.db` from about 22 seconds to under one
- Copilot CLI lines changed now include `apply_patch` edits, so `compare` and usage analysis no longer overstate Copilot CLI cost per 1K lines. The session cache is rebuilt once (#2815)
- `usage`, `usage-analysis`, `fluency` and `all` count "sessions in the last 30 days" the same way as the VS Code extension: by event days (not file modification time), only sessions with tokens and interactions, sub-agent transcripts folded into their parent, over 30 calendar dates including today (#2767)
- Fluency evidence: a session's duration now includes its last request, active time cannot exceed it, and averages cover only the sessions that recorded timing (#2776)
- `compare`: a harness that measures lines but changed none shows "No lines changed" (with a new `Lines` column) instead of "Not measured", and cost per 1K lines divides only the cost of sessions that recorded lines. `--json` rows carry `costPer1kLinesGap` (`not-measured` | `no-lines` | null) (#2810)

### Features
- New `query` command: cross-session full-text search over every session's message text, with snippets. Filter with `--editor`, `--repo`, `--since`, `--role` and `--limit`; `--json` for scripts, `--reindex` to rebuild the index (#2837)
- New `cost-by-repo` command: estimated cost per repository, with worktrees, scratch clones and remote spellings of one repository counted once. Export with `--json` or `--csv`, and fold repositories into your own named groups with `~/.ai-fluency/repo-groups.json` (`--groups`, `--group`) (#2852)
- New `backlog` command: turns insights into reviewable changes (skill scaffolds for repeated tasks, removing unused MCP servers and skills, promoting Copilot memories). `--apply <id>` prints the planned change, `--write` writes it inside the repository, and `--pr` commits it on a new branch and opens a pull request with `gh` (it never merges) (#2848, #2854)
- `serve`: `GET /events` now also pushes a `session` event (`{ changed, files, checked, lastParse }`) whenever a watched session file changes on disk between re-parses, so widgets can refresh live. The watcher re-stats the discovered files every `--watch-interval` ms (default 10000, `0` disables; new files are picked up by `POST /refresh`); `/health` and the SSE `hello` event report the watch state (#2809)
- `serve`: new `GET /events` Server-Sent Events stream — a `hello` event on connect and a `parse` event (`{ lastParse, files }`) pushed to every connected client whenever a (re-)parse finishes, so widgets can refresh live instead of polling. Same bearer-token header auth as every endpoint; no CORS headers, so use local tools that can set headers (`curl -N`, `fetch`, ...) rather than browser `EventSource` (#2809)
- `serve`: data endpoints now accept `?fields=a.b,c` (dot-separated paths into the payload, numeric segments index arrays) to return only the requested fields, e.g. `/usage?fields=today.tokens,today.estimatedCost`; unknown paths are ignored, an empty list gets `400` (#2809)
- New `serve` command: a localhost HTTP API (plain `node:http`, no new dependencies) that serves the same JSON payloads the `stats`/`usage`/`fluency`/`chart`/`usage-analysis` commands print, so external tools (Stream Deck buttons, widgets, CI steps, dashboards) can poll them instead of shelling out per call. Binds `127.0.0.1` by default (`--host` outside loopback is refused unless `--allow-remote`), requires a bearer token on every request (`--token`, or a random one printed once on start; `401` otherwise), sends no CORS headers, and is read-only over local data — endpoints `GET /health`, `/stats`, `/usage`, `/fluency`, `/environmental`, `/work-items`, `/chart`, `/usage-analysis`, `/sessions/recent?limit=N` and rate-limited `POST /refresh` (#2809). See [docs/features/LOCAL-API.md](../docs/features/LOCAL-API.md)
- New `compare` command: the Efficiency › Compare table per editor or per kind of harness (CLI / IDE / desktop app), as text or `--json`. Cost per turn and cost per 1K changed lines are shown together; a harness that does not record lines shows "Not measured" and is left out of the cost per line. Also per harness: one-shot rate, retries per edit turn, cache-read share, skill usage and the tool failure rate.
- `fluency`: scoring now follows the surface you work on. Interactions in the Copilot app, CLIs, Claude Code, Cursor and other agent-first tools, which have no `#`/`@` context references or slash commands, are scored on context levers (instructions files, skills or prompt files, MCP servers, sub-agent delegation, attachments), skills, plan mode, custom agents and autopilot, weighted by the share of your interactions spent there. Explicit references still count in full, so no score goes down. See [docs/FLUENCY-LEVELS.md](../docs/FLUENCY-LEVELS.md#surface-aware-scoring)

## [0.8.1] - 2026-11-26

### Bug Fixes
- `segment` no longer starts a full re-parse of every session file on each call once its cached value expires. Shell prompts and Copilot CLI or Claude Code statuslines that call it every few seconds from several terminals could stack up many parallel scans and keep the CPU busy (and drain a laptop battery) for hours. It now prints the last cached value immediately and refreshes it in a single background process at low CPU priority; a lock file naming that process stops other terminals from starting their own scan until it exits (#2762)

## [0.8.0] - 2026-11-26

### Features
- Mistral Vibe subsessions are now linked to the session that started them and count toward the multi-agent metrics, instead of showing up as unrelated standalone sessions (#2743)

### Bug Fixes
- Cursor: chats from newer Cursor builds (3.3x), which store their conversation headers in chunks, are counted again. Every new chat counted 0 interactions and was left out of the totals (#2735)
- Workspace folders with the Windows `\\?\` long-path prefix are no longer reported as separate workspaces (#2745)
- Windows: Claude Desktop Cowork sessions are found again on current Claude desktop installs, which moved their data from the app package's `LocalCache\Roaming\Claude` folder to `%LOCALAPPDATA%\Claude-Data\claude_<package>`. Every existing location is read, newest first, and a session present in two locations is counted once
- Claude Code sessions are now found when `CLAUDE_CONFIG_DIR` moves Claude Code's data out of `~/.claude`, and older transcript copies Claude Code sets aside (`<session>.orphaned-<timestamp>-<suffix>.jsonl`) are no longer counted as extra sessions (#2728)
- `skill-suggestions`: a Claude Code scheduled run that never finished (it stalled on an unanswered permission prompt, or the app cut it short) now counts as a failed run and toward the **failing** status. A run that is still going (active in the last hour) is not counted as failed.

### Performance
- `usage`, `environmental` and `segment` no longer parse sessions last active before the start of last month, so a first run (or one after the session cache was cleared) on a large history is much faster. A database-backed session (OpenCode, Kilo Code, Cursor, ...) is judged by its own last activity, so an old session in a database that was written to recently no longer shows up in today's, this month's or last month's numbers (#2755)

## [0.7.2] - 2026-11-24

### Features
- `skill-suggestions` lists every scheduled automation on this machine (Claude desktop scheduled tasks, Copilot app automations) with its status (healthy, stale after 30 days without a run, failing, disabled, ...), repository, schedule, last run and recent success, and each failed run's session with its tokens and cost; `--json` carries the same fields
- `skill-suggestions` recognizes runs of Claude Code scheduled tasks and GitHub Copilot automations (from `~/.copilot/data.db`), leaves them out of the suggestions and lists them under "Already on a schedule"; `--json` adds `scheduledTasks` (names only with `--include-prompts`). Claude Code's injected `<system-reminder>` text is ignored when comparing prompts
- `skill-suggestions` shows the editors each repeated task ran in and, for a task that recurs on a rhythm (about daily, weekly or every few days, on at least 3 different days), its cadence and how to automate it: Claude Code scheduled tasks, GitHub Copilot automations, or a scheduled job running the agent's CLI. `--json` carries `editors`, per-session `editor` and `recurrence` (none of them prompt text, so they are kept in the redacted output)
- On Windows the CLI also reads session files of Claude Code, Codex CLI, Copilot CLI and Mistral Vibe (including Agent of Empires sandbox stores under `~/.vibe/sandbox-v2/*/`) from WSL distros that are already running. A stopped distro is never read or started. Turn off with `--no-wsl` or `AI_ENGINEERING_FLUENCY_WSL=0`; `stats --verbose` and `diagnostics` list each running distro
- Mistral Vibe Desktop sessions are tracked and reported as their own editor (#2721)

### Bug Fixes
- Mistral Vibe sessions in the unified session store are discovered and included, and Mistral Large 4 usage is priced (#2576)
- Copilot app "auto" sessions routed by Copilot Fusion are attributed to Copilot Fusion (#2687)
- Diagnostic log lines from the shared session parsing code now go to stderr. A skipped oversized session file used to write `[processSessionFile] Skipping oversized file ...` to stdout ahead of the JSON, so `JSON.parse` of `--json` output failed, and with it the Visual Studio and JetBrains views that read `all --json` and `fluency --json`
- An OpenCode or Kilo Code database over 256 MiB (database plus WAL) is now read once per run instead of once per session query, so `all --json` no longer runs for many minutes on a large OpenCode store (#2710)
- The session cache (`cli-cache.json`) is now saved every 30 seconds during a run and when the CLI is stopped with Ctrl+C or `SIGTERM`, and is written atomically, so a run killed by a caller's timeout keeps its progress. It now holds up to 20,000 entries instead of 2,000, so large histories are no longer re-parsed on every run (#2710)
- OpenCode and Kilo Code databases are now read in place through a read-only SQLite connection where the runtime provides `node:sqlite`, instead of copying and parsing the whole file. There is no longer a 256 MiB limit, and sessions still pending in the database's WAL file are no longer missed on large stores. Runtimes without `node:sqlite` keep the previous reader (#2710)
- Sessions stored in a database (OpenCode, Crush) are now cached under each session's own last-activity time instead of the database file's modification time, so a write to one session no longer forces every other session in that database to be re-parsed on the next run. An OpenCode session's last activity now also counts its message and part writes, which OpenCode does not always record on the session itself, so these sessions are no longer dated too early or served stale from the cache (#2710)

## [0.7.1] - 2026-10-27

### Features
- `usage-analysis --json` (and the `usage` key of `all --json`, which Visual Studio and JetBrains render) is now built by the same shared payload builder as the VS Code extension's Usage Analysis view, so it carries the fields the view reads: `customizationMatrix`, `missedPotential`, `curationAnalysis`, evaluated `insights`, `correctionReport`, `memoryFilesAnalysis` and the display settings. The customization matrix rows are now sorted busiest workspace first, like the extension's. `all --json` computes the customization matrix and curation once for its `usage`, `fluency` and `curation` payloads (#2418)

## [0.7.0] - 2026-10-10

### Features
- **Programmatic use:** the package now works as a Node library. `require('@rajbos/ai-engineering-fluency/session')` (or `import`) gives you `analyzeSessionFile()` and `analyzeSessionFiles()`, which return per-session token usage per model, an estimated USD cost at provider and Copilot rates, and the exact GitHub Copilot billed amount (`copilotNanoAiu`, `copilotCredits`) when the session records it. Results are cached in memory by file path, modification time and size, so polling a running session is cheap. Unknown files resolve to `null` instead of throwing, nothing is written to the console, and the CLI's on-disk cache is left alone. It ships with TypeScript types. See [Programmatic use](https://github.com/rajbos/ai-engineering-fluency/blob/main/docs/cli/README.md#programmatic-use).
- New `skill-suggestions` command: finds tasks you keep prompting for by hand (similar first prompts across sessions) as candidates for a reusable skill or prompt file — the same report as the VS Code extension's Skill Suggestions section, built by the same shared code. `--json` leaves prompt text, prompt-derived keywords and session titles out unless `--include-prompts` is passed. `usage-analysis --json --repeated-tasks` adds the report to the usage-analysis payload (#2288)
- `memory-files --promote` names the suggested target file in its Markdown block and prints the checkout it analyzed to stderr; `--json` server output gains `repoRoot`, `promotionTarget` and `documentedMemories` (#2286)

### Bug Fixes
- The exact Copilot billed amount for a Copilot CLI session is the latest `session.usage_checkpoint` or `session.shutdown` value. `totalNanoAiu` is a running total for the whole session, so the previous sum over shutdowns counted resumed sessions more than once. Sessions that are still running now get the amount from their latest checkpoint.
- Resumed Copilot CLI sessions are no longer counted two or three times: `session.shutdown` model metrics are running totals for the whole session, so the latest shutdown now replaces earlier ones instead of being summed, and daily totals get each shutdown's increase. Older per-run logs still add up. Cache version bumped so existing entries are re-parsed
- The Customization category of `fluency` (and of `all --json`) now counts worktrees, scratch clones and case/WSL spellings of one repository as one workspace, with the same shared rules as the VS Code extension, instead of counting every folder separately, so its workspace counts match the extension's. The matrix behind it now carries the grouped workspace rows (display name, session count, merged `memberPaths`) instead of an empty list (#2290)

## [0.6.2] - 2026-10-02

### Bug Fixes
- Eclipse, Pi, Devin CLI and Hermes sessions are now labelled correctly, and relocated agent homes are honoured (#2238)
- Copilot Chat debug logs are now found on macOS and Linux (#2237)

### Changed
- The npm package page now has user-facing documentation instead of build notes, and the [CLI reference](https://github.com/rajbos/ai-engineering-fluency/blob/main/docs/cli/README.md) covers every command and option, the environment variables that change where sessions are found, the cache files, every supported data source (with which record actual token counts), troubleshooting and privacy. The stated Node.js requirement is corrected to 22.14 or later.
- `--help` now shows the installed command name, `ai-engineering-fluency`, instead of `copilot-token-tracker`.

## [0.6.1] - 2026-09-28

### Changed
- **`environmental` estimates are now based on published research, and for most people they are much lower.** CO₂ and water used to be flat guesses with no source (0.2 g CO₂e and 0.3 L of water per 1,000 tokens). They are now derived from Jegham et al., *How Hungry is AI?* ([arXiv:2505.09598](https://arxiv.org/abs/2505.09598)) via [neuland/tokendashboard-backend](https://github.com/neuland/tokendashboard-backend/blob/main/docs/co2-methodology.md): tokens are weighted by type (output fully, fresh input 1/20, cache reads almost nothing), each model is scaled from Claude Sonnet by its output-token price, and water uses the paper's cooling-plus-generation formula. Expect sharply lower figures for cache-heavy agent use (one real 30-day history: CO₂ about 38× lower, water about 3,000× lower) and smaller changes for sessions without a per-model breakdown. **Some usage can come out higher than before:** output-heavy work on large models counts up to 1,400 g CO₂e per million output tokens for Opus (2,800 g for Fable), against the old flat 200 g per million tokens. The command's methodology header now prints the reference values and weights used.

### Features
- `memory-files --server` also fetches the repository's server-side Copilot memories (the per-repository store GitHub keeps for the coding agent; needs network and the GitHub CLI), with `--repo`, `--limit`, and `--promote` to print promotion candidates as a Markdown block for `AGENTS.md` (#2134)

### Bug Fixes
- Mistral Vibe sessions no longer overstate cost: cached input tokens are priced separately, and `glm-5-2` / `devstral-2` usage is no longer counted as free (#2152)
- Recognise Visual Studio Copilot sessions stored in Visual Studio's AppData folder (chats started without a solution open) (#2139)

## [0.6.0] - 2026-09-18

### Features
- Group models from user-configured custom endpoints (BYOK) under their own provider group (e.g. `Mistral (Custom)`) in the provider cost chart data
- Add `--json` flag to `segment` command, so oh-my-posh/prompt hooks can get structured per-period token data from the fast, cached `segment` path instead of the uncached `usage --json` command
- New `memory-files` command reporting on the GitHub Copilot agent memory files on this machine: counts, staleness and size (`--stale-days`, `--large-kb`, `--json`) (#2094)
- Track Kilo Code sessions
- Apply the Copilot Auto routing discount to eligible cost estimates
- Classify sessions into task categories in the shared stats

### Bug Fixes
- Fix `posh-hook.ps1` reference hook blocking shell startup for 45-80+ seconds by calling `usage --json` synchronously; it now reads from a cache file and refreshes in a detached background process
- Claude Code sessions are no longer misclassified as CLI in interaction modes
- Discover Claude Desktop sessions in the renamed `claude-code-sessions` directory
- Recognise Copilot App's `<repo>.worktrees` worktree layout when attributing sessions to repositories (#1827)
- Recognise MCP tools by family and action, so the same tool no longer shows up as several unknown tools (#1771)

### Security
- Bound untrusted session-file reads and guard JSON merges against prototype pollution across all session parsers (#1767, #1772)

### Performance
- Faster Copilot CLI session discovery

## [0.5.0] - 2026-07-27

### Features
- Track Hermes Agent sessions (#1729)
- Sub-agent and delegation usage now counts in fluency scoring and hints (#1747)

### Bug Fixes
- Input tokens no longer exceed total tokens in period stats (#1743)
- Sessions in a git worktree are attributed to the repository, not the worktree name

## [0.4.0] - 2026-07-21

### Features
- Track OpenAI Codex CLI and Cline (VS Code extension) sessions (#1644)
- Distinguish Copilot desktop app sessions from terminal Copilot CLI sessions
- Report net (active) session duration, keeping wall-clock time available

### Bug Fixes
- Per-model usage now reconciles to the actual token total for event-based sessions without debug logs

## [0.3.0] - 2026-07-17

### Features
- Exact Copilot CLI token counts, read from its OpenTelemetry export and the authoritative `session-store.db` billing data instead of estimates (#1637)
- Track Devin and Devin CLI sessions
- Stats APIs include per-editor model usage and today's sessions
- Long-context pricing for models that charge more above a context threshold

### Bug Fixes
- Attribute Claude Code CLI sessions separately from the Claude Code VS Code extension, and Claude Desktop separately from Claude Code (#1593)
- Claude Code: attribute multi-day sessions by day, include sub-agent transcripts, and de-duplicate their messages
- Price Claude 1-hour cache-write tokens at their own rate (#1589)
- Per-model token breakdowns reconcile to debug-log totals (#1636)
- Non-Copilot sessions no longer inflate estimated GitHub Copilot spend

### Performance
- Bulk-load Copilot CLI session metadata instead of querying per session

## [0.2.13] - 2026-07-08

### Features
- Track Kiro IDE and Kiro CLI as separate editors

### Maintenance
- Session parsing and cost logic shared with the VS Code extension moved into the repository's top-level `src/` folder, with a contract test guarding the CLI's use of it

## [0.2.12] - 2026-07-06

### Features
- `curation` uses active session duration, excluding idle gaps between turns

## [0.2.11] - 2026-06-25

### Features
- New `curation` command comparing the MCP servers and skills you have available against the ones you actually use (`--window`, `--json`) (#1410)

### Bug Fixes
- Fix update sync-host-views skill paths after CopilotTokenTracker rename (#1398)

### Maintenance
- Added unit tests for error handling and CLI utilities (#1375)
- Bumped `@types/node` to 26.0.0
- Bumped `esbuild` to 0.28.1

## [0.2.10] - 2026-06-09

### Bug Fixes
- Fix modelSwitching cost model array initialization

## [0.2.9] - 2026-06-07

### Features
- Add this-month token count to segment output and statusline (#1350)

## [0.2.3] - 2026-05-22

### Features & Improvements
- Added oh-my-posh segment command and Copilot CLI statusline support (#876)
- Removed cost estimate row and renamed TBB to UBB for clearer billing terminology (#847)
- Added billion (B) tier to token display formatters for very large token counts (#899)

### Bug Fixes
- Reduced OMP segment cache TTL from 15 min to 5 min for fresher status-bar data (#936)

### Maintenance
- Extracted CLI helpers into focused modules: progress.ts (ProgressTracker), formatting.ts, commandUtils.ts, and analysis.ts (#1016, #1026, #1027, #1028)
- Replaced synchronous fs calls with async alternatives in CLI helpers
- Extracted CachePolicy strategy from cacheManager and cliCache
- Extracted WorkspacePathResolver for safe file:// URI handling (#965)
- Extracted buildAdapterRegistry factory to eliminate adapter duplication (#959)
- Extracted withErrorRecovery helper to replace silent catch blocks
- Replaced any type casts with proper types throughout CLI helpers
- Centralised ecosystem adapter data-access instantiation
- Added null checks and input validation to output formatting functions
- Bumped @types/node dependencies

## [0.2.2] - 2026-05-13

### Maintenance
- Internal refactoring: extract cache invalidation policy and error-handling wrapper

## [0.2.0] - 2026-05-11

### Maintenance
- Internal refactoring and dependency updates

## [0.1.3] - 2026-05-10

### Features & Improvements
- Added oh-my-posh segment command and Copilot CLI statusline support (#876)

## [0.1.2] - 2026-05-09

### Features & Improvements
- Removed cost estimate row and renamed TBB to UBB (#847)

## [0.1.1] - 2026-05-09

### Features & Improvements
- Added --json output option to the stats command (#818)

### Maintenance
- Bumped @types/node from 25.6.0 to 25.6.2

## [0.1.0] - 2026-05-04

### Features & Improvements
- Added Gemini CLI support as a trackable ecosystem
- Added JetBrains adapter to CLI ecosystem registry
- Added Mistral Vibe session support
- Added weekly/monthly chart periods and fixed usage analysis routing
- Added GitHub Copilot AI-Credit pricing alongside provider pricing
- Added dedicated CLI interaction mode in Usage Analysis (#659)
- Added macOS path support for Claude Desktop Cowork sessions (#714)
- Improved fluency spiderweb chart for Claude-only users
- Renamed cost labels: (API) to (est.) and (Copilot) to (TBB) with explainer tooltips
- Display CO2 in kg when >= 1000g for readability

### Bug Fixes
- Fixed: align token counting with VS Code extension
- Fixed: use actual tokens for all periods; increased session timeout to 120s
- Fixed: prefer actualTokens from session.shutdown over estimates
- Fixed: use UTC date boundaries for period attribution
- Fixed: extract per-model usage from session.shutdown events
- Fixed: populate estimated cost data in chart view for all periods

### Maintenance
- Migrated to IEcosystemAdapter registry pattern for improved extensibility
- Bumped cache version to 3 to reflect SessionData shape changes
