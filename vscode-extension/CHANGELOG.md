# Change Log

All notable changes to the VS Code extension will be documented in this file.

## [Unreleased]

### Features
- The status bar, its tooltip, Details, Environmental Impact, the budgets and the Chart now include the usage of your other machines and containers, if you chose a private usage repository in Diagnostics → **Environments**. Each session is counted once, and Details and the tooltip show how much ran elsewhere. For this, VS Code checks that repository in the background, at most every 15 minutes. Click **Count only this machine** in that tab or set `aiEngineeringFluency.usageSync.includeInTotals` to `false` to keep the old totals
- Diagnostics → **Environments** shows when each environment last uploaded, so you notice a container whose sync stopped, and the totals per repository
- Diagnostics → **Environments** shows what your environments did: lines changed and tool calls for each, usage per kind of task, and the most used tools. The Chart's views by task and by lines of code include your other environments too. Each environment has to sync with this version first
- Usage Analysis → Coaching → Insights: insights that ask you to change something now link to a Tech Hub (tech.hub.ms) page about it, for example how to use fewer tokens when your chats run long
- Fluency Score has a **Keep learning on Tech Hub** section, and the Stage 4 tips in the scoring guide now link to what to look at next
- Usage Analysis → Workspace → Worktrees has an **Old Worktrees** card that deletes every worktree nobody worked in for 1 week (or 2 weeks, 30 or 90 days) in one go, pushed or not. You choose whether worktrees with uncommitted files go too. Worktrees with an open or recent Claude Code or Copilot session are kept, and so are commits that are on no branch or remote
- The cost now says when it is incomplete. When a model has no known price, or the log does not say which model was used, its tokens add $0 to the estimate. Details and the status bar tooltip show how many tokens that is, once it is at least 1% of a period, and Diagnostics → Pricing Check says **No known price** or **Model not recorded** instead of $0.00. Copilot usage with an exact charge is not affected

### Fixed
- Sessions you run in VS Code with the **Copilot** harness are now labelled **VS Code** instead of **Copilot CLI**. VS Code keeps them in the Copilot CLI's folder, and they replace the Local harness that VS Code removes in February 2027. Their tokens and cost don't change. VS Code Insiders sessions get the same label, because VS Code marks both the same way
- The worktree cleanup no longer fails with "Could not safely locate the main repository" for worktrees inside their own repository, such as `.claude/worktrees/<name>`, and no longer stops at a lock left behind by a Claude agent that is not running anymore
- A worktree on a detached HEAD whose commits are on no branch or remote no longer counts as pushed, so **Clean Up** can't delete those commits
- A view left open while the extension restarted or updated (for example Diagnostics → Environments still saying "Last checked" yesterday) now shows a warning that it lost its connection to the extension, so you know to close and reopen it instead of trusting stale numbers
- Diagnostics → Pricing Check no longer says it shows the cost the dashboard uses: it prices everything at API rates, while the dashboard uses Copilot rates or exact charges for Copilot

### Changed
- Uploads to your private usage repository also have the kind of task, the lines of code added and removed, and how often each tool was called. Only the tool's name is uploaded, never what it was called with. The name of an MCP tool contains its server's name. Slash commands are left out
- Uploads to your private usage repository also have the reasoning tokens and the one-hour cache writes, which cost more. The first upload after this update sends months whose session logs still exist once more
- Cursor is now shown as **Grok Build** (Cursor was renamed). Existing Cursor data and paths are still read, and `~/.grok` paths are recognised. The on-disk session format of the new Grok Build CLI is not verified yet, so only the Cursor desktop store is parsed
- Fluency tips link to newer Tech Hub videos, and VS Code documentation links go to the current pages. Tech Hub links carry a tag that says they came from this extension and from which screen, nothing about you or your usage

### Removed
- The three weekly digest settings (`aiEngineeringFluency.digest.webhookUrl`, `digest.dayOfWeek` and `digest.includeAnomalies`). They said a weekly summary would be posted to your webhook, but the extension never sent one. If you filled in a webhook URL, delete it from your `settings.json`. The sharing server's weekly team digest is not affected

## [0.23.0] - 2026-12-29

### Features
- Diagnostics → **Environments**: usage of your other machines and containers next to this one, from a private GitHub repository you own. It shows the last 30 days: totals per environment, and the sessions that ran elsewhere with the name of their environment. Until you choose that repository, the tab explains the setup and has a **Choose repository…** button that lists your private repositories and saves the choice in your user settings (`aiEngineeringFluency.usageSync.repository`). GitHub is not contacted before that. It uses VS Code's GitHub sign-in, and shows the last fetched usage when you are offline
- Diagnostics → **Environments** can also upload this machine's usage to that repository in the background, at most every 15 minutes, without the CLI. Off by default and separate from choosing the repository: click **Upload this machine's usage** or set `aiEngineeringFluency.usageSync.upload`. It uploads the same as the CLI's `sync`: numbers, models, editor and repository names, and Claude Code session titles, never prompts or file paths. `aiEngineeringFluency.usageSync.uploadTitles` leaves the titles out. The extension and the CLI on one machine share one environment and take turns
- GitHub Copilot cost this month now includes the usage only GitHub's quota API sees: other devices, web chat, code review and other agents. The Details "Cost by Provider" card, the status bar, its tooltip and the budgets use the total GitHub counted, and the card says how much of it is not in local sessions. Without a GitHub sign-in or a metered quota the figure stays what this machine tracked. The extension stores its latest quota reading in `~/.ai-engineering-fluency/copilot-quota.json` so the desktop app and the CLI can show the same cost
- Usage Analysis → AI Readiness lists the repositories as a table with columns for sessions in the last 30 days, confirmed stage, stage ladder, gaps for the next stage, unchecked controls and anti-patterns. The repository with the most sessions is first, and each row still opens to its full checklist
- Usage Analysis → GitHub → Billing has a **Daily gap ledger**: the CLI's `credit-ledger` history for this month, with a switch to the previous month. Per day it shows the quota increase, what this machine's sessions used, the gap, how much of it GitHub reported for Copilot code review, other agent sessions and AI security scans, and what is left unexplained; per repository the PRs, reviews, other AI runs and reported credits. Without a ledger it shows the command that starts one. The extension only reads the ledger
- The extension now collects the gap ledger itself, once a day while VS Code runs: it takes the day's Copilot quota reading and reads the GitHub activity since the last one, so a day the editor was closed is filled in on the next. By default it only runs once a ledger exists (after the CLI's `credit-ledger` ran once); set `aiEngineeringFluency.creditLedger.dailyCollection` to `on` to start one, or `off` to leave the ledger to the CLI. It uses your GitHub sign-in for the quota and the GitHub CLI's token for repository activity (without it, only public repositories are read), and never prompts. A run makes a few hundred GitHub API calls
- Usage Analysis → Coaching → Insights: a new **Copilot projects** section lists each GitHub Copilot app project with its active days, turns, tokens, cost, automatic context compactions, context fill, number of child sessions, what the children cost, and a link to the child session you worked on last
- Usage Analysis → Insights → **Scheduled automations** now lists the GitHub Copilot app's current automations (the scheduled prompts a project runs in one long-lived session), with their owning project, schedule, last run and its reply, and what the session they run in has cost so far, with a button to open it
- Chart → **By Model** has a new **Model / Family** toggle. **Family** puts every release of a model line in one series (for example Claude Opus 4.6 and 4.7 together as **Claude Opus**, Gemini 2.5 Pro and 3.1 Pro as **Gemini Pro**) for tokens, cost and sessions. The toggle is also in the Copilot app canvas and every host that shows the chart
- Usage Analysis → Workspace Health has a new **Copilot Dreaming** section. Click **Check my Dreaming**, **Check this repository** or **Check all my repositories** to see your Copilot Dreaming runs: each repository gets a one-line status, worst first (for example "All 8 runs since Nov 28 failed" with the reason), its run types, last run, cadence, memory changes and the pull requests Dreaming opened. Access problems become actions, such as a link to authorize SSO for an organization, and the same failure reason across repositories is shown once. Nothing is checked until you click; the repository buttons ask once for GitHub's `repo` permission. The last result is kept per account with a **Check now** button
- New diagnostics command **AI Engineering Fluency: Probe Copilot Dreaming API (Diagnostics)**: checks, read-only, whether your VS Code GitHub sign-in can read your Copilot Dreaming runs and Copilot Memory settings, and opens the result as a Markdown report. It is a first step towards showing Dreaming in the extension. When the repository runs return 422, or a private repository is not found, with the extension's `read:user` sign-in, it offers one retry with GitHub's `repo` permission, which VS Code asks you to approve
- Wrapped keeps showing the year that ended (all of 2026) until December 1, instead of switching to the new year on February 1. The **Wrapped** button is in the navigation row in December and January; the command `AI Engineering Fluency: Show Wrapped (Your Year in Review)` works all year

### Bug Fixes
- Diagnostics lists a session folder that several tools share (such as Claude Code and Claude Desktop) once per tool with its own count, and Details → Usage by Editor links to it (#3304)
- GitHub Copilot connector tools show a readable name without the ID in their tool name (#3318)
- Skill Suggestions leave out sessions that another session or agent started (#3187)
- Usage Analysis → GitHub → Billing shows the coverage analysis as a table, with cost and AI Credits in their own columns (#3223)
- Team Server: usage from a dev container or a second computer no longer overwrites your other machines' usage. The machine ID sent to the Team Server is now a hash of the computer's hostname, the same for the extension and the desktop app. Needs an updated Team Server too
- Team Server: Copilot CLI, Claude Code and other CLI sessions are uploaded under their git repository instead of one shared "copilot-cli" or "unknown" workspace, so the same repository matches across clones, worktrees and containers. Azure Storage sync is unchanged
- Security (CWE-94): session titles, file paths, automation names, account and provider names are shown as plain text in the status bar tooltips. Links, images or formatting in them were rendered before, and a link could run a VS Code command when clicked. The tooltips no longer allow command links at all
- Security (CWE-94): names, file paths, prompts and error messages in VS Code notifications are shown as plain text. Text written as a link in them, such as in the name of a failing scheduled automation, became a clickable link before, and it could run a VS Code command when clicked
- Security (CWE-400): Visual Studio Copilot Chat session files are read with a 100 MB size limit and decoded with a limit on the number of messages and values, attached context included. A crafted file in a repository's `.vs` folder could use up the memory of the extension host; it is now skipped. **Open raw file** shows binary attachments in these sessions as a size and a short preview, and stops at 20 million characters. Sessions are re-parsed once after the update
- Security (CWE-426): on Windows, a `git.exe` or other tool placed inside a repository could run instead of the installed one when the extension ran git in that folder. Every program the extension starts is now looked up on `PATH` only
- Security (CWE-73): a folder recorded in a session log can no longer make the extension contact a network share on Windows. The worktree scans, GitHub repository discovery, repository hygiene analysis and the customization and skill file lookups now skip network paths, links to them, and folders whose `.git` points to one; a local repository inside such a folder still works. The hygiene analysis applies this to the open workspace too, so a workspace opened from `\\server\share` can no longer be analysed. WSL folders still work; a worktree scan root given as `\\server\share` is reported as skipped
- Wrapped: the buttons on the last slide stay where they are when a video or PDF export starts, ends or is cancelled. They used to jump, so a click at that moment could miss
- Security (CWE-73): on Windows, a network folder (or a link to one) listed in a `.code-workspace` file or in VS Code's stored workspace data is no longer contacted while sessions are matched to their workspace or scanned for customization files. Local folders, mapped drives and WSL folders work as before
- Usage Analysis → GitHub (Repository PRs, Cloud Agent, Billing) shows a warning bar when the extension is not signed in to GitHub, or is signed in but GitHub lookups fail (timeouts, connection errors, 401/403), with a button to Diagnostics → Settings → GitHub Auth and a dismiss button that holds until the state changes. After signing in, the open GitHub tabs reload. The Billing tab asks you to sign in only when you are signed out; otherwise it says the data could not be loaded or is not there yet
- Diagnostics → Settings → GitHub Auth shows a GitHub session the extension already found as **Authenticated** right away, instead of **Not Authenticated** until you clicked Authenticate, and switches to **Not Authenticated** as soon as you sign out from VS Code's Accounts menu. A Repository PRs or Cloud Agent refresh that is running when you sign out stops instead of letting every remaining request time out
- Repository PRs and Cloud Agent no longer flip to "GitHub authentication required" while a refresh with your session is running, and Billing no longer asks you to sign in with the account the extension is already signed in with
- Wrapped and the insights that name a model (high-cost models, edit retries, long-context pricing) show its friendly name (for example **Claude Opus 4.6**) instead of its raw ID, and count two spellings of one model once
- Chart → **By Model** shows each model's friendly name (for example **Claude Opus 4.6**) instead of its raw ID (`claude-opus-4.6`), and model IDs that are spelled two ways (`claude-sonnet-4.6` and `claude-sonnet-4-6`) are one series instead of two
- Recent Sessions and the Usage Analysis period totals count a GitHub Copilot app project session (the long-running coordinator and its child sessions) only for the days inside the selected period, instead of its whole lifetime under the day it was last used. These rows get a **Project** badge, a **Latest:** link to the most recent child session, a **Project** filter, and show active days instead of a weeks-long duration. Other sessions are unchanged
- Copilot CLI and Copilot app sessions now count their automatic context compactions (`session.compaction_complete`). Only the older message truncations were counted before, so the compaction figures in Usage Analysis were far too low. Sessions are re-parsed once after the update
- The session viewer lists child sessions newest first, marks the latest one, and says how many days a project session was actually used next to its wall time
- Claude Code sessions started from the Claude desktop app get the same project handling: a session that starts linked side sessions is a **Claude Code project** coordinator and the side sessions are its children. Recent Sessions and the period totals count them only for the days inside the selected period, coordinator rows link to the latest side session, and the session viewer shows the parent and the side sessions newest first. Links are read from the desktop app's session metadata; other Claude Code sessions are unchanged
- Claude Code sessions that span several days put each day's own tokens, models and turns on that day, read from the time of every assistant call and every message you typed. Before, the session's total was spread by each day's share of tokens, which also split the turns and mixed both days' models into each day. Sessions are re-parsed once after the update
- Copilot CLI and Copilot app sessions that span several days put their tokens, models and exact cost on the day they were used, read from the session's per-call usage records. Before, a session's total was spread over its days by number of turns, so one 9M-token turn yesterday and one 1M-token turn today showed as 5M on each day. This affects the daily chart, the period totals and the Copilot project figures. Sessions without usage records (older Copilot CLI versions) are split by turns as before. Sessions are re-parsed once after the update
- Mistral Vibe desktop sessions that start other sessions (coordinators) get the same treatment as Copilot app projects: the coordinator and the sessions it started are counted only for the days inside each period, carry the **Project** badge and **Latest:** link, are listed in the projects section with a **Mistral Vibe** tag, and show their started sessions newest first in the session viewer. Turns and compactions are counted on the day they happened, so a prompt answered after midnight stays one turn. A day with only a compaction adds no active day and no Recent Sessions row. A started session shows its coordinator as parent even when opened on its own, and a prompt without a timestamp still counts as a turn. Vibe sessions in running WSL distros are included. Other Vibe sessions are unchanged. Vibe sessions also count their automatic context compactions, shown as **Mistral Vibe** (not Copilot CLI) in the compaction totals. The projects subtotal counts a coordinator started by another coordinator once. Sessions are re-parsed once after the update
- Copilot project sessions keep a day's tokens and cost in the period totals even when that day had no turn of its own (a prompt sent before midnight whose calls ran past it). Sessions placed by their usage records also keep their exact cost and turns when no message has a timestamp, and split each model's cache tokens by the days they were used
- Mistral Vibe desktop sessions report their full token usage and cost. Tokens were read from the session's `contextUsage`, which is only how full the context window is right now, so long sessions showed a few hundred thousand tokens instead of tens of millions. They now use the cumulative `tokenUsage`; older Vibe versions that do not write it keep the previous reading. Sessions are re-parsed once after the update
- Antigravity sessions report their real token counts and model, which newer Antigravity transcripts now record (older transcripts are still estimated from text). Subagent sessions that an Antigravity session starts are counted, titled with their role, and no longer show zero interactions. Sessions from the Antigravity CLI (`~/.gemini/antigravity-cli`) are picked up too. Reasoning-effort model variants such as `gemini-helium-high` are priced as their base model and shown as **Gemini Helium (High)**. Sessions are re-parsed once after the update
- In the log viewer, an Antigravity session's **Tokens per turn** card adds the estimates of turns without recorded usage, instead of averaging only the recorded turns over all turns, and says *estimated* when any turn is estimated

## [0.22.3] - 2026-12-18

### Changed
- Cost estimates and token counts for the **Kimi K3.1 Pro** model, plus refreshed pricing for other models (#3143)
- More tools show a friendly name instead of their raw tool ID in Usage Analysis and the session views (#3147, #3151)

## [0.22.2] - 2026-12-15

### Changed
- Requires VS Code 1.144 or newer (#3084)

### Features
- Wrapped: a new **Save PDF** button on the last slide saves the story as a PDF, one page per slide, ready to add to a LinkedIn post as a document. It shows the same slides as the video and leaves out the same names (repositories, skills and MCP servers)
- Wrapped: the story now closes with up to three **What to do differently** slides, picked from your own sessions: sessions whose prompt cache expired between two requests (and what re-sending them cost), corrections you keep giving and the repository most of them happened in, requests you keep typing, edits that took a second pass, a tool that keeps failing, or prompts that stayed in ask mode. Each slide shows the figures behind it, one thing to try, and, when the last 30 days show the pattern too, a button that opens the matching dashboard (Prompt Cache, Corrections, Skill Suggestions, Model Leaderboard, Tool reliability, Interaction Modes). These slides are left out of the saved image, the video and the copied summary
- Team Server: new **Set Team Server Upload Token** and **Clear Team Server Upload Token** commands. Paste the upload token you created on your team server's dashboard; it is kept in VS Code's secret storage and used for uploads instead of your GitHub sign-in. Team servers no longer accept GitHub sign-in tokens by default, and the output channel now says so when an upload is refused for that reason
- Usage Analysis → Activity: a new **Cost by Task Category** card shows what each kind of work (Coding, Debugging, Delegation, …) cost today, over the last 30 days, this month or last month, next to its share of the tokens and its cost per session. A category whose share of the cost is well above its share of the tokens gets called out, since it runs on more expensive models. Sessions that mix kinds of work are split the same way as the Chart view's **By Task** split
- Team Server: when a task you keep repeating is also one of your team's top skill candidates, hit by several teammates, a notification offers to turn it into a skill and drafts the skill-creation prompt (with your own example prompts) in a new chat for review. The match happens on your machine against the team's anonymous candidate hashes; nothing new is uploaded. At most once a week, dismissible per task, and off with `aiEngineeringFluency.teamSkillCandidates.notificationsEnabled` (#3048)

### Bug Fixes
- Wrapped: prompts in the Copilot app, Claude Desktop and Claude Code inside an IDE now count as prompts in agent modes. They were left out, so someone who asks questions in VS Code and does their agent work in one of those saw a share near zero on **Your style** and **How you changed**, and could be named The Conversationalist. The Terminal Native still counts prompts in a terminal only
- The View index (Diagnostics, About) now also lists Cost by Task Category, Scheduled automations and Optimization (#3140)
- The Windsurf setting shown in Settings had no effect; it is now `aiEngineeringFluency.windsurf.enabled`, the one the extension reads. If you had set `copilotTokenTracker.windsurf.enabled`, set the new one instead (#3103)

### Security
- **Copy report** and **Open issue** in Diagnostics now leave your home folder, user name, machine and session IDs, GitHub login, team server URL and storage account out of the shared report. Wrapped leaves custom model names out of the saved image, video and copied summary (#3114)
- Local caches that can hold prompt text, session titles or repository names are now readable by your own account only on macOS and Linux (#3081)
- Webviews run under a stricter content security policy, open only `http(s)` links, and have the messages they send validated (#3039, #3041, #3042, #3113)
- Reading session logs is hardened against crafted files: path traversal, network-share paths, prototype pollution and very slow patterns (#3055, #3056, #3057, #3074, #3115, #3116)
- Settings that control where usage data and credentials are sent (every `aiEngineeringFluency.backend.*` setting) and `sampleDataDirectory` are now user-level only: a value in a workspace or folder `.vscode/settings.json` is ignored. Set them in your User settings. They are also restricted in untrusted workspaces.
- The Team Server endpoint must use `https://` (`http://` only for `localhost`, `127.0.0.1` or `[::1]`); requests to any other endpoint are refused before they are sent. The Azure storage account name must be a valid account name (3-24 lowercase letters and numbers) before a storage URL is built.

## [0.22.1] - 2026-12-12

### Bug Fixes
- Usage Analysis → Coaching → Corrections: excerpts now use readable, full-width text and VS Code theme colors instead of tiny colored badges squeezing the evidence. Detection details are available in a disclosure, filters retain keyboard focus and announce their results, and source-turn links remain available. **Discuss improvements in Copilot** accurately names the chat action; copying the same prompt reports success or a recoverable failure. Corrections text is localized in English and Simplified Chinese (#3002)
- GitHub Copilot cost this month: the month total now includes Copilot cloud agent runs too, so it no longer reads lower than the sum of its provider cards (#3028)
- What's New now announces the new **Wrapped** and **Work** views, with a "Take me there" button that opens them (#3029)
- Wrapped: editor logos in the saved video are drawn at the right size (#3026)
- Wrapped opens faster: its session parses go ahead of background work, and the full-year walk is no longer done twice (#3032)
- Windows: checking whether another VS Code window still holds the session parse lock no longer blocks the extension host, and a confirmed answer is reused instead of starting `tasklist` on every check (#3027, #3033)
- Saving and loading the shared session cache no longer blocks the extension host for hundreds of milliseconds at startup and when another window publishes a newer cache (#3034, #3035)
- Repeated-task detection (Skill Suggestions, sharing-server sync) compares each prompt only with similar candidate tasks instead of every one, removing pauses of up to half a second (#3038)

## [0.22.0] - 2026-12-12

### Features
- Usage Analysis → Insights: a new **Optimization** section lists the optimization backlog (skill scaffolds for repeated tasks, unused MCP servers/skills, promotable Copilot memories) with Preview and Apply. Preview shows the exact planned file changes as a dry run; Apply always follows the preview and writes only inside the open workspace, re-validating every path and refusing to clobber files that changed since planning. Removed MCP entries keep a `.bak` copy and disabled skills are renamed to `SKILL.md.bak`. File contents in previews are redacted unless the new setting `aiEngineeringFluency.optimizationBacklog.includePromptContent` is enabled. See [docs/features/OPTIMIZATION-BACKLOG.md](../docs/features/OPTIMIZATION-BACKLOG.md)
- New **Wrapped** view (`AI Engineering Fluency: Show Wrapped (Your Year in Review)`, or the **Wrapped** button in the navigation row of every view): your year, last 90 days or last 30 days as a story of animated slides over a 3D scene. It covers total tokens, sessions and active days, a skyline with one tower per day, your top model families (such as Claude Opus or GPT Codex, versions dropped), with the family on the rise in the closing stretch and a model you only tried briefly, tools, editors (grouped by product: GitHub Copilot, Claude, ...) and repositories, what the usage would have cost at API list prices per product and editor (to hold against your subscription), what you used it for (Feature Dev, Debugging, Refactoring, ... by share of classified tokens), your most-used skills and how far your edits spread (one file or several), the hour your sessions start, a usage style (Delegator, Toolsmith, Context Curator, Terminal Native, Conversationalist or Pair Programmer), notable moments (including how often the context window filled up and your biggest single request), your footprint (how many trees would need a year to absorb the CO₂, the water used, and everyday comparisons such as km in a petrol car, mugs of tea and bathtubs), and your first month against your latest. A **Fluency over time** slide replays your fluency score quarter by quarter on a radar and names the category that grew the most. The last slide is a summary card you can save as an image, copy as text, or save as a video of the whole story (1080p MP4, without repository, skill or MCP server names, ending with the extension logo and where to get your own), with a **Report an issue or wish** button that opens a new GitHub issue. A **Month by month** slide shows tokens per month, and **How this was counted** lists the month totals (matching the Chart's Month view, which it opens), what happened to each editor's session files (analysed, before the period, too large, unreadable, oldest log on disk) and the usage kept from deleted logs, so a total can be checked. Coming back to the panel continues on the slide you left, paused. Everything is computed locally and nothing is uploaded. Honors reduced motion and falls back to a plain backdrop without WebGL. See [docs/features/WRAPPED.md](../docs/features/WRAPPED.md)
- Efficiency → **Vendors**: a new tab shows what the spend at each vendor (who bills the usage: GitHub Copilot, Anthropic, OpenAI, ...) went into over the last 7, 30 or 84 days. Per vendor, then per repo group and per surface (editor or CLI): sessions, estimated cost and its share, lines changed, cost per 1K lines and the task mix. Repo groups are your own classification of repositories ("work", "open source", a client), read from `~/.ai-fluency/repo-groups.json`, the same file the CLI's `cost-by-repo` command uses; without it every repository is its own group. A surface that does not record lines changed shows **Not measured** (never 0). Repository names stay on this machine. See [docs/features/EFFICIENCY-TRENDS.md](../docs/features/EFFICIENCY-TRENDS.md#vendors-tab-what-the-spend-at-each-vendor-went-into)
- Efficiency → **Compare**: a new tab compares editors, CLIs and desktop apps, per editor or per kind of harness (CLI / IDE / desktop app), on cost per turn and cost per 1K lines changed, with cost per one-shot edit, one-shot rate, retries per edit turn, fresh input per turn, cache-read share and tool calls per turn beside them. A harness that does not record lines changed shows **Not measured** (never 0) and is left out of the cost per line, and the tab names who is included. Below it, skills and tools per harness: share of sessions that used a skill, skill calls per 100 turns, distinct skills and the tool failure rate. Figures with too few samples show "—", and a warning appears when the harnesses did different kinds of work. The same table is available from the CLI as `compare` (`--scope`, `--window`, `--json`).
- Fluency Score: scoring now follows the surface you work on. `#`/`@` context references, slash commands and the ask/agent mode picker only exist in the VS Code family, so moving to the Copilot app, a CLI, Claude Code, Cursor or another agent-first tool used to pull Context Engineering and Workflow Integration down. Interactions on those surfaces are now scored on what they do offer: context levers (instructions files, skills or prompt files, MCP servers, sub-agent delegation, attachments), skills, plan mode, custom agents and autopilot, weighted by the share of your interactions spent there. Explicit references still count in full, so no score goes down. Tips stop recommending slash commands and `#` references once most of your work is agent-first. See [docs/FLUENCY-LEVELS.md](../docs/FLUENCY-LEVELS.md#surface-aware-scoring)
- Usage Analysis → Insights: the tips about adding `#` context references are no longer shown when half or more of your interactions are in the Copilot app, a CLI or another agent-first tool, where those references do not exist
- New **Work** view (`AI Engineering Fluency: Show Work Items`): agent sessions from the last 30 days grouped into work items by pull request, issue and branch, across editors, with an activity status per item and filters for status, editor, cross-editor work and weak (branch-only) links. Expand an item to see its sessions. Branch and pull-request data comes from Claude Code, Copilot CLI, Codex and Hermes session records; everything is derived locally and never uploaded. See [docs/features/WORK-ITEMS.md](../docs/features/WORK-ITEMS.md)
- GitHub Copilot app **Projects** are now part of the session hierarchy: a Project's sessions show the Project as their parent (↑ Parent badge), the Project session lists them as its children (↓ Children), and Projects count toward the multi-agent metrics. Read from `persistent_projects` / `persistent_project_assignments` in `~/.copilot/data.db`; older app versions without Projects keep working as before.
- Diagnostics has a new **ℹ️ About** group next to Diagnostics and Settings, with three tabs: **About** (what the extension does, the version you are running and its release date, and links to the source code, issues, changelog and Marketplace page), **What's New** and **View index**. What's New and the searchable View index used to live in their own What's New panel, which is gone: the `What's New` command and the update notification's "See what else is new" button now open Diagnostics on the What's New tab.
- Removed Copilot **Edit mode** everywhere it was shown or counted (Interaction Modes chart, log viewer, CLI `fluency` output, insights, maturity evidence, team rollups and the sharing server's activity mix), since Copilot no longer offers it. The "Try Agent mode" tip that fired for Edit-mode users is gone, the retired edits-agent signal no longer lifts the Agentic fluency stage, and older sessions logged as Edit mode now count as Ask. The sharing server still accepts an `edit` key from older clients so their uploads are not rejected.

### Bug Fixes
- Copilot CLI token counts no longer shrink when one of Copilot's own records is incomplete. A session's exact usage is kept in up to three places (the billing table in `session-store.db`, the optional OpenTelemetry file export, and the session's own event log), and any of them can hold only part of a session. The extension used the first one that had anything, so a billing table holding 14 calls of a 686-call session reported 1M tokens instead of 48M. It now reads all of them and reports the fullest one, for the token total and the per-model breakdown alike. The session's event log is also read more completely: `session.usage_record` events (Copilot CLI 1.0.93 and later) give exact per-call usage, including sub-agent and Copilot Fusion calls, for sessions that never wrote a shutdown. The OpenTelemetry export's cache counts are now read under the attribute names newer CLI versions write.
- Diagnostics: the **OTel Delta** tab is now **Usage Sources**. It showed the OpenTelemetry export against an old estimate the extension no longer reports, which read as billions of missing tokens. It now shows, per session in the export, what each record holds, which one is reported and why a record holds only part of a session.
- Two editors or the desktop app starting a session scan at the same moment could both get the shared parse lock and parse everything twice. A host that read the lock file in the instant between its creation and its content took it for a corrupt file and broke it. An unparseable lock is now only broken once it has not changed for 30 seconds. The backend sync lock, which had its own copy of the same logic, now uses the shared lock, so two windows can no longer both start a sync to the same endpoint this way
- Sessions started from the Copilot desktop app are now labelled **Copilot App** everywhere (they were "Copilot CLI (App)" in most views and "Copilot App" in Interaction Modes and sharing-server uploads). Usage kept from deleted session logs under the old label is counted as Copilot App, so it does not show as a second editor
- Wrapped: a repository recorded only by its folder name now groups with its `owner/name` repository instead of showing twice (#2986)
- Views now open with the numbers the extension already has, and say when more are coming. After a start the status bar shows cached numbers within seconds, but today could read 0 with no sign that the session scan was still running, and Usage Analysis and the Fluency Score opened on a full-screen loader until the scan was done. Now a spinner stays in front of the status bar numbers, Details, Chart, Environmental, Usage Analysis, Efficiency and the Fluency Score show a "Still loading session data" banner, and the last three are built from the cached sessions right away. Refresh in Efficiency keeps its figures on screen while it recomputes, and Environmental no longer flashes the loader when it has numbers to show
- Usage Analysis → Tools: MCP servers are listed once, under a friendly name. A server could appear twice (`CCD Turn` and `ccd_turn`) or under its raw id (`computer-use`, `github-mcp-server`), and calls to Claude in Chrome and other servers were lumped together as "MCP".
- Startup is smoother with many sessions. The extension no longer opens every Claude Code and Mistral Vibe session file on VS Code's extension host to find its editor label, which could freeze all extensions for minutes. Numbers in the status bar and their tooltip now stay readable (with a spinner) while a refresh runs, the first start after an update shows your previous numbers until the sessions are parsed again, the percentage no longer jumps while files are still being found, and the Details and Environmental views show their data as soon as it is known instead of after the usage analysis and fluency scoring. The worktree, cloud-agent and pull-request scans wait until that first refresh is done
- Background refreshes are much faster with many sessions and repositories. Looking for customization files walks each workspace once instead of once per file pattern and is remembered for 15 minutes (Refresh in Usage Analysis looks again), a refresh analyzes its sessions once instead of twice, and counting readable Claude Desktop sessions no longer checks every project folder for every session
- The "Extension host event loop stalled" warning in the output log now says what caused it: the step that blocked VS Code when that is known, otherwise the steps that were running
- Fewer notifications: the extension now shows at most one unsolicited notification a day across all of its features (startup banners, What's New, insight tips, worktree findings, newly detected editors), shared by every open window. A newly failing scheduled automation and a burn-rate anomaly still come through. The anomaly warning is shown once a day in total instead of once per window and reload. The worktree notification comes back at most once a week, and only when the total has grown by half (it used to return on any 10% change, up or down). The "session files could not be found" warning is shown at most once a week. Insight tips now default to one a week (`insights.cadenceDays`: 7, was 2), What's New points out one feature per release (was three), and the insight, What's New, anomaly and worktree notifications have a **Don't show these** button that turns their setting off. New setting: `aiEngineeringFluency.worktrees.notificationsEnabled`
- GitHub Copilot cost this month now includes Copilot cloud agent runs. GitHub's AI-credit quota counts them but local session logs never do, so the Details "Cost by Provider" card, status bar, tooltip and budget gauge fell short of GitHub's figure by whatever the cloud agent spent. The credits come from the cloud-agent snapshot the Cloud Agent tab already keeps (bucketed by the UTC month each session was created in, so they match the quota's month) and are shown as "incl. $X cloud agent" under the Copilot card and as their own row in the GitHub › Billing coverage analysis, which shrinks the "untracked" gap by the same amount. The first refresh after updating re-reads your cloud-agent tasks once to build the per-month split
- OpenCode: reading each database session's last activity no longer opens four database connections per session. All sessions' times are read in one pass per database version, which took a session walk over a real 350 MB `opencode.db` from about 22 seconds to under one
- Efficiency: the edit retry metric now means one thing per label. **Edit retry share** is the percentage of edit turns that needed a retry (Trends card, Combined chart, Month vs Month, Skills and the Models tab), and **Retries per edit turn** is the count of retries per edit turn, shown as a plain number that can exceed 1. The Models tab, its head-to-head and bucket detail used to show the second number as "Edit retry rate" (#2816)
- Copilot CLI lines changed now include `apply_patch` edits (per file, with per-language counts). Most Copilot CLI edits, and all of them with GPT models, arrive through `apply_patch`, so lines changed were far too low and cost per 1K lines far too high in Efficiency, Chart and the Compare tab. Cached Copilot CLI sessions are re-parsed once (#2815)
- "Sessions in the last 30 days" is now one number on every screen. Details, Chart, Efficiency, Usage Analysis and the Fluency Score count a session once when it has events in the window, tokens and interactions; a session spanning several days counts once (the per-day series still shows active sessions per day), a file touched recently that only holds old events no longer counts, and sub-agent transcripts are folded into their parent session. The rolling 30-day window is the same 30 calendar dates everywhere, and Prompt Cache labels its subset as "of N Claude sessions" (#2767)
- Fluency Score → Workflow Integration: a session's duration now runs to the end of its last request, active time can no longer exceed it, and each average covers only the sessions that recorded timing and says how many (#2776)
- Efficiency → Compare: an editor that measures lines but changed none in the window now shows **No lines changed** instead of **Not measured**, and counts as measuring in the note below the table. Cost per 1K lines now divides only the cost of sessions that recorded lines, so sessions without line data no longer inflate it (#2810)

## [0.21.0] - 2026-11-26

### Features
- Usage Analysis → Insights: a Claude Code scheduled run that never finished (it stalled on an unanswered permission prompt, or the app cut it short) now counts as a failed run toward the task's failed runs and **failing** status. A run that is still going (active in the last hour) is not counted as failed.
- Repository Heatmap: a new **Hotspots** table lists the files you can act on: files agents re-read far more often than they edit, and dependencies, build output or lockfiles they keep opening. Each row shows the estimated tokens those reads put into context, the change against the previous period, and a **Copy prompt** button with a ready prompt for your agent. A tip names the code-graph tool already set up on the machine or in the workspace (graphify, CodeGraph, codebase-memory-mcp, Serena), or links to them. The first open after updating re-reads every session log once. See [docs/features/REPO-HEATMAP.md](../docs/features/REPO-HEATMAP.md)
- Usage Analysis → Insights: a new **Scheduled automations** table lists every Claude Code scheduled task and GitHub Copilot automation on this machine with its repository, schedule, last run, recent success rate and status. An enabled task with no run for 30 days is flagged stale and one that fails most of its recent runs is flagged failing; a new insight names them. A **Failed runs** list shows each failed run's session with its tokens and cost, and opens it in the session viewer. AI Readiness adds per-repository findings for stale and failing scheduled automations, with what the failed runs cost. The first time a scheduled automation is found failing, a notification and the insights status-bar tooltip name it with its failed runs' tokens and cost.
- Skill Suggestions: runs of Claude Code scheduled tasks and GitHub Copilot automations (read from the Copilot app's `~/.copilot/data.db`) are recognized as already automated. They are no longer suggested as repeated tasks; a new insight celebrates the scheduled tasks you run, and the section names the ones it left out. Claude Code's injected `<system-reminder>` text is ignored when comparing prompts, so unrelated sessions in worktrees no longer group together.
- Skill Suggestions: a repeated task that comes back on a rhythm (about daily, weekly or every few days, on at least 3 different days) now shows a 🔁 cadence badge and a tip to **automate** it instead of only making a skill: Claude Code scheduled tasks for tasks run in Claude, GitHub Copilot automations for tasks run in Copilot, or a scheduled job running the agent's CLI otherwise. The sessions table gains an **Editor** column, the drafted skill prompt asks how to schedule the skill, and a new insight points at the recurring task.
- Windows: session files of Claude Code, Codex CLI, Copilot CLI and Mistral Vibe (including Agent of Empires sandbox stores) are also read from WSL distros that are already running. Discovery only scans running distros and never starts one. Setting: `aiEngineeringFluency.wsl.scanRunningDistros`
- Mistral Vibe Desktop sessions are tracked and reported as their own editor, **Mistral Vibe Desktop**, separate from the Vibe CLI that shares its session store (#2721)
- Mistral Vibe subsessions are now linked to the session that started them and count toward the multi-agent metrics, instead of showing up as unrelated standalone sessions (#2743)
- Workspace Health → Copilot Customization Files: workspaces missing the most customization types are listed first (those with none at all lead), then the busiest. Each customization type column header shows its name under the icon, so the table reads without the legend. The note about workspace names that look like ungrouped worktrees or clones is collapsed to a single line with the count; expand it to see every name (#2747)

### Bug Fixes
- Cursor: chats from newer Cursor builds (3.3x), which store their conversation headers in chunks, are counted again. Every new chat counted 0 interactions and was left out of the totals (#2735)
- Workspace Health: rows no longer list every known git worktree under "folders merged", so the clones and look-alike folders worth checking stand out; the workspace name's tooltip shows how many worktrees were merged. Folders with the Windows `\\?\` long-path prefix are no longer shown as separate workspaces (#2745)
- OpenCode sessions stored in its database are dated by their latest message or part write, not only the session row OpenCode does not always update, so recent activity is no longer dated too early (#2710)
- Windows: Claude Desktop Cowork sessions are found again on current Claude desktop installs, which moved their data from the app package's `LocalCache\Roaming\Claude` folder to `%LOCALAPPDATA%\Claude-Data\claude_<package>`. Every existing location is read, newest first, and a session present in two locations is counted once. Diagnostics list the folders actually used.
- Opening a session from a view (Usage Analysis, Skill Suggestions, Scheduled automations' Failed runs, Diagnostics, and Diagnostics' formatted JSONL view) now opens only an absolute, existing session file the extension discovered itself. Any other path a view sends, such as a relative path, a `..` path, a directory or an unknown file, is refused and logged.
- Usage of a session file that is moved away or deleted is no longer lost from the daily, monthly and 30-day totals. Claude Code deletes transcripts older than 30 days by default, which made older Claude Code usage drop out of every total. The extension now keeps the numbers of such sessions in a usage history that only the new **Clear Usage History** command removes; **Clear Session Cache** leaves it alone. Usage Analysis detail still covers only files that exist (#2728).
- Claude Code sessions are now found when `CLAUDE_CONFIG_DIR` moves Claude Code's data out of `~/.claude`, and are attributed to Claude Code instead of an unknown editor (#2728).
- Older transcript copies Claude Code sets aside as `<session>.orphaned-<timestamp>-<suffix>.jsonl` are no longer read as extra sessions, which counted that session twice (#2728).
- An OpenCode or Kilo Code database over 256 MiB (database plus WAL) is now read once instead of once per session query, which made refreshes on a large OpenCode store take many minutes (#2710).
- OpenCode and Kilo Code databases are now read in place through a read-only SQLite connection where the runtime provides `node:sqlite`, instead of copying and parsing the whole file. There is no longer a 256 MiB limit, and sessions still pending in the database's WAL file are no longer missed on large stores. Runtimes without `node:sqlite` keep the previous reader (#2710).
- Windows: a WSL distro that stopped after its sessions were read is no longer started again by a refresh or cache cleanup, which checked those cached session files on disk. Its sessions are kept in the totals until the distro runs again, instead of dropping out (#2751)
- A failing scheduled automation is no longer announced again after a refresh that could not read the automation list (a read error or an empty Copilot app `data.db`) (#2751)
- Team server sharing: an upload to a server that accepts the connection but never answers now gives up after 60 seconds and reports the failure, instead of showing "uploading…" for about five minutes (#2754)

## [0.20.0] - 2026-11-23

### Features
- Companion extension API: `openSessionLog(sessionFilePath)` opens the existing session viewer from an absolute JSON/JSONL session path, including Claude Code subagent logs and Copilot CLI `events.jsonl`. It awaits loading and propagates errors to the caller; `registerButton` remains unchanged. Viewer-only Claude sidechain instructions are labeled as automated delegation, without changing human-interaction metrics.
- AI Readiness shows every stage and its checks for each repository, with clearer handling of optional, inapplicable and unverifiable controls (#2628).
- Chart: select a **By Editor** card to filter the chart and summary to that editor (#2591).
- Team Server: every uploaded rollup now also carries a per-row **cost estimate** (`estimatedCostUsd`, from the public price list), the extension **version** (`clientVersion`) and validated **activity counters** (`activity`: sessions, ask/edit/agent/plan/CLI mode counts, tool-call and MCP-call counts by tool/server name). All counts, no content. The Team Server shows models, editors, repositories, tools and MCP servers as team totals next to your own numbers on Team Insights, and per user on the admin dashboard. The **Configure Team Server Backend** panel lists the new fields; the scope is documented in `docs/sharing-server/TEAM-DATA-SCOPE.md`.
- Fluency Score: the score and AI coding toolbox share blocks are now one **Share** section with a Score/Toolbox switch, placed above the page footer. Both can copy a summary and share to social media, the toolbox card can now be exported as a PNG, and the score's share strings are localized.

### Changes
- Usage Analysis: **Tool Curation** moved from Tools & Integrations to Workspace → Workspace Health, and **Skill Suggestions** moved to Coaching → Insights. Tools & Integrations now shows only tool telemetry

### Improvements
- Mistral Vibe sessions in the unified session store are discovered and included, and Mistral Large 4 usage is priced (#2576).
- The Copilot Fusion Router section compares metrics across periods in a single table (#2605).
- Copilot app sessions that use **Copilot Fusion** are attributed to Copilot Fusion again instead of **Auto**. The Copilot app now records these sessions as `auto`; the tracker recognises them by the routing decision Fusion writes to the session log.
- VS Code, VS Code Insiders and the desktop app no longer parse the same session files at the same time. A host waits briefly for another host that is already parsing, and VS Code reuses what the other edition parsed when both run the same version. A window whose parse hangs now loses its leader role within minutes instead of holding it forever.
- Efficiency: one period picker instead of two. **Selected period** replaces the toolbar's **Drill into…**, and it now sits directly above the chart it selects from on every tab
- Efficiency, Models tab: the time range and resolution moved into **Drift over time**, the only section they affect, and the head-to-head comparison has its own heading
- Efficiency: a mixed or falling headline now points at **Month vs Month**, the calendar months it is calculated from, and the **Cost per session** card links to that metric in **Models**
- Usage Analysis → My Activity: Multi-Model Usage no longer repeats the request counts and mixed-cost sessions already in Model Cost Usage, and both sections use the same cost-tier icons
- Usage Analysis → GitHub → Billing now holds GitHub API data and links to Details → Cost by Provider for per-provider costs; a gap with no local Copilot cost still shows in the coverage analysis
- Diagnostics → Settings → Display: the per-account budget list now matches Billing, including its usage bars

### Changes
- Diagnostics › Pricing Check now counts every session file in the time range you pick. It used to see only the last 14 days and at most 500 files, so All Time and Last Month totals could be far too low. A long range can take longer the first time, and the tab shows scan progress.
- Diagnostics no longer has a Research group. Usage analytics moved to where you would look for them: output tokens per tool family is now in **Usage Analysis › Tools & Integrations**, per-skill invocations and descriptions in **Efficiency › Skills**, and time to first token in **Efficiency › TTFT**. Model Usage stays in Diagnostics as **Pricing Check**, and OTel Delta joins the Diagnostics group.
- "Tokens per call" for a tool now uses completed calls everywhere, so the tool family tables and the Cost vs speed map agree. Figures that used to appear under Tool Analysis can be higher, because they no longer divide by calls with no recorded outcome.

## [0.19.2] - 2026-10-28

### Features
- Badge Setup: the badge preview now shows your fluency chart with a 30/90-day range toggle and animated score bars, matching what the badge displays (#2541)
- Badge Setup now guides you through install-then-sync: **Sync** stays disabled until the badge app is installed (#2540)

### Bug Fixes
- Usage Analysis no longer breaks when the initial "missed potential" payload is malformed; it is now sanitized before rendering (#2539)

## [0.19.1] - 2026-10-27

### Features
- New **Badge Setup** view (a **Universe Badge** button in every view's button row, or `AI Engineering Fluency: Show Badge Setup`): installs the bundled GitHub Universe 2026 badge app with one click (copies it to `apps/fluency` on the `BADGER` drive when the badge is in USB disk mode, otherwise reveals the folder) and syncs your fluency stage, category stages and 30-day tokens and sessions to the badge over USB with `mpremote`. The badge uses the GitHub Universe colours by default; a **Palette** choice in the view switches it to your VS Code theme's accent colours. Only counts, a stage, short labels and colours are sent. See [docs/features/BADGE-SETUP.md](../docs/features/BADGE-SETUP.md) People without a badge can hide the button with `AI Engineering Fluency: Hide Badge Button` (or the view's own button) and bring it back with `AI Engineering Fluency: Show Badge Button`.
- New **Repository Heatmap** view (`AI Engineering Fluency: Show Repository Heatmap`): every file an agent read, edited, created or deleted as a treemap (one rectangle per file, sized by touches, nested by folder, click a folder to zoom), filtered by the standard time-window picker, a repository picker and per-kind toggles. Built from the tool calls in Claude Code, Copilot CLI and VS Code Copilot Chat session logs (deletes are inferred from shell commands such as `rm` and `Remove-Item`). File paths are derived and cached locally and are never uploaded. See [docs/features/REPO-HEATMAP.md](../docs/features/REPO-HEATMAP.md)
- Efficiency → Models: a third comparison mode, **One model, two harnesses**, puts the same model in two editors or CLIs side by side over one window (e.g. Claude Code CLI vs. Claude Code in VS Code), using the same sample floors and noise gate as the other modes. Claude Code sessions from the VS Code extension (`claude-vscode` entrypoint) now get their own **Claude Code (VS Code)** editor label instead of the generic **Claude Code** (#2479)
- Efficiency → Trends, Combined, Skills and Models: a labelled **Selected period** picker (and chart-point click) opens an accessible detail region with the period's date range, raw sessions/tokens/turns/lines/cost, ratios against the previous period, why any ratio is unavailable, and an in-progress marker; Models keeps its sample-floor, task-mix and mixed-model caveats. Month vs Month cards with a weekly trend get **View trend**, and Cost Attribution model rows get **View in Models**. Clicking a point now selects instead of drilling; use **Show the days in this period** to drill (#1974)
- Copilot Repository Memories (Usage Analysis → Workspace → Tools & Integrations) now names the repository and the local checkout it reports on, says the store is shared per repository rather than per workspace (and which folder is used in a multi-root workspace), lists the memories that are **already documented** with an "Open file" button for the file they cite, and adds an **Ask Copilot** button to each "Worth adding to AGENTS.md" row that drafts — without sending — an agent-mode prompt to verify the fact against its sources and add it to `AGENTS.md` (or `.github/copilot-instructions.md`) (#2286)
- Usage Analysis → Workspace → Tools & Integrations gains four sections built from per-tool execution data that was already in the session logs but never kept: **Tool execution reliability** (success vs. failure volume per tool), **Tool latency profile** (p50 bar + p95 marker of the observed start→result duration per tool, including permission-prompt and queueing time), **MCP server health** (calls and error share per connected server), and a **Cost vs speed map** (p50 latency × tokens per call for built-in, subagent and skill tools; bubble size = calls; MCP calls are covered per server by the health section). Recorded from Copilot CLI and JetBrains (`tool.execution_start`/`complete`) and Claude Code / Claude Desktop (`tool_use`/`tool_result`) sessions; other editors show an explanatory empty state. Session cache version bumped so existing entries are re-analysed. See `docs/adr/TOOL-EXECUTION-STATS.md`.
- Usage Analysis → Workspace → Tools & Integrations: **Tool Usage** and **MCP Tools** are now one table each — tools as rows, Today / Last 30 Days / Previous Month as columns, with the period totals in a footer row that stays put while you sort or page — instead of three side-by-side ranked cards per section. Rows are the union of each period's top 10 (MCP servers: all of them), sorted by Last 30 Days by default; every column header sorts. MCP Tools gets a **By Server / By Tool** toggle that switches the one table, remembered across re-renders. Raw tool ids that resolve to the same friendly name (e.g. two "PowerShell" tools) stay separate rows with the raw id shown. The "Previous Month" column now shows the previous calendar month; the old card labelled "Previous Month" actually showed the current month to date (#2302)
- Usage Analysis → Workspace → Workspace Health: the **Copilot Customization Files** table now shows 20 workspaces per page with sortable columns (workspace, sessions, a new interactions column, and each customization type, which sorts ✅ > ⚠️ > ❌). Hovering a workspace name shows its full path, so two workspaces with the same folder name can be told apart. A new "Only workspaces without customization files" toggle lists just the ones the warning counts, and the header stays visible while you scroll (#2289)
- Usage Analysis → Tools & Integrations: **Skill Suggestions** are now actionable. Each suggestion has a **🤖 Create skill with Copilot** button that drafts (without sending) an agent-mode Copilot Chat prompt to turn the repeated task into a `SKILL.md` — a workspace skill under `.github/skills/` when the task came from one repository, a user-level skill under `~/.copilot/skills/` otherwise — plus **📋 Copy prompt**. The sessions behind a suggestion are now a table with an **Open** button per session, and the list is paged five suggestions at a time (#2287)
- Tool Curation's MCP server, built-in tool and unused-skill tables can now be sorted and browsed in 10-row pages; the MCP usage filter is applied before pagination, and table controls keep working after refreshes (#2303, #2285)
- The Efficiency view's Models tab can now compare Copilot CLI's **HydraFusion** and **Auto** routers against ordinary models. The CLI keys a routed session's turn counters by the router you picked but its token metrics by the real models that served each leg, so the router showed up as "0 sessions, low sample" with every per-session ratio blank, while the real models were charged the router's tokens and cost without the matching edit turns. Routed sessions are now attributed to the router (priced at each leg's own model rate; a model you also picked by name during the session keeps its own usage), HydraFusion is filed under the GitHub Copilot vendor instead of "Other" (the bare `auto` id is left unclassified, since Kiro CLI records its sessions under `auto` too), and they display as "HydraFusion" / "Auto". A session that switched between the two routers is left as-is, since its token metrics cannot be split between them. The Usage view and the Session Log Viewer's HydraFusion Routing section still show the real models behind each leg

- What's New gains a **View index** tab: a tree of every view, its tabs (and tab groups) and the sections on each tab, each with a short description. A fuzzy search across names, descriptions and keywords narrows it down, and the open button on any line opens that view, switches to the tab and scrolls to the section. Panels other than Usage Analysis learn a shared `revealSurface` request for this, so What's New "Take me there" buttons now land on the right tab and section in those panels too (and the Usage Analysis → GitHub → Cloud Agent tab can now be deep-linked)
- Every table in every view now uses one shared table component, so tables look and behave the same everywhere: the same layout and styling (with a high-contrast variant), sortable column headers with ↑/↓ indicators, and the same Previous/Next pager at 10 rows per page (fixed-structure tables such as configuration details show all rows). Tables that could only be read top to bottom — e.g. in Diagnostics, the Log Viewer, Details, the Team Dashboard and Efficiency — can now be sorted and paged. See `docs/vscode-extension/DATA-TABLE.md`
- The Repository PRs and Cloud Agent tabs now cache GitHub activity **per entity** instead of only as an aggregate snapshot: each pull request and each cloud-agent task is remembered with its exact `updated_at`, and a revalidation reuses everything that has not changed. In practice a Cloud Agent refresh now spends its task-detail budget on new, changed and previously failed tasks rather than re-fetching up to 200 unchanged ones. The authoritative listing still runs every refresh, so new, changed, removed, archived and moved items are always discovered. Cache files are scoped to the VS Code mode, the GitHub host and a non-reversible hash of the signed-in account (never the login itself), so signing out, switching account or switching Enterprise host can never serve the previous identity's data; Clear Cache removes every scope's files without signing you out, and signing out purges that account's. Both freshness banners now say when the snapshot is revalidating and when the figures are a lower bound (an incomplete listing, or an exhausted task-detail budget), and offer a "🔄 Refresh now" action that bypasses the hourly TTL but keeps the cross-window lock and a short cooldown. See [docs/features/GITHUB-ACTIVITY-CACHE.md](../docs/features/GITHUB-ACTIVITY-CACHE.md)

### Bug Fixes
- Insight toasts are now evaluated with the same inputs as the Usage Analysis panel's insight cards (today's sessions, tool curation and repeated tasks were missing), and a refreshed Usage Analysis panel keeps the suppressed-unknown-tools list and the 24-hour time setting. The payload is now assembled by one shared builder that the CLI and desktop app also use (#2418)
- The exact Copilot billed cost of a resumed Copilot CLI session is no longer counted more than once. `totalNanoAiu` is a running total for the whole session, repeated in every `session.usage_checkpoint` and `session.shutdown` event, including after a resume. The latest value is now used instead of the sum of all shutdowns. Sessions that are still running get it from their latest usage checkpoint instead of falling back to an estimate. The session cache version was bumped so already-cached sessions are re-analysed
- Resumed Copilot CLI sessions are no longer counted two or three times. Each `session.shutdown` repeats the whole session's per-model token totals, but they were added up, so actual tokens, per-model usage and cost grew with every resume, and a duplicated shutdown counted twice. The latest shutdown now replaces earlier ones, and each day is credited only with the tokens added since the previous shutdown, so sessions spanning several days still split correctly. Logs from older CLIs, which record per-run totals, are still added up. Session cache version bumped so existing entries are re-analysed
- Workspace Health no longer lists one repository as many rows named after its worktrees and scratch clones (`goofy-wozniak-42f712`, `acme-app-85ed99`, `acme-app-refactor-wt`). Claude Code worktrees (`~/.claude/worktrees/<repo>/…` and `<repo>/.claude/worktrees/…`), Copilot app worktrees, sibling `-wt` folders, hash-suffixed clones and folders that share a git remote or a worktree's main checkout are now grouped into one row named after the repository; the row shows how many folders it merged and lists them. Names that still look like worktree artefacts after grouping are counted in the section summary. **Workspace counts drop** for anyone with worktrees — the sessions are the same, they are just no longer counted per folder. Each session's git remote is now resolved during the normal analysis (from its adapter, else from its workspace folder's own repository), so grouping by remote works on a fresh cache; the session cache version was bumped, so sessions are re-analysed once. The grouping now lives in the shared `src/workspaceGrouping.ts` with a unit-test corpus, and the CLI uses the same rules (#2290)
- Efficiency → Models no longer inflates the cost per edit turn and cost per session of models that served HydraFusion or Auto legs (see the HydraFusion comparison feature above)

## [0.19.0] - 2026-10-02

### Features
- Copilot budget is now shown for every GitHub account signed in to VS Code for the configured GitHub host (github.com by default, or your GitHub Enterprise host when `github-enterprise.uri` is set), not just the one VS Code prefers for the extension: a "GitHub accounts" list in the status bar tooltip, the Usage view's AI Billing Coverage section and the Diagnostics quota card (a lone account that already has a balance is not repeated; never prompts to sign in)
- The Usage Analysis view's ten tabs now sit under four group tabs — **📊 Usage** (My Activity, Recent Sessions), **📁 Workspace** (Tools & Integrations, Workspace Health, AI Readiness, Worktrees), **🐙 GitHub** (Repository PRs, Cloud Agent) and **🎓 Coaching** (Insights, Corrections) — matching the group-tab/leaf-tab strip the Diagnostics view already uses. The flat ten-tab strip wrapped onto a second row at ordinary panel widths and gave no hint that, say, Repository PRs and Cloud Agent are the same kind of thing. Re-opening a group returns you to the tab you last had open in it. Tab ids are unchanged, so "Take me there" links from What's New and the worktree notification's "Show Me" action still land on the right tab (and now open its group with them)
- The Usage Analysis "My Activity" tab is now grouped into three labelled bands instead of nine sibling sections in one flat stack: **📊 Overview** (sessions, interaction modes), **💵 Spend & models** (billing coverage, model cost, multi-model, model leaderboard, thinking effort) and **🧠 Context** (context references, context window & long-context pricing). "Thinking Effort (Reasoning)" and "Context Window & Long-Context Pricing" previously trailed off the bottom of the tab with nothing to say they answered a different question from the cost sections above them. The full view → sub-view → content-block map, and the rules for when to use a band, leaf tabs or a new view, are in [docs/vscode-extension/VIEW-HIERARCHY.md](../docs/vscode-extension/VIEW-HIERARCHY.md)
- The Usage Analysis "Context References" table now lists only the reference kinds you have actually used — anything with no usage today *and* none in the last 30 days collapses into an "Other references" disclosure, the same way the model leaderboard's long tail already did. The table enumerates all 21 kinds the extension can detect, so on most machines the majority of rows were permanently zero. Nothing is dropped: the group expands, and the totals row is unaffected by the collapse — it is computed from the stats rather than from the rows on screen. That table's column headers and its totals row are now localized too, so they follow the rest of the view into Simplified Chinese instead of staying English
- The automatic-compactions card in the Usage Analysis "Context Window & Long-Context Pricing" section no longer sits between the per-period columns and the long-context pricing bar; the bar now follows the columns it belongs to, and the 7-day compaction count follows both under its own "Context compaction" heading

- The Chart view's Summary → "By Editor" cards now show each tool's official logo (VS Code, Claude, Copilot, Codex, Antigravity, Kilo, Hermes, JetBrains, Cursor, Gemini, Kiro and more), falling back to the emoji for tools without one

### Bug Fixes
- Today, month, last-30-days and last-month totals now use the exact Copilot billing cost from VS Code Copilot Chat debug logs instead of an estimate, for sessions whose exact cost only comes from a debug log
- The desktop app now remembers whether the Chart view's "By Editor" section was collapsed (and other per-panel UI choices) instead of reopening it expanded every time
- A session first opened in the Details/Diagnostics views (before any full analysis) is no longer frozen at 0 tokens and an empty usage analysis until its file changes: such placeholder cache entries are now flagged and always re-analyzed. The cache version was bumped so already-affected entries are rebuilt
- The Copilot CLI OpenTelemetry usage index is now saved to disk and restored on the next start, so a multi-GB export is no longer re-read from the start in every window. Sessions that need it while it is still being built are refreshed as soon as it is ready, rather than waiting for the next refresh
- Clicking around the extension's views no longer freezes while data refreshes. Reading and parsing session files, and scanning workspaces for customization files, now run on background worker threads instead of the extension host's single thread. On one real 30-day history a cold refresh used to block the host for up to ~90 seconds in one stretch; it now blocks it for under a second and finishes sooner. If a stall does happen, the *AI Engineering Fluency* output channel now says so (`Extension host event loop stalled: ...`). See [docs/adr/ANALYSIS-WORKER.md](../docs/adr/ANALYSIS-WORKER.md)
- A very large Copilot CLI OpenTelemetry export (`~/.copilot/otel`, multi-GB on long-lived machines) can no longer crash the extension host if its background reader fails; it is skipped for that refresh instead

## [0.18.3] - 2026-09-29

### Features
- The AI Readiness tab is easier to scan across many repositories: each repository is now a collapsed row showing its confirmed stage, per-stage verdict dots and missing/unchecked/anti-pattern counts, and expands to the full detail. You can tick missing controls and anti-patterns and draft an agent-mode Copilot Chat prompt to address them; nothing is sent until you press Enter (#2226)

### Bug Fixes
- MCP tool ids that differ only by server prefix (for example `mcp__Claude_Browser__…` vs `mcp__claude-in-chrome__…`) now resolve to the same friendly name, and MCP server display names are no longer reported as unknown tools (#2225)

### Chores
- Friendly tool names from community issues (#2224)

## [0.18.2] - 2026-09-28

### Changed
- **Environmental Impact estimates are now based on published research, and for most people they are much lower.** CO₂ and water used to be flat guesses with no source: 0.2 g CO₂e and 0.3 L of water per 1,000 tokens, whatever the model or token type. They are now derived from Jegham et al., *How Hungry is AI?* ([arXiv:2505.09598](https://arxiv.org/abs/2505.09598)), using the approach published by [neuland/tokendashboard-backend](https://github.com/neuland/tokendashboard-backend/blob/main/docs/co2-methodology.md):
  - **Token type matters:** output tokens count fully, fresh input counts 1/20 as much, and cache reads almost nothing.
  - **Model size matters:** each model is scaled from Claude Sonnet by its output-token price (Haiku ⅓×, Opus 1⅔×).
  - **Water** uses the paper's own formula for data-center cooling plus electricity generation.

  **What to expect:** figures drop sharply for cache-heavy agent use (Claude Code, Copilot CLI) — on one real 30-day history CO₂ fell about 38× and water about 3,000×. Sessions without a per-model token breakdown change much less. **Some usage can come out higher than before:** output-heavy work on large models now counts up to 1,400 g CO₂e per million output tokens for Opus (2,800 g for Fable), against the old flat 200 g per million tokens of any kind. Every period, including past ones, is recalculated from your existing data, so trends shift as a whole rather than jumping at the upgrade. The *Calculation & Estimates* section of the Environmental Impact view shows the full derivation and links both sources; see [docs/TRACKABLE-DATA.md](../docs/TRACKABLE-DATA.md)

### Features
- **AI Readiness has its own tab in Usage Analysis**, also accessible from the Command Palette, instead of a section buried under the personal Fluency Score. It scans each repository's delivery and governance controls when opened, shows what blocks its next stage, and distinguishes missing controls from those it could not check. Opening the Fluency Score no longer scans repositories.
- The Team Dashboard now uses the same look as the extension's other views (#2196)

### Bug Fixes
- Team Server (sharing server) uploads no longer depend on the Azure Storage backend toggle: a Team Server-only setup made through "Configure Team Server Backend" now actually uploads its rollups (#2181)
- The Team Server "Last Sync" marker now only advances when an upload succeeds, instead of reporting a healthy recent sync while uploads were failing (#2179)
- The chart's "Last 30 days" window now applies to the day view too; it was showing your full history and its totals (#2187, #2188)
- The Details "Estimated cost (selected providers)" row no longer applies a saved provider exclusion, or points at the "Cost by Provider" filter, when that panel is hidden. A stale exclusion could silently zero out a period's total with no visible way to undo it (#2201)
- The Corrections tab's escalating filter pill no longer shows "undefined 📈 escalating" for reports from older caches (#2200)
- Diagnostic Report controls stay responsive while session files are being scanned (#2176)
- Opening an Environmental Impact methodology source only resolves known source ids (#2183)

### Chores
- Friendly tool names from community issues and model data syncs

## [0.18.1] - 2026-09-21

### Features
- Usage Analysis can look up Copilot Code Review activity for your repositories' pull requests on demand: which PRs got a completed review pass. GitHub offers no user-accessible API for the review cost itself on enterprise-licensed seats (#2145)
- Surface Copilot's server-side repository memories (the per-repository store GitHub keeps for the coding agent) alongside the local memory-file hygiene card (#2134)

### Bug Fixes
- Mistral Vibe sessions no longer overstate cost by ignoring cached input tokens. Vibe records `session_cached_tokens` as the cache-read portion *already included* in `session_prompt_tokens`, and Mistral discounts those heavily (Mistral Medium 3.5: $0.15 vs $1.50 per million) — but the full prompt total was being billed at the input rate, overstating cache-heavy sessions by up to ~5x (one real session: $43.65 instead of $8.22). Cached reads are now reported and priced separately, reproducing Vibe's own `session_cost` exactly
- Mistral Vibe sessions running `glm-5-2` or `devstral-2` no longer contribute $0 to cost totals — neither model had a pricing entry, so all of their usage was silently free. Both are now priced at the rates Vibe itself reports ($1.40/$4.40 and $0.40/$2.00 per million)
- Recognise Visual Studio Copilot sessions stored in Visual Studio's AppData folder (chats started without a solution open), which were discovered but never counted (#2137, #2139)
- Remove the "Mistral Cloud (Beta)" Diagnostic Report tab: the API it used lists conversations created through the Agents API, not Vibe cloud sessions, so it was always empty (#2152)

### Chores
- The personalized Insights catalog is now fully localized, in English and Simplified Chinese. All 53 insights — every title, body sentence and action label — previously shipped as hardcoded English; they now resolve through the extension's localization bundles, with a separate entry per grammatical variant so plural forms and verb agreement translate properly instead of being assembled from English fragments. The English wording is unchanged. `npm run lint:hardcoded-strings` now guards the catalog against new hardcoded text. See [docs/adr/INSIGHTS-CATALOG-LOCALIZATION.md](../docs/adr/INSIGHTS-CATALOG-LOCALIZATION.md)
- Unified localization architecture; the What's New catalog is now localized (#2138, #2141)

## [0.18.0] - 2026-09-18

### Features
- New "⚡ HydraFusion Routing" section in the Session Log Viewer for Copilot CLI sessions that ran on the `hydrafusion` synthetic model. HydraFusion spends several real models on one prompt — drafting, judging, repairing — then hands back a single answer and a single credit figure; this section reconstructs the legs behind it from the routing decisions the CLI records for its own resume and rewind. It shows how often the router went compound rather than single-model, how often a judge rejected the first answer, what share of credits went on review rather than on the answer you received, which models served which legs and which of them actually supplied answers, where the credits went per phase kind, and a per-turn breakdown with the planned route (including conditional legs that never ran), each leg's verdict, duration and cost, and a marker on the leg whose output you actually read. See [docs/logFilesSchema/hydrafusion-routing-events.md](../docs/logFilesSchema/hydrafusion-routing-events.md)
- The Usage Analysis "Context Window" section now counts *sessions* that ran out of context, not just compaction events: two new rows per period show how many sessions were automatically compacted (out of those with context data) and how many Copilot CLI sessions filled at least 80% of their window without compacting, plus the fullest session's fill percentage. Two new insights go with it — a tip when sessions repeatedly approach the limit, and a celebration when none of them do — and the existing auto-compaction insight now reports the per-session share as well
- The "Some sessions nearly ran out of context window" insight is now actionable: a "Show these N sessions" button opens the Usage Analysis "Recent Sessions" tab over the last 30 days, filtered to exactly the sessions it counted. The same drill-down is available directly in that tab — a new "Context" column shows how full each session's window got (flagged with ⚠️ at 80% or more), and a "🧠 Near context limit" filter pill narrows the list to those sessions. Context fill is now filled in for every lookback period, not only Today
- Worktree cleanup now explains *why* each worktree could not be removed and lets you act on it: every skipped/failed row shows when the folder was last touched, the last commit's age, whether the branch still has a remote (and whether that remote branch was deleted), the ahead/behind push status, and the number of modified/untracked files — plus "💻 Open in VS Code", "📂 Reveal folder" and "🗑️ Delete anyway…" buttons on the row itself
- New "What's New" view (command palette: *AI Engineering Fluency: What's New*) listing the last 5 releases in plain English, plus a one-at-a-time notification that points out a new view/tab/section after an update — at most one a day, at most 3 per release, and never one you already opened yourself. Turn the notifications off with `aiEngineeringFluency.whatsNew.notificationsEnabled`; see [docs/features/WHATS-NEW.md](../docs/features/WHATS-NEW.md)
- New "Research > TTFT" tab in the Diagnostic Report: time-to-first-token averages by day/week/month with a trendline per model, read from VS Code Copilot Chat's own debug log (`attrs.ttft`) — no setup required, see [docs/features/TTFT-TRENDS.md](../docs/features/TTFT-TRENDS.md)
- New "Skill Suggestions" section in the Usage Analysis Tools & Integrations tab: clusters the first prompt of each session to find tasks you keep prompting for manually (candidates for a reusable skill or prompt file), plus a new insight when a task repeats across 3+ sessions
- New "Corrections" tab in the Usage Analysis view: surfaces moments where the agent corrected itself after an error (failed tool calls, immediate edit retries, verbal self-corrections) or you had to correct the agent, grouped per repository over its 25 most recent sessions with detected moments
- New insights that fire when user corrections or tool-error/edit-retry volume in the last 30 days is high, pointing to the Corrections tab
- New "🤖 Ask Copilot to fix this" button per repository in the Corrections tab (plus a matching action on the "you had to correct the agent repeatedly" insight): builds a prompt from that repo's most notable correction examples and sends it to Copilot Chat, asking for concrete workspace-setup improvements (instructions files, custom instructions, prompt files) grounded in what actually went wrong — with a "Copy prompt" fallback for pasting into a different workspace's chat
- Group models from user-configured custom endpoints (BYOK) under their own provider group (e.g. `Mistral (Custom)`) in the Details "Cost by Provider" panel and the provider charts, instead of lumping them into "GitHub Copilot"/"Other"
- Show only the model part of a three-part custom-endpoint model ID (`customendpoint/Mistral/mistral-medium-latest` → `mistral-medium-latest`), and estimate its cost from that model's pricing entry
- Efficiency view, Cost Attribution tab: hovering a factor bar now shows a self-contained tooltip with the previous and current value, their unit and the signed estimated cost effect at full precision (e.g. `Session count: 64 → 73 sessions` / `Estimated cost effect: +$7.3500`), instead of raw ungrouped numbers. Every number on the tab — costs, session counts, blended rates — now formats through the shared locale-aware helpers, so groupings, decimal separators and the USD symbol follow your locale, and a non-zero sub-cent effect renders as `-$0.0037` rather than a misleading `-$0.00`
- The status bar hover popup is easier to read: the Today / Current Month / Last 30 Days columns now have a proper gutter between them (the header row included), "💰 Costs by Provider — Current Month" doubles as its table's header instead of sitting above an empty one, provider costs are right-aligned into a single column, and the "🎯 Copilot Budget" gauge no longer wraps — its tracked amount, untracked (other devices/cloud) amount and remaining budget are three short lines beneath it rather than being crammed onto the gauge row and one run-on sub-row

### Performance
- Opening the Efficiency view no longer jumps to 96% and then sits there. The whole wait used to happen inside a step the progress bar drew as "the last 4%", because the view reported a single "computing" step and then went quiet. The bar now tracks the full-year daily-stats pass file by file — the only one of the view's three passes that parses anything cold, since the other two read strict subsets of the same window straight out of the session cache it fills
- Efficiency builds are serialized, so opening the view and refreshing it can no longer interleave their writes to the shared stat caches and leave the older result behind
- The Efficiency loading screen now reports real progress: per-file counts and editor pills while session logs are parsed, then named sub-steps ("Aggregating daily activity", "Analysing usage patterns", "Reading session signals", "Building efficiency trends") as the aggregation runs. Refreshing the view shows the same progress instead of leaving the old numbers frozen on screen
- Every loading screen's progress bar now moves forward across the step from parsing into computing. The bar is one value with two bands — parsing fills the first 85%, the compute phase the rest — where previously parsing ran to 100% and the compute step set it back to a fixed 96%. Within parsing the bar still tracks the reported percentage in both directions, because session discovery streams in batches and the total it is measured against grows as they arrive; pinning it there would freeze the bar at an early batch's high-water mark instead. This applies to the Details panel and the desktop tray app as well, whose parsing progress now fills 0–85% rather than 0–100% before their compute step takes it to 96%
- The Details/Environmental loading screen no longer parks at a fixed 96% for the whole compute phase on first launch: the main refresh now reports named sub-steps ("Calculating usage statistics", "Analysing usage patterns", "Scoring AI fluency") as it works through them, the same pattern the Efficiency view already used. The Environmental Impact panel, which previously showed no progress at all while waiting on the very same refresh, now receives these updates too
- A scan with many slow-to-parse session files no longer piles up hundreds of them running concurrently in the background. A parse that exceeds the per-file timeout is deferred to keep going without blocking the rest of the scan, but nothing previously capped how many could be in flight at once — on a large cache this meant hundreds of CPU-bound parses competing for the same single-threaded event loop that also delivers progress updates to the loading screen, which is very likely why that screen could look frozen even though work was still happening. The number of concurrently deferred parses is now capped, with new work pausing briefly until a slot frees up
- The cache checkpoint that runs periodically during a long scan no longer saves to disk when nothing has actually changed. It used to fire on a time interval alone, so a scan that was 100% cache hits still triggered a full read-merge-write of the shared snapshot file every ~20 seconds for no effect; it also undercounted real changes (a re-parsed, changed file didn't count toward the threshold) and could run from a follower window, writing that window's deliberately partial cache over the leader's in-progress snapshot. All three are fixed: the checkpoint now only runs the leader, and only when there is something dirty (a new, changed, or deleted entry) to save

### Bug Fixes
- The "🎯 Copilot Budget" tooltip row now states spend and remaining budget against the *combined* tracked + untracked total, matching the percentage shown on its bar — previously the headline "$X / $Y" figure only counted this device's locally-tracked usage, so a reader had to notice the separate "untracked (other devices/cloud)" sub-row and subtract it themselves to find out how much budget was actually left. Remaining budget is listed on its own line under the gauge rather than appended to it
- Clearing the cache no longer leaves any view serving numbers from before the clear. A calculation already running when you cleared would finish afterwards and write its result — computed from the cache you had just emptied — back into the shared statistics, and the next open would reuse it. Each of those cached statistics now records the state it was computed from, and anything produced before a clear is recalculated rather than reused. A refresh that was already in flight no longer gets to *display* its pre-clear result one last time either: it discards its results instead of pushing them to the status bar and the Details, Chart, Usage Analysis, Maturity and Environmental views — insight cards and their notifications included — and the clear waits for it and then runs a real refresh of its own rather than reusing the discarded one. Clearing also now waits for a pre-existing refresh's still-running foreground session-file parses, and for any it has already deferred to the background, before it clears — previously such a parse finishing after the clear (whether it was still on its ordinary pass over a file or had already timed out into the background) could silently repopulate the cache with the exact pre-clear data the clear was meant to remove. (Two gaps remain, tracked separately: clearing does not itself reset the insight badge, which keeps its last counts until the next evaluation replaces them; and the wait for a pre-clear refresh's parses has no deadline of its own — a single session file whose read never settles (e.g. an unresponsive network mount) would leave Clear Cache blocked rather than resurrecting stale data, the same accepted trade-off already made for the deferred-parse reserve pool elsewhere in this cache rework. The gap noted here previously — the on-disk snapshot having no tombstone, so such an in-flight save could put its entries back — is fixed: a cleared cache deletes tombstones too and its on-disk delete is serialized against any write already in flight, in this window or another)
- A cleared cache can no longer be silently undone by another open VS Code window. Previously, clearing the cache only reset *this* window's own memory and deleted its on-disk snapshot — a second window with its own, untouched copy of the pre-clear data could still republish it later (its next checkpoint or refresh save, whenever that happened to run — not just one already in flight at the moment of the clear), or simply keep showing it on screen from its own memory, with nothing telling that window a clear had happened anywhere. A small durable marker file now records every clear; every window checks it before publishing a save (so a save built from pre-clear data is skipped instead of landing on disk) and once per refresh cycle (so an already-open window drops its own stale in-memory data instead of continuing to display it), closing both gaps. The marker is advanced under the same lock, and in the same held critical section, that now serializes the on-disk delete against any write in flight — so a writer blocked on that lock is only ever let through once both the delete and the marker bump have landed, and always sees the fresh marker before it can publish. If the marker write itself fails (e.g. a disk error), Clear Cache no longer reports unconditional success: the command now surfaces a warning that other open windows may not see the clear, instead of silently claiming the cross-window fence held when it did not. The same is true if deleting the on-disk snapshot itself fails for a genuine reason (not just "already gone"): since a failed delete is often a transient file lock rather than a real permissions failure, the clear now falls back to replacing the snapshot with an empty one (the same tmp-file-plus-rename publish path already used elsewhere, which only needs to replace the directory entry) before giving up — only when that also fails does the marker stay un-advanced, for the same "don't tell a window a clear happened when the stale snapshot is still fully present" reason. Either failure path also now bookmarks this window's own mtime tracking against the still-present file, so this window's own very next refresh cannot resurrect the same data it just failed to clear either, independent of any peer. A peer's clear is now also visible to more than just the cache manager's own session cache: it also drops the extension's separate per-view statistics and diagnostics view state, and (if open) rebuilds the Efficiency panel and reloads the Diagnostic Report, the same invalidation a local clear already does — previously only a local clear reached that far, so a peer's clear could leave a reopened view, or an already-open Efficiency or Diagnostic Report panel, rendering pre-clear numbers indefinitely. The very first, provisional "instant paint" a window does from its on-disk cache at startup now also re-checks for a peer's clear immediately before reading that cache, closing a narrow gap where one landing in the brief window after the startup cache load finishes but before that first paint runs would otherwise go undetected and flash stale numbers for the few seconds until the real refresh overwrites them. (A gap remains, tracked separately: a session-file parse that was already in flight in a *peer* window before that peer's clear, and only finishes afterward, is not covered by the wait clearCache() now does for its own window's in-flight parses — it can still land its result straight into that peer's in-memory cache after the peer has otherwise correctly detected and dropped the clear, and get published on that peer's next save. Closing this needs each in-flight parse to carry the epoch active when it started and get rejected on a mismatch when it completes, the same shape of fix as the same-window one above, extended across windows — a separate, larger change. A second gap: this fence only protects peers running this same, updated `CacheManager` — a window still on a previous extension version writes the shared snapshot without ever consulting the epoch file, so its post-clear (to it, ordinary) publish can still land pre-clear data that every up-to-date window will accept, having no way to tell it apart from a legitimate one. Closing this needs the snapshot envelope itself to carry the epoch it was written under, and every loader to reject one older than its own baseline — a cache-version-level protocol change, not an extension of the marker-file check, and one that would invalidate every user's on-disk cache on the next update, so it is deliberately deferred rather than folded in here. A third gap: `deleteSharedSnapshot()` can be stuck retrying the shared cache lock for its whole retry budget (up to 10s) against a peer holding it, before it ever unlinks the snapshot or advances the epoch — a same-process fix now rejects a save or load started in exactly that window on *this* window (a `clearInProgress` counter, checked alongside the epoch and generation), but a *different* window has no way to observe it: nothing durable records "a clear is in flight, not just decided" until the epoch marker itself is written at the very end of that window. A peer's load landing anywhere in that up-to-10-second gap can still merge the still-present pre-clear snapshot undetected. Closing this needs a durable, cross-window "clear intent" signal peers can check before the epoch itself is known to have moved — visible earlier in the sequence than the epoch bump this PR already added, and with its own staleness/dead-owner handling akin to the lock file's — a fourth marker file and lifecycle, not an extension of the existing checks. A fourth: the epoch is a plain float64 number, so it cannot be safely incremented once it reaches `Number.MAX_SAFE_INTEGER` — under real, `Date.now()`-driven usage this needs longer than any deployment will run, but a marker corrupted to exactly that value is a real, if narrow, input. On hitting it, the fix holds the epoch at the ceiling rather than picking a smaller replacement, since falling back to a smaller value would *regress* it below whatever a peer may have already adopted, letting that peer silently treat every later real clear as old — worse than the write simply failing to advance. Properly resolving exhaustion (so a clear that hits this ceiling is still individually detectable) needs a wider representation, such as a `BigInt` or decimal string, everywhere the epoch is read, compared and persisted — a representation change, not an extension of the numeric comparisons this PR's checks already do. A fifth: `clearInProgressCount` is only ever decremented by `deleteSharedSnapshot()`, so `clearAllCachedData()` — a public method — must always be immediately followed by a matching `deleteSharedSnapshot()` call; `clearCache()`, the only production caller, already does this with no `await` in between, so the gap does not occur there today, but nothing in the type system enforces the pairing for any other caller. Calling `clearAllCachedData()` alone (e.g. a future feature wanting only an in-memory reset, or a test) wedges the counter above zero permanently, silently failing every later save and discarding every later load on that instance. Properly closing this needs a single method that owns both halves atomically instead of two independently-callable public methods — a public API change, not just an internal fix, so it is deferred rather than folded in here; a regression test in `cacheManager-snapshot.test.ts` documents the current, accepted shape of this gap. A sixth: `readClearEpoch()` fails open to `0` for both a genuinely missing marker (the normal, expected first-run case, where `0` is correct) and a corrupt/unparseable one (an abnormal case where the real value might be far higher and is simply unknown). Combined with a backward system-clock step on the window doing the bump, this can write a new epoch below a value some peer already legitimately holds — that peer's `persisted <= this.clearEpoch` check then treats this real clear (and any further ones, until the clock catches up) as old. The existing local-epoch floor only protects a window that already observed the higher value itself; a window with no local memory of it (freshly started, or simply new) has nothing to floor against. Properly closing this needs either distinguishing "missing" from "corrupt" and refusing to advance in the latter case (at the cost of leaving the fence permanently disabled until the corruption is manually cleared, since every future clear would hit the same corrupt read) or a redundant, independently-recoverable source of truth for the epoch — both larger trade-offs than this PR's marker-file design, and deliberately not attempted here. This compound precondition (corruption plus a simultaneous backward clock step) is the same class of narrow, accepted residual risk as the two-clears-racing-the-lock gap already noted elsewhere in this entry)
- Every view now declares the language it is actually written in, instead of always claiming English. Screen readers were being told to pronounce translated interface text with English pronunciation rules
- "Last 30 Days" now means the same 30 calendar dates everywhere: the Usage Analysis period totals (tokens, corrections, context pressure, multi-agent trend, and every other "Last 30 Days" statistic) previously started one day earlier than the Recent Sessions tab's `last30` lookback and the chart's rolling 30-day window, so a session active on that extra day could count toward a total without appearing in a same-labelled session list. Both now derive from the same boundary calculation
- Insight notifications now take you to the insight, not just to the tab: the toast's "View" action and the status-bar "💡 N insights" badge scroll the Insights tab to the specific card they named and briefly outline it, instead of leaving you to find it among a dozen look-alike cards. The badge also counts what the Insights tab actually shows: it previously counted from stored state that keeps entries for insights which no longer apply, so it could claim more insights than the tab listed — and miss one whose snooze had just expired
- Fix Cursor session reads filling `%temp%` with multi-GB `cursor-wal-*.db` snapshots when Cursor is running alongside VS Code (#2033): reads Cursor's live `state.vscdb` through a read-only, copy-free connection instead of copying and checkpointing the whole database on every poll; the still-present copy-based fallback now caps the database size it will ever copy, throttles merge attempts per database, and backs off further while a writer looks active. A one-time best-effort sweep on activation reclaims any `cursor-wal-*`/`sqlite-wal-*` temp files stranded by earlier versions
- The worktree cleanup report no longer disappears when the run empties the worktree list — the skipped/failed rows you still have to act on stayed hidden behind the "No worktrees found yet" empty state
- Corrections tab filtering is now readable: the "📈 escalating" badge is a real filter pill (it did nothing when clicked before), active pills are outlined and bold with a "✕" plus a "Clear filter" button, a "Showing X of Y listed correction moments" bar states what the list below is filtered to, each repository header reports how many of its sessions and moments match, and the empty-filter state explains why a counted moment can sit outside the capped detail sample
- Fix the "Efficiency" nav button in the Efficiency view doing nothing when clicked — the view passed no active view to the shared nav bar, so its own button rendered enabled with no click handler instead of being marked as the current page
- Surface a warning when copying a path from the Usage Analysis view fails: the webview reported the failure but nothing on the extension side listened, so a failed copy was completely silent
- Sharing-server sync now reports "Copilot App" and "Claude (VS Code)" as their own editor labels (matching the local Interaction Modes view) instead of lumping them into "Copilot CLI"/"Claude Code" — the team dashboard's "Editors Used" panel previously had no way to show these categories at all, since the synced `editor` field never carried the distinction
- The Efficiency view's "🎁 Value" tab now updates itself when Repository PR data loads in Usage Analysis, instead of keeping its "Connect GitHub and open Usage Analysis → Repository PRs" hint until you pressed Refresh. Only the Value cards are replaced — the selected tab, controls and charts stay as they are — and a result that arrives while the view is still rendering is replayed to the new document. Cloud Agent task loads still leave Value alone, since `aiPrs` counts bot-authored pull requests rather than cloud-agent tasks (#1962)

### Chores
- New validation tooling: `npm run preflight` runs every check in one pass (see [docs/VALIDATION.md](../docs/VALIDATION.md)), `npm run check:contract` fails the build when a webview message has no handler on the other side, and `npm run check:interaction` clicks every control in every panel headlessly. CI now also renders before/after webview screenshots on pull requests

## [0.17.2] - 2026-08-17

### Features
- 2 additional friendly tool names from community issue #1823 (#1824)

### Bug Fixes
- Recognize Copilot App's `<repo>.worktrees` worktree layout in path/repo detection (#1827)
- Fix Recent Sessions view stuck on "Loading..." for non-Today periods (#1826)
- Fix initial scan showing 0 tokens for today on cold boot with multiple windows and stale refresh-lock recycling (#1825, #1822)

### Chores
- Sync latest model data (#1796)

## [0.17.1] - 2026-07-31

### Bug Fixes
- Fix Efficiency view stuck 'already in flight' after close+reopen (#1797)
- Fix Today stats showing 0 for multi-day adapter sessions with ongoing activity (#1797)

## [0.17.0] - 2026-07-30

### Features
- Efficiency view: are you working more efficiently with AI over time, plus a one-time notification popup pointing users to it (#1791, #1794)
- Cost by Model and Tokens by Provider chart splits (#1781)
- Collapsible By Editor breakdown in Chart view summary (#1785)
- Detect agent-skill usage across Claude Code, Claude Desktop, and Copilot CLI (#1778)
- Show untracked Copilot usage in the API budget bar (#1783)
- 3 additional friendly tool names from community issue #1787 (#1788)
- Model Efficiency section in Usage Analysis: per-model one-shot edit rate, retry rate, self-correction rate, cost per turn, cost per edit, output tokens per turn, and cache hit rate, with sortable columns and period switcher (#1649)
- Insight card that flags models with high edit-retry rates and compares them against your best-performing model (#1649)
- GitHub API requests (PR stats, cloud-agent sessions, Copilot plan info) now honor VS Code's `github-enterprise.uri` setting, so they target a GHE.com or GitHub Enterprise Server host instead of always hitting github.com — matching where the user actually signed in

### Bug Fixes
- Fix `Other` row sorting into the top-N list in Usage by Editor/Models tables (#1786)
- Fix Diagnostics reload being much slower than the initial extension load (#1784)
- Claude Code: attribute multi-day session tokens to the day each turn actually occurred instead of collapsing everything onto the session's start day, and discover subagent/workflow transcripts under `<sessionId>/subagents/**` that were previously silently excluded (#1608)

### Security
- Fix open code-scanning alerts, including a log injection issue sanitized inline (#77-98) (#1790)

### Maintenance
- Decompose `deleteEntitiesForUserDataset` into focused private helpers (#1777)

## [0.13.0] - 2026-07-11

### Features
- Long-context pricing discovery, insights, and Context Window section
- Added friendly tool names from multiple community issues (#1571, #1573, #1577, #1581)
- Clarified provider cost tooltip: unified budget/spend bars, add totals

### Bug Fixes
- Use notifier's real pricing data instead of hardcoded 0.00 stubs

## [0.11.6] - 2026-06-07

### Features
- Track session.truncation events as a negative fluency signal (#1354)
- Add refresh button to log viewer for on-demand session reload (#1349)
- Show context references as a readable table in usage analysis (#1348)
- Add friendly tool names (#1352, #1347)
- Replace premium/standard tier with cost-based model classification (#1345)
- Surface exact Copilot billing cost from nanoAiu data (#1344)

### Bug Fixes
- Use modelUsage input+output sum for Tokens (input+output) display (#1353)

## [0.11.3] - 2026-05-22

### Maintenance
- Patch version bump

## [0.11.2] - 2026-05-22

### Bug Fixes
- fix(vscode): use getConfiguration() with full key for statusBar update() calls (#1046)

## [0.11.1] - 2026-05-22

### Bug Fixes
- fix(vscode): use leaf-key getConfiguration for statusBar settings to fix 'not registered' error (#1044)
- fix: muting unknown tool now instant, skips full stats recalc (#1043)

## [0.11.0] - 2026-05-22

### Features
- Configurable status bar: independently show token counts and/or cost (#1036)
- Added 17+ friendly tool names for Claude in Chrome, Cowork, M365 Connector, and other tools (#1037, #1038, #1039)

### Security
- Added HTML escaping to prevent XSS in configPanel webview

### Maintenance
- Enhanced token tracking: extract all tokens from debug log and update session cache structure (#1040)
- Centralised adapter session path predicates to adapterPredicates.ts (#1034)
- Refactored extension.ts activate() into focused registration helpers (#1035)
- Extracted pathExists helper to utils/fsAsync.ts (#1031)
- Extracted settings validation helpers to backend/settingsValidation.ts (#1030)
- Consolidated path normalisation helpers to utils/pathUtils.ts (#1032)
- Consolidated duplicated webview type definitions to shared/types.ts (#1033)
- Added isNonNegativeInt type guard and safeJsonParse utility (#1029, #1013)
- Extracted registerMessageHandler helper from webview message listeners (#1022)
- Centralised Azure error classification in azureErrorClassifier.ts (#1017)
- Introduced ValidationResult<T> discriminated union for type-safe validation (#1021)
- Extracted Azure Storage endpoint URL builders to shared utility (#1005)
- Multiple additional refactoring improvements for maintainability and type safety

## [0.10.2] - 2026-05-13

### Maintenance
- Internal refactoring and dependency updates

## [0.10.1] - 2026-05-19

### Bug Fixes
- Implement IAnalyzableEcosystem on CopilotCliAdapter to prevent ENOENT errors on virtual session paths (#931)

## [0.10.0] - 2026-05-19

### Features
- Surface Copilot CLI chat-only sessions from session-store.db (#915)
- Add friendly display names for additional tools (#920)
- Persist chart view/period/displayMode selection across navigation (#911)

### Bug Fixes
- Propagate cachedReadTokens/cacheCreationTokens in calculateDailyStats (#907)
- Fix N+1 inefficiency in processing OpenCode sessions (#922)

### Performance
- Apply mtime-based DB caching to crush adapter to fix N+1 inefficiency (#924)
- Eliminate redundant JSON.parse calls in session analysis (#910)

## [0.9.0] - 2026-05-14

### Features
- Add oh-my-posh segment command and Copilot CLI statusline support (#876)
- Post-process SLM output to fix acronym capitalization (MCP, GitHub, etc.) (#880)
- Add SLM-powered job to generate friendly tool names from issues (#875)

### Bug Fixes
- Populate cache tokens from CLI session.shutdown events (#869)
- Pin Ollama install to versioned GitHub release with SHA256 verification (#881)

### Improvements
- Add friendly display names for 50+ tools (#862, #864, #865, #866, #867, #868, #872, #873, #874, #879)

## [0.8.0] - 2026-05-12

### Features
- Team dashboard now supports both Azure and Team Server backends (#854)
- Surface cached tokens from all providers in Details view (#851)
- Extract cached tokens from Copilot Chat debug logs (#851)
- Remove cost estimate row and rename TBB to UBB (#847)
- Add diagnostic logging to Details panel creation to aid blank-panel diagnosis (#845)

### Bug Fixes
- Replace team server iframe with launch card (#854)
- Use PID-based liveness check to break stale cache lock after force-kill (#844)

### Improvements
- Move action buttons to top and reduce report height in diagnostics view (#853)
- Sync latest model data (#852)
- Address npm audit warning
- Exclude `stryker.config.mjs` and `vs-session-sample.json` from VSIX package (#843)

## [0.7.0] - 2026-05-28

### Features
- Add rolling average toggle for Total Tokens and Est. Cost chart views (#836)
- Add Copilot Cloud Agent sessions view (#835)

## [0.5.2] - 2026-05-09

### Security
- Bumped `fast-uri` to ≥3.1.2 to fix GHSA-v39h-62p7-jpjc and GHSA-q3j6-qgpj-74h6

### Improvements
- Added friendly display names for `list_bash`, `read_bash`, and `stop_bash` tools (#822)
- Bumped `fast-xml-builder` dependency (#819)
- Cleaned up legacy code references (#821)

## [0.5.1] - 2026-05-08

### Features
- Show cached input tokens in log viewer summary bar — a "Cached Input" card now appears for Copilot CLI sessions that have `cacheReadTokens` data (#807)

### Improvements
- Added friendly display names for additional tools: ADO MCP, MSSQL, Copilot search/memory tools, `mcp_git_git_log`, `mcp_git_git_show`, and Claude in Chrome MCP tools
- Cleaned up publish script and removed legacy deprecation popup (#809)

## [0.5.0] - 2026-05-06

### Features
- Cost basis toggle moved into Sessions by category panel; chart title updates to reflect active mode
- Added sort indicator to active column header in session table

### Improvements
- Added Mistral AI model pricing and token estimators (#796)
- Added missing friendly names for 17 additional tools (TaskCreate, TaskUpdate, dismiss_deployment_notifications, Claude in Chrome MCP, and 13 others)
- Scatter chart: dark border on dots for readability, crisp rendering, variable circle size restored

### Bug Fixes
- Fixed duplicate loading sessions appearing in the status bar
- Fixed sort indicator wrapping to new line in session table headers

## [0.4.4] - 2026-05-05

### Bug Fixes
- Fixed Cowork (Claude) token over-count caused by duplicate `requestId` entries in `buildTurns` — each request is now counted exactly once (#790)
- Fixed sharing server sync being skipped when Azure Storage sync fails — both backends now sync independently (#789)

## [0.4.3] - 2026-05-05

### Bug Fixes
- Fixed concurrent sync being blocked when VS Code and VS Code Insiders are configured to different server URLs — the sync lock now stores the server URL and treats locks from a different URL as non-blocking (#787)
- Fixed sync to sharing server being skipped when both Azure Storage and the sharing server backends are configured simultaneously — both backends are now synced additively (#787)

## [0.4.2] - 2026-05-05

### Bug Fixes
- Fixed team dashboard showing empty results with Cosmos DB backend — replaced unsupported OData `datetime'...'` filter with `day` field string comparison (#783)
- Fixed `workspaceId` `w:` prefix not being stripped in extension dashboard entity processing (#783)
- Fixed logo image URL in VS Code Marketplace README (#782)

### Improvements
- Team Server diagnostics panel now shows GitHub auth status and a clickable warning banner when backend is configured but GitHub is not authenticated (#783)
- Added friendly display names for 10 additional tools (#784)
- Added friendly names for two missing GitHub MCP (Local) tools (#781)
- Pinned `vsce` and `ovsx` as exact devDependencies for reproducible builds (#785)

## [0.4.1] - 2026-05-05

### Fixes
- Fixed README badges: replaced retired vsmarketplacebadges.dev with shields.io
- Updated all VS Code install links and commands to the current extension ID (`ai-engineering-fluency`)
- Disabled legacy `copilot-token-tracker` VSIX creation and publishing in the release workflow (migration flow complete)

## [0.4.0] - 2026-05-04

### Features and Improvements
- Added Gemini CLI support as a trackable ecosystem
- Added JetBrains IDE Copilot session discovery with ask/agent mode detection, per-turn model tracking, and tooltips for data limits
- Added Copilot PR chat context references detection — surfaces #pr context in session log viewer (#760)
- Added Path Analyzer tab to diagnostics panel (#713)
- Added Editor Mode summary card to log viewer
- Added daily auto-sync of model multipliers from github-copilot-model-notifier (#718)
- Dual-publish VS Code extension under new AI Engineering Fluency marketplace ID (#731)
- Added detection of legacy copilot-token-tracker extension with prompt to uninstall and migration notice
- Added friendly display names for mcp_context7, mcp_microsoftdocs, Slidev, Copilot CLI built-in tools, and JetBrains tools (#723, #726)
- Added missing friendly names for additional tools (#771)
- Surface subagent count in log viewer; fixed subagent tool-result token estimation (#720)
- Added weekly/monthly chart periods and fixed usage analysis routing

### Bug Fixes
- Fixed: only suppress deprecation notice on explicit Dismiss
- Fixed: show correct editor name for eco sessions in diagnostics directory table
- Fixed: eco-session token count in diagnostics matches file viewer
- Fixed: replace hardcoded dark backgrounds in log viewer with theme CSS variables (#716)
- Fixed: populate estimated cost data in chart view for all periods
- Fixed: cost estimate reason display

## [0.3.0] - 2026-04-30

### Features and Improvements
- Added "💰 Est. Cost" view to the chart page: shows estimated daily/weekly/monthly API cost based on per-model token usage and provider pricing data (#703)
- Added first-value onboarding empty-state guidance and Scoring Guide panel (#710)
- Added macOS path support for Claude Desktop Cowork sessions (#714)

### Bug Fixes
- Fixed: show Configure Backend button when backend storage info is unavailable
- Fixed: exclude suppressed tools from unknown tools alert banner

## [0.1.1] - 2026-04-10

### Features and Improvements
- Added GitHub authentication support using VS Code's built-in authentication provider (#182)
- New commands: Authenticate with GitHub and Sign Out from GitHub
- GitHub Auth tab in Diagnostic Report panel showing authentication status
- Foundation for future GitHub-specific features (repository tracking, team collaboration, advanced analytics)
- Added Claude Desktop Cowork session support (#572)
- Added per-tool suppression for unknown tool name notifications (#563)
- Show git branch in status bar when running in debug mode (#576)

### Bug Fixes
- Fixed tracking of token usage from sub-agent calls in Copilot agent mode (#573)
- Fixed long MCP tool names wrapping in session viewer (#574)
- Fixed Copilot CLI session titles showing empty (#575)
- Hide 0-interaction sessions in diagnostics view

### Dependencies
- Bumped basic-ftp (#577)

## [0.1.0]

Release notes: https://github.com/rajbos/ai-engineering-fluency/compare/vscode/v0.0.23...vscode/v0.1.0

## [0.0.27] - 2026-04-07

### Features and Improvements
- Added friendly display names for mcp_gitkraken_git_log_or_diff, copilot_runInTerminal, mcp_laravel-boost_tinker, and Power BI MCP tools (#553, #554, #555)

### Bug Fixes
- Fixed integration test activation timing (#548)

## [0.0.26] - 2026-04-04

### Features and Improvements
- Split usage analysis view into 3 tabs for better navigation (#540)
- Added missing friendly display names for MCP and VS Code tools (#539)

### Bug Fixes
- Fixed loading stalls during session discovery (#545)

## [0.0.24] - 2026-03-28

### Features and Improvements
- Added Claude Code session file support as a usage analysis data source
- Added formatting options to details and log viewer panels
- Added friendly display names for container-tools and github-pull-request tools
- Added friendly display names for additional missing MCP/VS Code tools

## [0.0.23] - 2026-03-26

### Features and Improvements
- Renamed extension to AI Engineering Fluency (was Copilot Token Tracker)
- Added friendly display names for CMakeTools and misc non-MCP tools
- Added friendly display names for Python and Pylance MCP tools
- Improved maturity scoring view with updated labels and layout
- Improved fluency level viewer with updated labels
- Updated details and diagnostics webview panel titles
- Added Visual Studio session file support (shared data layer)
- Added LICENSE file to extension package
