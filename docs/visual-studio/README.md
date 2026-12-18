# AI Engineering Fluency — Visual Studio Extension

![AI Engineering Fluency](https://raw.githubusercontent.com/rajbos/ai-engineering-fluency/main/assets/AI%20Engineering%20Fluency%20-%20Transparent.png)

Tracks your GitHub Copilot token usage directly inside Visual Studio 2022+. Reads local Copilot Chat session files and displays usage statistics in a dedicated tool window.

> **Status**: Early access / active development. Core tracking is functional; some features available in the VS Code extension are still in progress.

## Install

The extension will be published to the [Visual Studio Marketplace](https://marketplace.visualstudio.com/vs). Until then, build from source (see [Contributing](../../CONTRIBUTING.md)).

---

## Features

- Token usage tracking from Visual Studio Copilot Chat session files
- Today's and monthly token counts displayed in a tool window
- Per-model usage breakdown

> **Note on token counts**: Visual Studio Copilot Chat session files store prompts and responses as plain text but do not include the actual LLM token counts used by the API. All numbers shown are **estimated** from prompt and response text length using model-specific character-to-token ratios.

---

## Screenshots

Features:

1. Toolbar with found token counts in the format `X | Y`
Which is today: X tokens | last 30-days: Y tokens

![Screenshot of the toolbar](https://raw.githubusercontent.com/rajbos/ai-engineering-fluency/main/docs/images/VS-Toolbar.png)

2. Detailed usage breakdown in the tool window, showing estimated tokens by model and date.

![Screenshot of the tool window](https://raw.githubusercontent.com/rajbos/ai-engineering-fluency/main/docs/images/VS-Overview.png)
---

## Supported VS Versions

- Visual Studio 2022 (v17.x and later)

---

## Session File Location

Visual Studio Copilot Chat stores session files in:

```
<solution folder>\.vs\<solution name>.<ext>\copilot-chat\<hash>\sessions\<uuid>
```

Chats started without a solution open have no `.vs` folder to live in, so Visual Studio
keeps them in its own AppData folder instead:

```
%LOCALAPPDATA%\Microsoft\VisualStudio\<version>\VSGitHubCopilot\copilot-chat\<hash>\sessions\<uuid>
```

Both use the same MessagePack format. The extension automatically discovers sessions under
the `.vs` folder for each open solution and under the `VSGitHubCopilot` AppData folder.

---

## Known Limitations

- Token counts are **estimated**, not actual LLM API counts. See the note above.
- Features available in the VS Code extension that are not yet available here:
  - **Cloud backend (Azure Storage sync).** The extension has no backend or sign-in
    path of its own — `backendConfigured` is only relayed from the CLI payload, so
    anything that needs GitHub auth or synced team data is unavailable.
  - **Views not shipped by this host**: Team Dashboard,
    Log Viewer and What's New. (Show Team Dashboard falls back to the details
    view.)
  - **Export dropdown (image / PDF / PPTX) and Share to Issue** on the Fluency
    Score view. Social sharing itself *is* supported — the LinkedIn, Bluesky and
    Mastodon buttons are handled by the Visual Studio host.
  - Sections, tabs and controls that need VS Code settings, GitHub sign-in or data
    the bundled CLI does not produce are hidden on the views that do ship:
    - **Usage Analysis Dashboard**: the Repository PRs and Cloud Agent tabs and the
      Missed Potential and Repository Hygiene sections. Insights are read-only:
      the mark-done, snooze and dismiss buttons are hidden, as are the "open file"
      links in the Workspace Health tab.
    - **Diagnostics**: the tabs and buttons that depend on VS Code settings, GitHub
      sign-in or per-session data. The diagnostic report (copy to clipboard, open
      a GitHub issue), the searched session folders and the cache details are shown.
    - **Fluency Score**: the VS Code Marketplace MCP discovery button.
    - **Efficiency**: the TTFT tab and the Value tab's Repository PRs hint (it has
      no pull-request data).
  - **Some controls render but do nothing.** Unlike the surfaces above these are
    not hidden, and the host has no handler for the commands they post:
    - The **Worktrees** tab on the Usage Analysis Dashboard. `scanWorktrees`,
      `pickWorktreeRoot`, `deleteWorktree` and the cleanup commands are all
      unhandled, so scanning, picking a root and deleting are no-ops.
    - On the **Workspace Health** tab, the Tool Curation section's "open" links
      (`openFile`, `openFileFromList`, `manageExtension`, `openAgentPlugins`), and
      on the **Tools & Integrations** tab the suppress-tool control
      (`suppressUnknownTool`). Suppressing a tool updates the view but is not
      persisted.

  The Usage Analysis Dashboard (including its Insights, Recent Sessions and
  Workspace Health tabs), the AI Engineering Fluency Score and its Scoring Guide
  **are** available in Visual Studio, along with the details, chart (including By
  Repository), efficiency, environmental impact, diagnostics and Work views.

  - The Efficiency view loads its data on first open, which can take a minute or
    more on a long history; behavior signals (lines changed, retries, apply rate)
    cover the last 90 days, while tokens, cost and sessions cover up to a year.
  - The **Work** view (sessions grouped by pull request, issue or branch) is
    reached from the "Work" button in every view's toolbar; its header has a
    "Details" button to go back. It opens straight away and shows "scanning"
    while the bundled CLI groups the last 30 days of sessions, which can take
    several minutes on a long multi-editor history; a result younger than five
    minutes is reused, and an older one stays on screen during the rescan.

---

## Feedback

Please open an issue on [GitHub](https://github.com/rajbos/ai-engineering-fluency/issues) for bugs or feature requests specific to the Visual Studio extension.
