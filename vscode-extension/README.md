# AI Engineering Fluency — VS Code Extension

![AI Engineering Fluency](https://raw.githubusercontent.com/rajbos/ai-engineering-fluency/main/vscode-extension/assets/logo.png)

Track your AI Engineering Fluency — daily and monthly token usage, cost estimates, and productivity insights directly inside VS Code. Reads local session logs and displays today's and monthly usage in the status bar, with rich detail views and optional cloud sync.

Beyond those logs, the extension also reads from GitHub: when VS Code is already signed in to GitHub (for example by GitHub Copilot), the extension reuses that session without prompting and reads your Copilot plan and this month's AI Credit quota from GitHub's API (`copilot_internal/user`), so Copilot usage that never reached this machine's logs (other machines, github.com chat, code review, the cloud agent) still counts toward the month's Copilot cost. Usage Analysis → GitHub uses the same session to list your pull requests and cloud agent sessions. These requests only read from GitHub and send none of your session data. Run **AI Engineering Fluency: Disconnect GitHub** to stop them.

## Install

[![VS Code Marketplace](https://badgen.net/vs-marketplace/v/RobBos.ai-engineering-fluency)](https://marketplace.visualstudio.com/items?itemName=RobBos.ai-engineering-fluency)

Search for **"AI Engineering Fluency"** in the VS Code Extensions panel, or install via the Marketplace link above.

---

## Features

- **Real-time Token Tracking**: Displays current day and month token usage in the status bar
- **Copilot Fluency Score**: Maturity model dashboard with 4 stages across 6 categories to track your Copilot mastery
- **Export Fluency Score**: Export your Fluency Score as a PNG image or comprehensive multi-page PDF report
- **Social Media Sharing**: Share your Fluency Score achievements on LinkedIn, Bluesky, and Mastodon with #CopilotFluencyScore
- **Usage Analysis Dashboard**: Comprehensive analytics on how you use Copilot (modes, tool calls, context references, MCP tools)
- **Fluency Level Viewer**: Debug-only tool to explore all scoring rules and thresholds (requires active debugger)
- **Local View Regression**: Debug-only check that opens the main views with bundled sample data and reports whether each webview rendered non-empty output
- **Automatic Updates**: Refreshes every 5 minutes to show the latest usage
- **Click to Refresh**: Click the status bar item to manually refresh the token count
- **Smart Estimation**: Uses character-based analysis with model-specific ratios for token estimation
- **Intelligent Caching**: Caches processed session files to speed up subsequent updates
- **Diagnostic Reporting**: Generate comprehensive diagnostic reports to help troubleshoot issues

### Cloud Backend (Opt-in)

- **Cross-device analytics**: Syncs daily aggregates from all machines into a user-owned Azure Storage account
- **Azure Storage Tables backend**: Stores/queries pre-aggregated rollups (not raw prompts)
- **Secure by default**: Uses **Microsoft Entra ID (Azure RBAC)** via `DefaultAzureCredential` (no secrets in settings)
- **Advanced auth option**: Optional Storage **Shared Key** mode stored in VS Code SecretStorage (never in Settings Sync)
- **Graceful fallback**: If Azure is unavailable or permissions are missing, local-only mode keeps working

### Usage of Your Other Machines and Containers (Opt-in)

The usage of all your machines and containers can be collected in a private GitHub repository you own. The extension can upload this machine's usage there, as the CLI's [`sync` command](https://github.com/rajbos/ai-engineering-fluency/blob/main/docs/cli/README.md#sync--sync-to-a-private-repository) does, and shows the usage of the others next to it:

1. Create a private GitHub repository. It can be empty.
2. Open **Diagnostics → Environments**, click **Choose repository…**, sign in to GitHub when VS Code asks, and pick the repository. This uploads nothing.
3. Upload the usage of each machine and container you want to see: click **Upload this machine's usage** on the same tab there, or run `ai-engineering-fluency sync` on it.

Your choice is saved in your **user** settings as `aiEngineeringFluency.usageSync.repository`. Only a private repository is accepted there. You can also set it to `<owner>/<repository>` yourself; then click **Allow access to the repository** the first time. Clear the setting to turn the view off.

The tab shows the last 30 days: totals per environment with the time of its last upload, totals per repository and kind of task, the most used tools, and the sessions that ran elsewhere with the name of their environment. A session that two environments uploaded is counted once.

- **Also in your totals.** The status bar, Details, Environmental Impact, the budgets and the Chart count the usage of your other environments too. This machine's own uploads are not counted again, and Details and the status bar tooltip show how much ran elsewhere. Click **Count only this machine** in the tab, or set `aiEngineeringFluency.usageSync.includeInTotals` to `false`, to leave it out.
- **Uploading is a separate choice.** It is off until you click **Upload this machine's usage** or set `aiEngineeringFluency.usageSync.upload` in your user settings, on each machine: Settings Sync does not copy it. VS Code then uploads in the background, at most every 15 minutes, and checks every time that the repository is still private.
- **What is uploaded:** per session and day the tokens, turns, cost, models, editor and repository name, a hashed session ID, the time of the last activity, the kind of task, the lines of code added and removed, how often each tool was called, the titles of Claude Code sessions, and this machine's name. The first upload has your whole history. The name of an MCP tool contains its server's name. Never what a tool was called with, and never prompts, responses, file names or local paths. A generated title can say what a prompt was about: set `aiEngineeringFluency.usageSync.uploadTitles` to `false` to leave titles out.
- **Together with the CLI:** VS Code and `sync` on one machine count as one environment and take turns. If you gave the machine a name with `AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT`, run `sync` once before you turn on uploading here, because VS Code may not see that name. Keep the CLI up to date: version 0.10.0 removes the titles from sessions it uploads again, and VS Code puts them back the next time.
- **When GitHub is contacted:** not until you choose or set the repository. After that when you use the tab, at most every 15 minutes for your totals, and for uploads if you turned those on. In the background VS Code never asks you to sign in.
- **Sign-in:** VS Code's GitHub sign-in with access to your repositories (the `repo` scope). The extension does not store the token. If VS Code uses an account that cannot read the repository, pick another one with **Accounts: Manage Extension Account Preferences** in the Command Palette.
- **Offline:** the last fetched usage is shown, with the time it was checked.
- **Still this machine only:** Efficiency, Usage Analysis (except the month's Copilot cost it compares with GitHub's) and the fluency score. The tool usage, lines of code and kinds of task they need are not uploaded.

### Reporting & Filtering

- **Details view filters**: Lookback window + Model + Workspace + Machine + (optional) User filters
- **Export**: Export the current filtered view as JSON (for spreadsheets / dashboards / scripts)

### Team / Multi-user (Optional)

- **Shared storage for teams**: Multiple developers can write to the same Azure Storage account/dataset for centralized reporting
- **Explicit consent gating**: No per-user identifier is written unless you explicitly enable team sharing
- **Governed identity modes**: Pseudonymous hashing, validated team aliases, or Entra object IDs
- **User filtering**: When enabled, aggregates can be filtered by user in the details view

---

## Status Bar Display

The extension shows token usage in the format: `# <today> | <last 30 days>` in the status bar:

![Status Bar Display](https://raw.githubusercontent.com/rajbos/ai-engineering-fluency/main/docs/images/01%20Toolbar%20info.png)

Hovering on the status bar item shows a detailed breakdown of token usage:

![Hover Details](https://raw.githubusercontent.com/rajbos/ai-engineering-fluency/main/docs/images/02%20Popup.png)

Clicking the status bar item opens a detailed view with comprehensive statistics:

![Detailed View](https://raw.githubusercontent.com/rajbos/ai-engineering-fluency/main/docs/images/03%20Detail%20panel.png)

Chart overview per day, with option to view per model as well:

![Chart View](https://raw.githubusercontent.com/rajbos/ai-engineering-fluency/main/docs/images/04%20Chart.png)

Or per supported editor:

![Chart View per Editor](https://raw.githubusercontent.com/rajbos/ai-engineering-fluency/main/docs/images/04%20Chart_02.png)

Supported editors shown in the chart:

- `Code` — Stable VS Code release
- `Code - Insiders` — VS Code Insiders (preview) builds
- `Code - Exploration` — Exploration/pre-release builds
- `VSCodium` — Community-built VS Code distribution
- `Grok Build` — Grok Build (formerly Cursor; `~/.grok` and existing Cursor paths)
- `Copilot CLI` — GitHub Copilot CLI
- `JetBrains` — JetBrains IDEs with GitHub Copilot
- `Eclipse` — Eclipse IDE with GitHub Copilot
- `Continue` — Continue extension
- `Cline` — Cline extension
- `Kilo Code` — Kilo Code extension and CLI
- `OpenCode` — Terminal-based coding agent
- `Crush` — Terminal-based coding agent
- `Pi` — Pi CLI coding agent (actual token counts from session JSONL)
- `Claude Code` — Anthropic CLI/IDE extension (actual API token counts, no estimation)
- `Gemini CLI` — Google's CLI coding agent (actual token counts from session JSONL)
- `Antigravity` — Google's agentic IDE and its CLI
- `Claude Desktop Cowork` — Anthropic's Claude Desktop Cowork sessions
- `Codex CLI` — OpenAI's terminal coding agent
- `Mistral Vibe` — Mistral's terminal coding agent
- `Kiro` — AWS's agentic IDE (tokens estimated from agent execution records; Kiro meters credits, not tokens)
- `Kiro CLI` — AWS's terminal coding agent (tokens estimated from the session message log)
- `Devin CLI` — Cognition's terminal coding agent
- `Hermes` — Hermes Agent
- `Windsurf` — Windsurf editor (running sessions discovered via Windsurf integration; file fallback available from local Cascade data)
- `Visual Studio` — Visual Studio IDE (2022+); token counts are **estimated** from prompt and response text length

---

## Copilot Fluency Score

The extension includes a **Copilot Fluency Score** dashboard that evaluates your GitHub Copilot proficiency across 6 categories with 4 stages each (Skeptic → Explorer → Collaborator → Strategist).

**Categories Evaluated:**
- 💬 **Prompt Engineering**: How you structure prompts and use modes
- 📎 **Context Engineering**: Your use of context references
- 🤖 **Agentic**: Agent mode and autonomous feature usage
- 🔧 **Tool Usage**: Built-in tools and MCP server integration
- ⚙️ **Customization**: Repository customization and model selection
- 🔄 **Workflow Integration**: Regular usage and mode diversity

![Fluency Score](https://raw.githubusercontent.com/rajbos/ai-engineering-fluency/main/docs/images/05%20Fluency%20Score.png)

**Fluency Level Viewer (Debug Mode)**

A debug-only tool that displays all fluency score rules, thresholds, and tips for each category and stage.

- **Access**: Only available when a VS Code debugger is active
- **Features**: View all stage requirements and advancement tips for each category
- **Use Cases**: Test scoring logic, debug scoring issues, plan improvements

For detailed scoring rules, see [Fluency Levels Documentation](https://github.com/rajbos/ai-engineering-fluency/blob/main/docs/FLUENCY-LEVELS.md).

**Local View Regression (Debug Mode)**

A debug-only regression helper that opens the main local views in the Extension Development Host and reports whether each webview rendered non-empty content.

- **Access**: Run `AI Engineering Fluency: Run Local View Regression (Debug Only)` from the Command Palette while debugging the extension
- **Data Source**: Uses your real local session data first; if none is found, it falls back to the bundled sample session fixtures under `vscode-extension/test/fixtures/sample-session-data/chatSessions`
- **Coverage**: Details, Chart, Usage Analysis, Fluency Score, Environmental Impact, Diagnostics, and Fluency Level Viewer
- **Output**: Shows a pass/fail summary in the extension output channel and leaves the opened views visible for quick manual inspection
- **Note**: Team Dashboard is intentionally skipped because it requires a configured backend

---

## Usage Analysis Dashboard

The extension includes a comprehensive usage analysis dashboard that helps you understand how you interact with GitHub Copilot.

**Tracked Metrics:**

- **Interaction Modes**: Ask (chat), Agent (autonomous tasks)
- **Context References**: `#file`, `#selection`, `#symbol`, `#codebase`, `@workspace`, `@terminal`, `@vscode`
- **Tool Calls**: Functions and tools invoked by Copilot
- **MCP Tools**: Model Context Protocol server and tool usage

**To access the dashboard:**

1. Click the status bar item to open the details panel
2. Click the **"📊 Usage Analysis"** button
3. Or use the Command Palette: `AI Engineering Fluency: Show Usage Analysis Dashboard`

For detailed information about the metrics, see [Usage Analysis Documentation](https://github.com/rajbos/ai-engineering-fluency/blob/main/docs/USAGE-ANALYSIS.md).

---

## Diagnostic Reporting

Generate a diagnostic report to help troubleshoot issues. The report includes:

- Extension and VS Code version information
- System details (OS, Node version, environment)
- GitHub Copilot extension status and versions
- Session file discovery results (locations only, no content)
- Aggregated token usage statistics
- Cache performance metrics

**To generate a diagnostic report:**

1. Click the status bar item to open the detailed view
2. Click the **"Diagnostics"** button at the bottom
3. Review the report in the new panel
4. Use the **"Copy to Clipboard"** button to copy the report for sharing
5. Use the **"Open GitHub Issue"** button to submit an issue with the report

Alternatively, use the Command Palette:
- Press `Ctrl+Shift+P` / `Cmd+Shift+P`
- Type `AI Engineering Fluency: Show Diagnostics`

> **Note**: The diagnostic report does not include any of your code or conversation content. It only includes file locations, sizes, and aggregated statistics.

---

## Cloud Backend (Azure Storage)

The cloud backend is **disabled by default**. When enabled, the extension periodically uploads daily aggregates to Azure Storage Tables and queries them for cross-device reporting.

### Session Log Upload (Optional)

The extension can also upload your local session log files to Azure Blob Storage. This enables:
- **Team collaboration**: Share logs with your team for analysis
- **Persistent storage**: Keep logs beyond local VS Code limits
- **Coding agent access**: Make logs available to GitHub Copilot Coding Agent as reference material

To enable log file uploads:
```json
{
  "aiEngineeringFluency.backend.blobUploadEnabled": true,
  "aiEngineeringFluency.backend.blobContainerName": "copilot-session-logs",
  "aiEngineeringFluency.backend.blobUploadFrequencyHours": 24
}
```

See [Blob Upload Guide](https://github.com/rajbos/ai-engineering-fluency/blob/main/docs/features/BLOB-UPLOAD.md) for detailed setup instructions and security considerations.

### Authentication

- **Recommended**: Entra ID (Azure RBAC) using `DefaultAzureCredential` (Azure CLI / VS Code Azure Account / Managed Identity)
- **Advanced**: Storage Shared Key (stored in VS Code SecretStorage, per-machine, does not sync)

### Required Azure Roles

Data-plane (tables):
- **Storage Table Data Contributor** (sync/write)
- **Storage Table Data Reader** (read-only reporting)

Management-plane (wizard/provisioning):
- **Contributor** (or a more scoped role) at subscription or resource group scope

> Important: management roles do not automatically grant data-plane access.

### Team Sharing

To share usage with team members, configure all participants to point at the same Azure Storage account and `datasetId`.

- **Team lead / admins**: provision the storage account and tables, and grant data-plane roles
- **Contributors (writers)**: need **Storage Table Data Contributor** to upload aggregates
- **Readers (reporting)**: can be granted **Storage Table Data Reader** for read-only reporting
- **Privacy guardrail**: per-user identity is only included when the developer has explicitly enabled team sharing

### Commands

- `AI Engineering Fluency: Configure Backend` — guided setup wizard for Azure resources and settings
- `AI Engineering Fluency: Copy Backend Config` — copies shareable config without secrets
- `AI Engineering Fluency: Export Current View` — exports filtered backend/local view as JSON

Shared Key management (only if using shared-key auth):
- `AI Engineering Fluency: Set Backend Shared Key`
- `AI Engineering Fluency: Rotate Backend Shared Key`
- `AI Engineering Fluency: Clear Backend Shared Key`

Other:
- `AI Engineering Fluency: Ask About Usage`

### Backend Settings Configurator

Use **AI Engineering Fluency: Configure Backend** to open the settings panel with five sections: Overview, Sharing, Azure, Advanced, and Review & Apply.

**Privacy profiles** (Sharing section):
- **Off** – All data stays local; nothing syncs to Azure
- **Solo** – Private cloud storage; only you can access your data
- **Team Anonymized** – Hashed workspace/machine IDs; no names stored
- **Team Pseudonymous** – Stable alias (e.g., "dev-001") with hashed IDs; no real names
- **Team Identified** – Team alias or Entra object ID included; full workspace names available

**Guided setup workflow:**
1. Run **AI Engineering Fluency: Configure Backend** command
2. Navigate to Sharing section to choose your privacy profile
3. Go to Azure section, enable backend, and use **Open configure walkthrough** to provision Azure resources
4. Advanced section sets dataset ID and lookback days (7/30/90)
5. Review & Apply confirms your changes with explicit consent for privacy upgrades
6. Click **Save & Apply** to enable backend sync

---

## Performance Optimization

The extension uses intelligent caching to improve performance:

- **File Modification Tracking**: Only re-processes session files when they have been modified since the last read
- **Efficient Cache Management**: Stores calculated token counts, interaction counts, and model usage data for each file
- **Memory Management**: Automatically limits cache size to prevent memory issues (maximum 1000 cached files)

---

## Known Issues

- Numbers shown use **actual token counts** from the LLM API when available (e.g. Copilot Chat JSONL sessions, OpenCode sessions, and Pi CLI sessions). When actual token data is not available, the extension falls back to **estimates** computed from text in the session logs.
- If you use multiple machines (or multiple VS Code profiles/windows), local-only mode will only reflect what's on the current machine. The cloud backend improves cross-device coverage.
- Premium requests (AI Credits) used outside this machine's session logs, such as on other machines, github.com chat, code review or the cloud agent, are known only as one monthly total from GitHub's quota API. They are added to the month's Copilot cost as untracked usage, not attributed to a session or model; the credit ledger on Usage Analysis → GitHub → Billing can split them per day.
- Dev Containers: Copilot Chat session logs are written to the host machine's user profile (outside the container). The extension currently does not read from host paths, so token tracking will not work inside a Dev Container. Run VS Code locally (outside the container) or mount the host user data directories into the container at the expected locations.
- Windows with WSL: On Windows the extension also reads Claude Code, Codex CLI, Copilot CLI and Mistral Vibe session files (including Agent of Empires sandbox stores under `~/.vibe/sandbox-v2/`) from WSL distros that are **already running**, via `\wsl.localhost\<distro>`. A stopped distro is never started or read; start it (or run any command in it) and refresh. Docker Desktop's internal distros are skipped. Turn this off with the `aiEngineeringFluency.wsl.scanRunningDistros` setting (or set the `AI_ENGINEERING_FLUENCY_WSL=0` environment variable). Other tools (VS Code Chat, OpenCode, ...) are only seen when they run in the same environment as the VS Code host. For those, either run VS Code from within WSL using the [Remote - WSL extension](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-wsl) (recommended), or run all tools natively on Windows. See the [VS Code WSL documentation](https://code.visualstudio.com/docs/remote/wsl) for setup instructions.
- Windsurf sessions are surfaced as virtual `windsurf://trajectory/...` entries. Their underlying `.pb` Cascade files are binary protobuf data, so the text log viewer reveals the backing file instead of rendering the session as plain text.

> **⚠️ Warning**
>
> Some discovery paths for session logs can vary by OS and editor variant. If you run into missing session files on your platform, please open an issue with a diagnostic report.
