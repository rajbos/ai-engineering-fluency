# Cloud Agent Cost — per-repository AI credits

The **Cloud Agent** tab shows what Copilot's cloud agent cost, broken down per repository. This
page explains where that data comes from, why it is the only per-repo cost we can get, and how the
hourly snapshot works.

## Why the agents API and not the billing API

The extension already reads overall usage and quota from the Copilot internal API. That gives a
total, not a breakdown: usage that happens outside an editor — cloud agent runs, Copilot code
review — is billed to the *user*, never to a repository.

GitHub's official billing endpoints do not close that gap for a normal user:

| Endpoint | Per repo? | Usable here? |
|---|---|---|
| `/users/{user}/settings/billing/usage` | `repositoryName` field exists | Only for individually-purchased Copilot plans, and AI-credit usage is attributed to the user, not a repo. Needs a classic PAT — fine-grained tokens are rejected — so a VS Code auth session can't call it. |
| `/users/{user}/settings/billing/ai_credit/usage` | No | Exact per-model credit totals, but no repository dimension at all. |
| `/organizations/…` and `/enterprises/…` variants | Partly | Require org owner / billing manager / enterprise admin. |
| `/orgs/{org}/copilot/metrics/reports/repos-1-day` | Yes, activity only | Per-repo pull request activity, no credits; org admin only. |
| GraphQL | No | No AI-credit or premium-request fields exist. |

What *is* available to any signed-in user is the **agent tasks API**, which reports billing units
per session, and each session belongs to a repository:

```
GET /agents/tasks                  → the user's tasks across all repositories
GET /agents/tasks/{task_id}        → sessions[], each with { model, usage: { type, amount } }
GET /agents/repos/{owner}/{repo}/tasks[/{task_id}]  → the same, scoped to one repository
```

`usage.type` is `ai_credits` (amount in **nano-credits** — divide by 1,000,000,000) for sessions
since June 2026, or `premium_requests` (a plain, possibly fractional count) for older ones. The
live API has also been observed reporting the amount as `usage.credits`, so both spellings are
read (see `readSessionUsage` in `vscode-extension/src/agentSessionsService.ts`).

## Two sources, merged

`collectAgentSessions()` combines:

1. **Workspace repositories** — discovered from the git remotes of open folders. The repo-scoped
   listing also surfaces tasks *other people* started in those repos.
2. **The account-wide listing** (`/agents/tasks`) — tasks the signed-in user started anywhere,
   including repos that are not checked out locally and ad-hoc sessions started from cloud chat
   that have no repository at all. Those land in a "no repository (cloud chat)" row.

Tasks are deduplicated by task ID before any detail call, so a task visible in both listings is
counted once. Repositories found only through the account listing are labelled *(not in workspace)*.

If the account-wide listing fails (for example, a token without the "Agent tasks" permission), the
tab degrades to the workspace repositories and says so.

### Resolving the account-wide listing's bare repository ID

The account-wide `/agents/tasks` listing does **not** return an `owner/repo`, a `full_name`, or an
`html_url` for a task's repository — only `repository: { id: <number> }`. Without a further lookup,
every task from this listing would incorrectly land in the "no repository" bucket even when it
clearly belongs to a real repo.

`collectAgentSessions()` resolves this by calling `GET /repositories/{id}` for each distinct
repository ID it can't otherwise resolve, before building any rows. The result is cached per ID for
the pass (many tasks in the same repo share one ID) and the number of lookups is capped
(`MAX_REPO_ID_LOOKUPS_PER_REFRESH`) to bound API usage; any IDs left over stay unresolved for this
pass and are retried on the next hourly refresh.

## Cost control: one hourly snapshot, one window

Collecting the data costs one list call per repository, one for the account, one repository-ID
lookup per distinct unresolved repo, and one detail call per task, so it is deliberately rationed:

- **Cached on disk** in the extension's global storage
  (`agenttasks_<cacheId>.snapshot.json`), shared by every VS Code window of that edition —
  see `vscode-extension/src/agentTasksCache.ts`.
- **Refreshed at most once an hour** (`AGENT_TASKS_REFRESH_INTERVAL_MS`). Opening the tab renders
  the snapshot immediately and never triggers an API call while it is fresh.
- **Refreshed by a single window.** The refresh runs behind the `agenttasks` file lock, and is
  kicked off from the leader-elected cache refresh cycle — so it also runs shortly after the
  extension starts. Other windows read the snapshot the leader wrote; a heartbeat keeps the lock
  alive so a slow API pass is never mistaken for a stale lock.
- **Capped at `MAX_TASK_DETAILS_PER_REFRESH` detail calls** per pass. Tasks whose `updated_at` still
  matches the cached record are served from the cache and cost nothing, so the budget is spent on
  recently invalidated work: new, changed, uncacheable and previously failed tasks, newest first.
  Repositories with tasks left over are flagged, and their totals are shown as lower bounds.

The tab always states how old the snapshot is, when the next refresh becomes due, whether it is
revalidating, and whether the figures are a lower bound — and offers a **Refresh now** action that
bypasses the hourly TTL (but not the cross-window lock or a short cooldown).

The per-task records behind that reuse — what they hold, how they are scoped to one account and
host, how they are bounded and evicted, and what happens on Clear Cache or sign-out — are documented
in [GITHUB-ACTIVITY-CACHE.md](GITHUB-ACTIVITY-CACHE.md).

## Cloud agent credits in the Copilot cost

GitHub's monthly AI-credit quota counts cloud agent runs, but they never appear in local session
logs, so the "GitHub Copilot" cost computed from those logs alone always fell short of the quota.
The snapshot therefore keeps each task's credits split by the UTC month each session was created in
(`creditsByMonth` on the task aggregate, repo row and result), and the extension adds the current
month's bucket to the month's GitHub Copilot cost (`withCloudAgentCost` in
`vscode-extension/src/cloudAgentCredits.ts`, 1 credit = $0.01). The part that came from the cloud
agent is kept as `cloudAgentCostUsd` on the month's stats so views can show it separately:

- **Details › Cost by Provider** — the GitHub Copilot card reads "incl. $X cloud agent".
- **GitHub › Billing › Coverage analysis** — a "Cloud agent" row, with the local row showing the
  rest; the gap to GitHub's figure is the quota minus both.
- The status bar, tooltip and budget gauge use the combined figure.

This adds no API calls: it reads the same hourly snapshot (from memory, or the shared file for a
window that never opened the tab). It is only as complete as the snapshot — a figure marked
*partial* in the Cloud Agent tab is a lower bound here too — and a session is attributed to the
month it was *created* in, so a run that crosses midnight on the last day of a month counts in the
earlier one. Snapshots from before schema v4 cannot be split by month and are rebuilt on the first
refresh after updating.

## Usage only the quota API sees

Local sessions and the cloud agent still do not add up to GitHub's figure: other machines, web chat
and code review spend the same quota. `withUntrackedCopilotCost` in `src/copilotQuotaCost.ts` raises
the month's GitHub Copilot cost to what the quota API reports as used and keeps the added part as
`untrackedCopilotCostUsd`. The Copilot card names it as "$X not in local sessions".

- The **extension** uses the reading from its GitHub sign-in, and stores it in
  `~/.ai-engineering-fluency/copilot-quota.json` (github.com only).
- The **CLI and desktop app**, and through the CLI the Visual Studio, JetBrains and Copilot app
  views, use the newest stored reading: that file or the credit ledger. They make no network call,
  so without the extension or a `credit-ledger` run the figure stays what this machine tracked.
- Only a reading of the current UTC month counts. An older reading is a lower bound: the cost is the
  higher of the reading and what is tracked here, never the sum.
- GitHub › Billing and the tooltip's budget gauge keep comparing *tracked* cost with the API
  (`trackedBillingGroupCosts`), so their gap rows still show the difference.
- Today, the last 30 days and last month stay local: the API reports only a running month total.

## What is still missing

- **Copilot code review** consumes AI credits charged to the reviewer or the PR author, with no
  per-repo attribution anywhere in the API. Its Actions minutes *are* per repo (workflow path
  `dynamic/agents/copilot-pull-request-reviewer`), which is a possible future addition.
- **Actions minutes for cloud agent runs** are likewise not included in this tab yet.
- **IDE chat and agent mode** have no repository dimension by construction; that usage is already
  tracked from local session logs elsewhere in the extension.
