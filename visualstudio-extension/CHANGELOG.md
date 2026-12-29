# Change Log

All notable changes to the Visual Studio extension will be documented in this file.

## [Unreleased]

## [1.6.0] - 2026-12-29

### ✨ Features & Improvements
- GitHub Copilot cost this month includes usage GitHub counted outside this machine (other devices, web chat, code review, cloud agent), when the VS Code extension or the CLI's `credit-ledger` command stored a quota reading this month
- **Diagnostics** view is now available: the diagnostic report (copy to clipboard, open a GitHub issue), the session folders that were searched and cache details. Tabs and buttons that depend on VS Code settings, GitHub sign-in or per-session data are hidden
- **Usage Analysis** now shows the **Insights**, **Recent Sessions** (today, last 7 days, last 30 days, current month) and **Workspace Health** tabs (customization files per workspace and tool curation). Insights are read-only tips: marking one done, snoozing or dismissing it is not available. Repository PRs, Cloud Agent, Missed Potential and Repository Hygiene remain VS Code only
- Tool curation reads the open solution's MCP configuration and skills: the bundled CLI now runs in the solution folder
- **Chart → By Repository** now shows real repositories: chats started in a solution or folder are attributed to that folder's git repository instead of "Unknown" (chats started without a solution open stay "Unknown")
- New **Efficiency** view: cost and behavior trends per week, model and editor, month-vs-month comparison and cost attribution. The Efficiency button in the toolbar, which did nothing before, now opens it
- New "Work" view — recent agent sessions grouped into work items (pull request, issue or branch) across editors, with status, evidence tags, editors, sessions, tokens and last activity per item. Reached from the new "Work" button in the navigation row of every view; a "Details" button in its header leads back
- Updated shared webview bundles: friendly model names and a **Model / Family** toggle in Chart → By Model, and a Cost by Task Category table in Usage Analysis → Activity
- Updated bundled CLI: much faster on large histories, and the data folder is now `~/.ai-engineering-fluency`. Settings and caches are copied over on first use, and that first run parses your session files again, which can take several minutes on a long history

### 🐛 Bug Fixes
- Very large session histories now load: the first run of the bundled CLI gets 10 minutes (was 3), a run that times out is retried once and continues from the CLI's cache, and the tool window says it is still loading
- Details view now shows everything the bundled CLI reports: cache-read tokens, cost per billing group, the provider filter on the editor and model lists and sub-agent sessions were being dropped on the way to the view
- Fluency Score share buttons (LinkedIn, Bluesky, Mastodon) and the copy-summary buttons work again: the share card image is copied to the clipboard and the platform's compose page opens
- Sessions that span several days put their tokens and cost on the day they were used, GitHub Copilot app project sessions count only for the days inside each period, and Mistral Vibe desktop and Antigravity token counts are corrected
- Security: programs are started only from `PATH`, folders named in session logs no longer make the CLI contact a network share, crafted Visual Studio session files are skipped, and every view runs under a nonce-based Content Security Policy

## [1.5.0] - 2026-12-12

### ✨ Features & Improvements
- Updated webview bundles with the latest shared-view changes: official editor logos instead of emoji, sessions from the GitHub Copilot app labelled **Copilot App**, one "sessions in the last 30 days" number in every view, a vendor filter with brand badges on the model leaderboard, Fluency Score that follows the surface you work on (Copilot app, CLIs and other agent-first tools are no longer scored on `#` references and slash commands), and an About group in Diagnostics
- Updated bundled CLI: Claude Code sub-agent tokens are counted, Copilot CLI token counts no longer shrink when one of Copilot's records is incomplete, Copilot CLI `apply_patch` edits count as lines changed, and lines changed are now measured for Claude Code, Mistral Vibe, OpenCode and Kilo Code

### 🐛 Bug Fixes
- Removed Copilot **Edit mode**, which Copilot no longer offers, from every view and metric

## [1.4.4] - 2026-11-25

### ✨ Features & Improvements
- Updated webview bundles with the latest shared-view changes: AI Readiness shows every stage and its checks per repository, the chart can be filtered by editor, Fluency Score has a single Share section (score or toolbox, with PNG export), Efficiency uses one period picker, and the former Diagnostics Research tabs now live in Usage Analysis and Efficiency
- Updated bundled CLI: Mistral Vibe (including Vibe Desktop) sessions are tracked, Copilot Fusion sessions are attributed correctly, and large OpenCode and Kilo Code stores are read much faster

### 🐛 Bug Fixes
- Views that read the bundled CLI's JSON output no longer fail when a session file is skipped as oversized: the CLI now writes that diagnostic to stderr instead of ahead of the JSON

### 🔧 Maintenance
- Marketplace publishing now uses Trusted Publishing (GitHub OIDC) instead of a personal access token

## [1.4.3] - 2026-10-27

### ✨ Features & Improvements
- Updated webview bundles with the latest shared-view changes: sortable, paged tables in every view, per-tool reliability and latency in Usage Analysis, a One model, two harnesses comparison in Efficiency, and a View index in What's New
- Updated bundled CLI: resumed Copilot CLI sessions are no longer double counted and worktrees are grouped into one workspace

## [1.4.2] - 2026-10-02

### ✨ Features & Improvements
- Updated webview bundles with the latest shared-view changes: grouped Usage Analysis tabs, official editor logos in the Chart view, and more accurate exact-cost totals from debug logs
- The Environmental view's methodology links now open in your browser

## [1.4.1] - 2026-09-21

### ✨ Features & Improvements
- Updated webview bundles with latest shared-view changes: removed the dead Mistral Cloud tab and fixed Mistral Vibe cost attribution in the Diagnostics view, surfaced Copilot's server-side repository memories in the Usage view, and picked up additional friendly tool-name mappings

## [1.4.0] - 2026-09-18

### ✨ Features & Improvements
- New "Scoring Guide" view — the full fluency rubric: all four stages for each of the six categories, with the explicit thresholds required to reach each stage and the next steps to get there. Reached from the "📊 How is my score calculated?" button on the Fluency Score view, which was previously hidden in Visual Studio because the view did not exist here

## [1.0.5] - 2026-04-11

### ✨ Features & Improvements
- Add thinking effort (reasoning effort) tracking — shows actual vs estimated tokens for Claude models using extended thinking
- Display 'xhigh' reasoning effort as 'Extra High' in the UI
- GitHub authentication support — sign in with your GitHub account to view Copilot Cloud Agent and Review Agent usage
- Add Claude Desktop Cowork session support
- Show actual tokens in log viewer header for CLI sessions
- Fix: track token usage from sub-agent calls in Copilot agent mode
- Fix: wrap long MCP tool names in session viewer
- Add per-tool suppression for unknown tool name notifications
- Add friendly display names for 14 additional tools
- Security fix: sanitize user-provided values in Repository PRs panel

## [1.0.4] - 2026-04-08

### ✨ Features & Improvements
- Updated webview bundles with latest features from VS Code extension (v0.0.27)
- Add AI Engineering Fluency icon to the extension

## [1.0.3] - 2026-03-31

### ✨ Features & Improvements
- Updated webview bundles with latest features from VS Code extension (v0.0.26)
- Performance: batch all CLI calls into a single `all --json` invocation for faster panel loading
- Add support for Claude Code sessions

## [1.0.2] - 2026-03-28

### ✨ Features & Improvements
- Load all webview panels with a single CLI call instead of one per view (performance improvement)

## [1.0.1] - 2026-03-26

### 🎉 Initial Release
- First release of the **AI Engineering Fluency** extension for Visual Studio 2022
- Tracks GitHub Copilot token usage directly inside Visual Studio
- WebView2-powered panels: Details, Chart, Usage Analysis, and Diagnostics
- Shows today's and last-30-days token usage with per-model breakdowns
- Detailed session log viewer for individual Copilot Chat interactions
- Supports Visual Studio 2022 Community, Professional, and Enterprise
