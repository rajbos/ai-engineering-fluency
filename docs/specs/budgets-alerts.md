---
title: Budgets, Quotas and Burn-Rate Alerts
description: Specification for issue #2804 — per-user budgets and anomaly alerts (implemented locally), plus the team budget and weekly webhook digest on the sharing server (implemented; the local digest was dropped)
lastUpdated: 2026-12-31
status: implemented (local slice in #2839; team budget + team digest webhook on vibe/team-budget-digest; local digest dropped, its settings removed)
version: 1.1
branch: vibe/team-budget-digest
---

# Budgets, Quotas and Burn-Rate Alerts (issue #2804)

## Status

| Part | State | Where |
|---|---|---|
| Per-user budget computation (token and/or cost, monthly, thresholds) | **Implemented** | `src/budgets.ts` (shared, editor-neutral) |
| Burn-rate anomaly detection (per-session vs own median, per-day vs 30-day average) | **Implemented** | `src/anomalyDetection.ts` (shared) |
| CLI budget config + `budget` command + `budget` key in `usage --json` / `segment --json` / `all --json` | **Implemented** | `cli/src/config.ts`, `cli/src/commands/budget.ts`, `cli/src/commands/{usage,segment,payloads,all}.ts` |
| VS Code settings `aiEngineeringFluency.budget.*` / `aiEngineeringFluency.alerts.anomaliesEnabled`, status bar `spent / budget` + threshold coloring, tooltip lines, once-a-day anomaly notification | **Implemented** | `vscode-extension/package.json`, `vscode-extension/src/budgetStatus.ts`, `extension.ts` status-bar path |
| Team budget on the sharing server (admin setting, dashboard card, DB migration) | **Implemented (advisory only)** — reverses the deferral in [ADR: TEAM-BUDGET-DEFERRED](../adr/TEAM-BUDGET-DEFERRED.md); GitHub's native budgets remain the enforced ceiling | §3 below; `sharing-server/src/teamBudget.ts`, `team_budgets` migration, `/team` card, `/admin` proximity table |
| Weekly digest webhook (Slack/Teams/generic POST) | **Team side implemented** (server scheduler + admin send route); **local digest dropped** — its unused extension/CLI settings were removed | §4 below; `sharing-server/src/digest.ts`, `docs/features/WEEKLY-DIGEST.md` |

Out of scope for v1 (unchanged from the issue): hard enforcement/blocking of agent usage
(warning only), Azure backend budget sync.

## 1. Local per-user budget (implemented)

- **Config sources**: VS Code settings `aiEngineeringFluency.budget.monthlyTokens` /
  `monthlyCostUsd` / `warningThresholdPct` (default 80) / `exceededThresholdPct`
  (default 100); CLI config file `~/.ai-engineering-fluency/cli-config.json`
  (`budget` block, managed by `ai-engineering-fluency budget set|clear`).
- **Computation**: `computeBudgetStatus(config, usage, deps?)` in `src/budgets.ts`.
  Pure; cost is priced with `src/modelPricing.json` at Copilot AI-Credit rates
  (`pricingSource: 'copilot'`, matching `PeriodStats.estimatedCostCopilot`) unless a
  precomputed `monthCostUsd` is supplied. When both limits are set, the one with the
  higher `pct` is reported as active (cost wins ties). Result shape:
  `{ kind, unit, limit, spent, pct, state: ok|warning|exceeded, warningThresholdPct, exceededThresholdPct, period: 'month', monthKey }`.
  The Copilot cost includes usage only GitHub's quota API counted, when there is a reading
  for the month (see [CLOUD-AGENT-COST.md](../features/CLOUD-AGENT-COST.md#usage-only-the-quota-api-sees)).
- **Surfaces**: `usage --json` / `all --json` top-level `budget` key (`null` when unset);
  `segment --json` `budget` key and `spent / budget` appended to the formatted segment;
  human `usage` report "Budget (this month)" section; VS Code status bar
  `spent / budget` part with warning/exceeded background colors; tooltip budget line.
- **Privacy**: budgets are local-only; nothing is uploaded. The sharing server never
  receives per-user budget config.

## 2. Burn-rate anomaly detection (implemented)

`src/anomalyDetection.ts` exports `median`, `percentile`, `detectSessionAnomaly` and
`detectDayAnomaly` — pure functions over number samples, unit-tested in
`src/test/anomalyDetection.test.ts` (median/percentile logic included).

- **Per-session**: burn rate (tokens/min, when durations are known) and total tokens,
  each compared to the median of the user's own session history (default: flag at ≥5x,
  need ≥5 history samples). Stronger ratio wins.
- **Per-day**: the day's total vs the mean of the trailing 30 days (default: flag at
  ≥3x, need ≥7 baseline days).
- **Surfaces**: VS Code status bar `$(warning)` icon + tooltip lines + a
  once-per-day `showWarningMessage` (behind `aiEngineeringFluency.alerts.anomaliesEnabled`,
  default on); CLI `budget` command prints day + session anomalies and exposes them in
  `--json` under `anomalies: { day, sessions }`. Never uploaded anywhere by default.

## 3. Team budget on the sharing server (implemented — advisory only)

> **2026-11-30 the team budget was deferred (see [ADR: TEAM-BUDGET-DEFERRED](../adr/TEAM-BUDGET-DEFERRED.md)).
> The deferral is reversed on `vibe/team-budget-digest`: the design below is implemented as an
> **advisory** budget — GitHub's native Copilot spend budgets remain the enforced ceiling, and the
> server never blocks anything. The ADR's revisit condition ("teams want the digest to include budget
> proximity") is what landed together with the webhook in §4.

Goal (as designed): an admin sets a monthly team budget; the dashboard shows team spend vs budget;
per-member proximity to the cap is visible to admins only, consistent with the data
separation contract in `sharing-server/AGENTS.md`.

### Data model

- Schema migration in `sharing-server/src/db.ts`: new table `team_budgets`
  (`id INTEGER PRIMARY KEY, month_key TEXT NOT NULL, limit_kind TEXT NOT NULL CHECK (kind IN ('tokens','cost_usd')), limit_value REAL NOT NULL, warning_pct REAL NOT NULL DEFAULT 80, exceeded_pct REAL NOT NULL DEFAULT 100, created_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(month_key, limit_kind))`.
  One row per month per kind; setting a new value for the current month upserts it.
- Team spend for the month is computed from the existing rollup tables (the same
  aggregation `getTeamInsights` uses). `tokens` sums input+output tokens of the UTC month;
  `cost_usd` sums the uploaders' own `estimated_cost_usd` estimates — the server package
  cannot import `src/modelPricing.json` (tsconfig rootDir is `src/` and the npm package
  ships only `lib/`), so it reuses the estimates the clients already upload, labeled as
  estimates everywhere they appear (same convention as the existing "Estimated cost" cards).

### API

- Set / clear (admin only): forms on `/admin` (`POST /admin/team-budget` with `monthKey`, `kind`, `limit`, `warningPct?`, `exceededPct?` → upsert + audit-log entry; `POST /admin/team-budget/clear` clears). These replaced `PUT`/`DELETE /api/team/budget`, which now refuse every bearer token.
- `GET /api/team/budget` (any authenticated team member): current month's `{ kind, limit, spent, pct, state }` for the team aggregate — team-level numbers are already in the team projection, so this is in-contract.
- Per-member proximity (admin only, on the `/admin` page per the contract; the former
  `GET /api/admin/budget/members` was removed): per-member spend and pct for the current
  month, sorted by pct desc. Never exposed on `/team` or `/api/team-insights`.

### Dashboard

- Team dashboard gains a "Team budget" card: `spent / limit` with pct and a
  warning/exceeded state at the configured thresholds (same `BudgetStatus` shape as
  local, computed server-side so all members see identical numbers).
- Admin page (`/admin`) gains a per-member proximity table (spend vs team budget),
  reachable only through the admin-only route above.

### Acceptance criteria (implemented on vibe/team-budget-digest)

- [x] Migration runs on boot; `team_budgets` table exists; tests in `sharing-server/src/test/teamBudget.test.ts` cover upsert, auth (non-admin 403 on PUT and on the members route, 401 unauthenticated), the audit log, and the dashboard payload.
- [x] Dashboard card renders `spent / limit`, `pct`, state; renders nothing when no team budget is set (same "render nothing when unset" rule as local hosts).
- [x] Per-member proximity is admin-only (`/admin` table); the team projection is unchanged (asserted in the new tests alongside the existing team-projection tests).
- [x] Budget state uses the shared `budgetStateForPct` semantics (defaults 80/100), mirrored in `sharing-server/src/teamBudget.ts` across the package boundary.

## 4. Weekly digest webhook (team side implemented; local digest dropped)

Goal: an optional outgoing webhook (Slack/Teams incoming webhook or generic POST) with a
weekly summary — local (per user) and team-level (from the sharing server to a team channel).

### Local digest (extension/CLI) — dropped

The settings below shipped without a sender and were removed again: they promised a post that
never happened. Sending from the extension or CLI adds outgoing data and scheduling, and nobody
has asked for it. The design is kept as the reference if that changes.

- Config: `aiEngineeringFluency.digest.webhookUrl` (string, default empty = off),
  `aiEngineeringFluency.digest.dayOfWeek` (0–6, default 1 = Monday),
  `aiEngineeringFluency.digest.includeAnomalies` (bool, default true). CLI equivalent in
  `cli-config.json` under `digest`.
- Payload (generic POST, JSON):

```json
{
  "type": "weekly-digest",
  "version": 1,
  "period": { "from": "2026-11-23", "to": "2026-11-29", "label": "last 7 days" },
  "tokens": { "total": 0, "byEditor": {}, "byModel": {} },
  "cost": { "estimatedUsd": 0, "estimatedCopilotUsd": 0 },
  "sessions": 0,
  "fluencyStageDelta": { "from": 3, "to": 3 },
  "budget": { "kind": "cost", "limit": 10, "spent": 3.2, "pct": 32, "state": "ok" },
  "anomalies": [{ "kind": "day-total", "date": "2026-11-27", "ratio": 4.1 }]
}
```

- Slack/Teams incoming webhooks accept `{"text": "..."}`; the sender adapts the payload to
  a markdown `text` block when the URL host is `hooks.slack.com` / `*.webhook.office.com`,
  otherwise POSTs the JSON above. Payload schema documented in `docs/features/` (issue AC).
- Delivery: best-effort, at most once per period (state key `digest.lastSentPeriod` in
  globalState / a `digest` key in `cli-config.json`); 3 retries with exponential backoff
  (1s, 5s, 25s) on 5xx/timeout; failures are logged to the output channel, never shown as
  errors. **Never includes prompt/response content** — aggregate numbers only.
- Team digest (sharing server): a scheduled job (hourly check in `startServer`, sent on
  `DIGEST_DAY_OF_WEEK`, or the **Send the weekly digest now** form on `/admin` for manual runs) posts the team
  projection's weekly aggregate to a server-configured webhook (`DIGEST_WEBHOOK_URL`);
  per-member rows are never included (contract), only team totals + the same fields as
  above. Payload schema: [docs/features/WEEKLY-DIGEST.md](../features/WEEKLY-DIGEST.md).

### Acceptance criteria

- [x] Server config (env) + payload schema doc in `docs/features/WEEKLY-DIGEST.md`; retries tested with a local HTTP fixture in `sharing-server/src/test/digest.test.ts` (5xx retried with backoff, 4xx not retried, network errors retried, at-most-once-per-period scheduling).
- [x] Digest content covered by tests asserting no prompt text / no per-peer data can appear (sentinel assertions in `digest.test.ts`).
- Dropped: the local digest sender (extension/CLI), with its settings `aiEngineeringFluency.digest.*` and the `digest` cli-config block.

## 5. Cross-surface rules (unchanged, verified for the local slice)

- CLI/npm exposes the same `budget: { limit, spent, pct, … }` in `--json` as the extension; all logic lives in shared `src/` only (`src/budgets.ts`, `src/anomalyDetection.ts`) — the CLI never reimplements it (enforced by `cli/src/test/sharedLogicContract.test.ts` conventions).
- Hosts render nothing when no budget is set (`budget: null` in JSON; no status-bar part, no card).
- Upload/sharing path: local budgets and anomalies are never uploaded; the team budget lives server-side only.
