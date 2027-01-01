---
title: Private-repository usage sync
description: Design for collecting usage from containers and other machines in a private GitHub repository the user owns
lastUpdated: 2027-01-01
status: in progress
version: 0.8
---

# Private-repository usage sync

People who run Claude Code or GitHub Copilot CLI in containers have their usage spread over
machines that may not exist tomorrow. This design collects it in **a private GitHub repository
the user owns**: no server to run, no cost, and nobody else's infrastructure.

> **Status: steps 1 and 2 of the [build order](#build-order) are done.** The CLI's
> [`sync` command](../cli/README.md#sync--sync-to-a-private-repository) uploads usage and
> `sync report` shows all environments together, as does the **Environments** tab of the VS Code
> extension's Diagnostic Report. The extension can also upload the machine it runs on. Parts marked _(planned)_ do not work today.

## How it works

```
container A ─┐  statusline / after each turn / session end / container stop
container B ─┼──► one JSON file per environment per month ──► private GitHub repo
laptop      ─┘                                                      │
                          any machine: combined view ◄──────────────┘
```

- **One writer per file:** `usage/v1/<environment-id>/<yyyy-mm>.json`. Environments never edit
  each other's files. The CLI itself never deletes one.
- **GitHub's contents API, not a git clone.** One small HTTPS request fits in a shutdown window
  and needs no git in the container.
- **Upload only when something changed**, at most every 15 minutes from the statusline. Session
  end and container stop skip that wait.
- **Writes to one branch can collide.** On a conflict, read the file's current `sha` and retry.

### What is stored

One row per session and day: tokens, interactions, cost (exact Copilot billing when the session
recorded it, else an estimate), reasoning tokens, the editor or CLI, tokens per model with its cache
reads and writes, plus

| Field | Why |
|---|---|
| Repository (normalized git remote) | `/workspaces/foo` and `C:\code\foo` count as one repository |
| Environment name and type (`local`, `wsl`, `container`, `devcontainer`, `codespace`, `ci`) | Split usage by where it ran. Stored once per file |
| Session ID, hashed | Removes duplicates, see below |
| Session title | Recognize a session that ran elsewhere. Claude Code only, see below |
| Time of the last activity | Sort sessions |
| Parent session ID, hashed, for sub-agents | Count a sub-agent as part of its session |
| Kind of task, as shares of the session | Chart by task, and the report |
| Lines of code added and removed | Chart by lines, and the report. Absent when the tool's log does not show its edits |
| Calls per tool, MCP tools included | See which tools the other environments use |

Prompts, responses, file names and local paths are never stored.

**Tool names:** only the name and how often it was called, never what it was called with. The name of an
MCP tool has the name of its server in it, as `mcp__<server>__<tool>`, and that can say what you work with
or for whom. Slash commands are left out: the logs keep them next to the tools, but the user made up their
names. Lines are not split by language.

**Titles:** a title is the name Claude Code generated or the user chose. A generated one can say what
a prompt was about, so `AI_ENGINEERING_FLUENCY_SYNC_TITLES=off` leaves titles out. Other tools' titles
are not uploaded: several fall back to the first words of the prompt.

**Compatibility:** the title and the fields after it are optional, and the file version stays 1. They are stored
on the row of the session's last day only, so a new turn does not rewrite older months. A client that
does not know them keeps them for sessions it does not have itself, and drops them for its own. A
newer client adds them for every session whose log still exists, at its first sync.

Reasoning tokens and the one-hour part of the cache writes were added later in the same way. Without the
latter, a cost calculated again from a row is too low: those writes cost more. Kind of task, lines and tool
calls came after that. They are of the whole session, so they are stored like the title. The CLI has to
analyze each session once for them, and keeps the result in its session cache.

### Rules that prevent wrong totals

1. **Take each session from one environment when reading**: the one with the highest total for it,
   with all its days. Comparing per day is not enough: days follow each machine's own time zone,
   and containers usually run in UTC, so one session can be dated differently on each side. A
   container that mounts the host's `~/.claude`, or keeps it in a volume across rebuilds,
   reports the same sessions under a second environment.
2. **Never drop a stored session because it is gone locally.** Transcripts get cleaned up, and
   a rebuilt container starts empty. A session that is still there replaces all its stored rows,
   in every month: without local state, each month that has a file is checked once.

### Reading it back

`src/usageSyncReport.ts` does this for any host. The CLI's `sync report` and the VS Code extension use it.

- One request lists all files with their content hash (`git/trees`). Only files whose hash changed are
  fetched. The copy is kept in `usage-sync-remote.json`, and is used as it is when GitHub cannot be reached.
- This machine's part is not taken from the repository as it is: its current sessions replace the
  uploaded ones, and uploaded sessions whose logs are gone are kept. So it is up to date before a
  sync, and never added to itself. Then rule 1 applies over all environments.
- A file that cannot be read, for example from a newer version, keeps its last readable content and is
  reported.
- The report also says when each environment last uploaded, so a sync that stopped working is noticed.
- The report has the lines of code and tool calls per environment, the usage per kind of task and the calls
  per tool. Lines and calls are not dated, so they count on the session's last day. Usage uploaded without a
  kind of task is listed as such.
- Fluency scores of other environments are not available: what they need is not uploaded.

#### In the VS Code extension

- **Off by default.** The user setting `aiEngineeringFluency.usageSync.repository` turns it on. A workspace
  cannot set it. GitHub is asked while the Environments tab of the Diagnostic Report is used, and in the
  background for the totals, see below.
- **Setup in the tab.** Without the setting the tab explains the setup and asks GitHub for nothing.
  **Choose repository…** asks for the sign-in, lists the user's own private repositories (or takes a typed
  name), checks that the repository is private with the check `sync` uses, and writes the setting at user
  level. Cancelling, or a repository that fails the check, saves nothing. There is no tab with sample data.
- **Credential:** VS Code's GitHub session with the `repo` scope. It is found silently; VS Code asks for
  approval only after a click on **Choose repository…** or **Allow access to the repository**. The token is not stored or logged. That
  scope can do more than read this repository, but VS Code offers no narrower one for private repositories.
- **This machine's rows** come from the sessions the extension already parsed, built by the same code the
  CLI uploads with (`src/usageSyncRows.ts`).
- **Which environment this machine is:** detected as in the CLI (`src/usageSyncEnvironment.ts`). VS Code may
  not see a name that is only set in a shell profile. If the detected environment is not in the repository,
  the one of the last `sync` from this machine is used, so it is not listed twice.
- The copy for offline use is a file of its own in the extension's global storage folder.

#### In the extension's totals

`src/usageSyncTotals.ts` adds the sessions of other environments to the status bar, its tooltip, Details,
Environmental Impact, the budgets and the Chart; `syncedTotals.ts` in the extension supplies them.

- **On once a repository is chosen.** `aiEngineeringFluency.usageSync.includeInTotals`, or the button in the
  tab, turns it off. A workspace cannot set it. Not with sample data.
- **What counts:** every session in the repository, each from one environment (rule 1), except those this
  machine has itself: in its session cache, or kept from logs that were deleted. So this machine's own
  upload is never added to its own numbers. Details and the tooltip show the added part on a line of its own.
- **Keeping it current:** after a refresh and the upload, the window that led it asks GitHub, at most every
  15 minutes for all windows together. The sign-in is only found silently, and nothing is asked after the
  user disconnected GitHub. The new numbers show at the next refresh.
- **Cost:** the uploaded one for Copilot, because it has the exact billing. For other tools it is calculated
  from the models, as for local sessions.
- **Chart by task and by lines of code:** from the uploaded shares and lines, in the same way as for local
  sessions. A session uploaded without them counts in the other charts only. By language has no synced lines.
- **Local on purpose:** the stored per-day numbers, and so Efficiency, the comparison with a team server and
  the badge, plus Usage Analysis (except the month's Copilot cost it compares with GitHub's) and the fluency
  score. They need detail that is not uploaded, or are about
  this machine. Uploads to a team server or Azure read the session files, so a synced session is never sent on.

### Uploading from the VS Code extension

`src/usageSyncUpload.ts` does the upload for both hosts; `usageUploader.ts` in the extension starts it.

- **A switch of its own.** `aiEngineeringFluency.usageSync.upload`, off by default. Choosing a repository
  only reads. It is a user setting that a workspace cannot set, and Settings Sync does not copy it: each
  machine is turned on by itself. The tab says what is uploaded next to the button. No upload with sample
  data, or after the user disconnected GitHub.
- **When:** after a refresh, at most every 15 minutes, in the window that led the refresh. Other windows can
  still hold an older reading of a session.
- **Credential:** the same GitHub session as the tab, only found silently. Without one nothing is recorded,
  so the CLI does not have to wait. A failed upload does not make the CLI wait either; VS Code itself tries
  again after 15 minutes.
- **One environment per machine.** Both hosts use the installation ID, state file and lock of the CLI. The
  lock keeps its format, a plain process ID, because released CLI versions take over any other. If VS Code
  detects another environment than the last sync from this machine used, it continues under that one,
  unless its type differs (a container with the host's data folder mounted).
- **Same rows.** Title, last activity, editor and repository follow the same rules in both hosts
  (`src/usageSyncRows.ts`). A session without dated usage counts on the day of its last activity. The
  numbers can still differ for some sessions, for example because one host parsed them with an older
  version. So **each host compares its rows with its own last upload**, not with
  the other's: a session both read differently is written once by each, and then left alone.
- **An older CLI** (0.10.0) knows no titles and drops the extension's part of the state. When it uploads a
  month again, titles disappear, and the extension puts them back at its next upload. That stops once no
  session in that month changes. Released versions cannot be changed, so the advice is to update the CLI.
- **Titles:** `aiEngineeringFluency.usageSync.uploadTitles` turns them off. Each host stores that choice in
  the state, and a title is only uploaded when every host allows it: VS Code may not see
  `AI_ENGINEERING_FLUENCY_SYNC_TITLES`.
- **Known limit:** a name that is only set in a shell profile is unknown to VS Code until the CLI has synced
  once. Uploading from VS Code first creates an environment under the hostname.

## When to sync

No single trigger is enough, because a container can be killed without warning. Use them together:

| Trigger | Claude Code | Copilot CLI | Survives `docker kill`? |
|---|---|---|---|
| After each turn | `Stop` hook | `agentStop` hook | **Yes**, up to the last successful upload |
| Statusline refresh | `statusLine` | `statusLine` | Yes, up to the last successful upload |
| Session end | `SessionEnd` hook | `sessionEnd` hook | No |
| Container stop | Entrypoint wrapper | Entrypoint wrapper | No |
| Next start | `postStartCommand` | `postStartCommand` | Only if the container still exists |

**The after-each-turn hook is the one to rely on.** The rest shorten the gap.

Only uploaded usage is safe. The turn hook and the statusline skip a run within 15 minutes of the
last attempt, so a container that is killed and removed can lose about the last 15 minutes, or more
if uploads were failing. Adding `--now` to the turn hook uploads after every turn, at the cost of a
commit per turn.

### Claude Code

In `~/.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "ai-engineering-fluency sync --quiet", "async": true }] }
    ],
    "SessionEnd": [
      { "hooks": [{ "type": "command", "command": "ai-engineering-fluency sync --now --quiet", "timeout": 15 }] }
    ]
  }
}
```

- `SessionEnd` hooks share a **1.5-second budget** by default. A `timeout` in the settings file
  raises it, up to 60 seconds. A timeout set by a *plugin* does not, so a plugin would need
  `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`.
- Do not make `SessionEnd` `async`: with `claude -p`, background hooks still running at exit are
  killed.
- The [hooks reference](https://code.claude.com/docs/en/hooks) does not say whether `SessionEnd`
  runs when the process is killed. Assume it does not.

### GitHub Copilot CLI

In `~/.copilot/hooks/fluency-sync.json` (or `$COPILOT_HOME/hooks/`):

```json
{
  "version": 1,
  "hooks": {
    "agentStop": [
      { "type": "command", "command": "ai-engineering-fluency sync --quiet --detach", "timeoutSec": 5 }
    ],
    "sessionEnd": [
      { "type": "command", "command": "ai-engineering-fluency sync --now --quiet --detach", "timeoutSec": 5 }
    ]
  }
}
```

- When the CLI quits, `sessionEnd` hooks share a
  [1.5-second limit even if `timeoutSec` is longer](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-hooks).
  Unlike Claude Code, no way to raise it is documented.
- Hooks run synchronously, so `--detach` starts the upload in its own process and returns at
  once. If the CLI is the container's main process, the container stops with it and the detached
  upload dies too. That is why `agentStop` matters most here.
- `statusLine` in `~/.copilot/settings.json` accepts a `refreshInterval` in seconds
  ([reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference)),
  so it can also sync on a timer.

## Final push when a container stops

**Possible with `docker stop`, not with `docker kill` or `docker rm -f`.**

- `docker stop` sends SIGTERM to the main process, then SIGKILL after
  [10 seconds](https://docs.docker.com/reference/cli/docker/container/stop/) (Linux containers).
  `--stop-timeout` on `docker run` changes that.
- `docker kill` and `docker rm -f` send SIGKILL, which no process can catch.
- Only the **main process** gets the signal. A hook or background script never sees it, so the
  main process has to be a wrapper:

```sh
#!/bin/sh
# fluency-entrypoint: run the given command, then sync once when it ends or the container stops.
final_sync() { timeout 6 ai-engineering-fluency sync --now --quiet; }
on_stop() {
  trap '' TERM INT
  kill -TERM "$child" 2>/dev/null
  ( sleep 3; kill -KILL "$child" 2>/dev/null ) &   # do not let a stuck command use up the time
  wait "$child"
  final_sync
  exit 143
}
"$@" &
child=$!
trap on_stop TERM INT
wait "$child"
status=$?
final_sync
exit "$status"
```

The order matters: the command stops **first**, so usage it writes while shutting down is part of
the final upload. It gets 3 seconds and the upload 6, which fits Docker's default 10. With a longer
`--stop-timeout`, raise the 3 seconds first.

The signal handling was tested in a plain shell with a stand-in for `sync`, not yet in a container.

| Setup | What to do |
|---|---|
| Plain Docker, long-running main process | Use the wrapper as `ENTRYPOINT`, with `--stop-timeout 20` |
| Plain Docker, CLI is the main process (`docker run -it … claude`) | Not this wrapper: it puts the CLI in the background, away from the terminal. Use `sh -c 'claude; ai-engineering-fluency sync --now'`, which covers a normal exit but not `docker stop` |
| VS Code dev container | [No lifecycle command runs on stop](https://containers.dev/implementors/json_reference/). Set `"overrideCommand": false` and use the wrapper, or rely on the turn hook plus `postStartCommand` |
| GitHub Codespaces | No stop hook is documented. A stopped codespace keeps its files, so `postStartCommand` catches up. A deleted one has only what was already pushed |

## Signing in from the container

The container needs permission to write to **one** repository. It does not need a full `gh`
login, and usually not a token either.

| Where it runs | Recommended | User sets up |
|---|---|---|
| VS Code dev container | The host's git credentials | **Nothing**, if git over HTTPS already works on the host: the extension [shares the credential helper](https://code.visualstudio.com/remote/advancedcontainers/sharing-git-credentials). Not available when the container runs without VS Code |
| Codespaces | A Codespaces user secret holding a fine-grained token | Once per account; select which repositories may use it |
| Codespaces, same owner | The codespace's own token | Grant the usage repository `contents: write` under `customizations.codespaces.repositories`. Applies to new codespaces only |
| Plain Docker, CI, remote hosts | Fine-grained token in an environment variable | One token |

**The fine-grained token:** resource owner = the user, *Only select repositories* = the usage
repository, permission *Contents: Read and write*, with an expiry date. If it leaks, it exposes
usage numbers and nothing else.

Pass it by name, so the value stays out of the shell history:

```sh
docker run -e AI_ENGINEERING_FLUENCY_SYNC_TOKEN my-image
```

Do not use these:

- **`GH_TOKEN` or `GITHUB_TOKEN` for the sync token.** Copilot CLI
  [prefers those over its saved login](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli),
  so a token limited to the usage repository would break Copilot. Hence the separate variable.
- **A `gh` login in the container, or the host's `gh` config mounted into it.** It works, but
  that token can usually reach all of the user's repositories, and so can any agent running in
  the container. Without a credential store, `gh` also keeps it in a plain text file. Use it only
  as an explicit choice.
- **Deploy keys.** They are limited to one repository but never expire.

Order in which `sync` looks for a credential, read again on every run and **never saved by us**:
`AI_ENGINEERING_FLUENCY_SYNC_TOKEN`, then `git credential fill` with prompts disabled. If neither
gives one, `sync --quiet` skips silently; without `--quiet` it says so. Showing in the statusline
that sync is off is _(planned)_.

## Setup, as the user sees it

1. On the host: `ai-engineering-fluency sync setup` _(planned)_ creates the private repository with
   the user's own `gh` login and prints the snippet for their kind of container. Until then, create
   an empty private repository on GitHub.
2. In the container: set `AI_ENGINEERING_FLUENCY_SYNC_REPO=<owner>/<repo>` and, only where the
   table above says so, the token.
   `AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT` gives the environment a fixed name. Without it, a
   container is named after its hostname, so every rebuilt container becomes a new environment.
   Hostnames are not unique (WSL has the one of Windows), so an unnamed environment also gets a
   random ID, kept in `usage-sync-id`. A chosen name must be unique within the repository.
3. `ai-engineering-fluency sync install-hooks` _(planned)_ adds the hooks and statusline. A dev
   container Feature can do this together with installing the CLI. Until then, add the hooks above
   by hand.

## Safety rules

- Refuse to upload unless GitHub reports the repository as **private**, checked before the
  first upload of every run. `internal` repositories are refused too: a whole enterprise can read
  them.
- Uploads only go to `api.github.com`. The host cannot be configured.
- The destination comes from the user's own config or environment, never from a file in the
  repository being worked on.
- `sync` never fails or delays the CLI that called it: no prompts, short timeouts, exit code 0
  from hooks.
- The token never appears in logs, the statusline or error messages.

## Build order

1. **Done:** `sync` with the file format, merge rules and credential lookup, plus tests.
2. **Done:** combined view, in the CLI (`sync report`) and the VS Code extension (Environments tab), and
   in the extension's totals.
3. `sync setup` and `sync install-hooks`.
4. Dev container Feature with the entrypoint wrapper, tested against `docker stop`.

## Decisions

- **Per-session rows are fine in the user's own repository.** They make deduplication reliable.
  The team server stays daily-only.

## Open questions

- Can `postStartCommand` and hooks reach VS Code's shared git credentials after VS Code
  disconnects? Needs a test.
