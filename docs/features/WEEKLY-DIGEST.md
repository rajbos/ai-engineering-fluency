---
title: Weekly digest webhook
description: Optional outgoing webhook (Slack / Teams / generic POST) with a weekly usage summary — local settings (extension + CLI config) and the team-level digest sent by the sharing server (issue #2804 §4)
lastUpdated: 2026-12-09
status: team side implemented on the sharing server; local sender settings shipped, local sending still to come
---

# Weekly digest webhook (issue #2804 §4)

An optional outgoing webhook that posts a **weekly summary** of AI usage to a Slack or
Teams channel (or any HTTP endpoint). Two halves:

- **Team digest (sharing server, implemented):** the server posts the team aggregate to a
  server-configured webhook (`DIGEST_WEBHOOK_URL`), weekly on a configured UTC day, plus a
  manual admin trigger.
- **Local digest (extension/CLI, settings shipped):** the settings below define where a
  per-user digest would be sent. The local sender itself is not built yet — only the
  configuration schema is.

**Privacy rule (binding):** a digest never contains prompt or response content, and never
per-member rows. Local digests carry one user's own aggregates; team digests carry team
totals only. The sharing-server data-separation contract
([sharing-server/AGENTS.md](../../sharing-server/AGENTS.md)) applies to webhook payloads
exactly as to HTTP responses.

## Configuration

| Where | Key | Default | Meaning |
|---|---|---|---|
| Extension settings | `aiEngineeringFluency.digest.webhookUrl` | `""` (off) | Webhook URL; Slack/Teams hosts get a markdown `text` payload, anything else gets JSON |
| Extension settings | `aiEngineeringFluency.digest.dayOfWeek` | `1` (Monday) | UTC day of week to send, 0–6 |
| Extension settings | `aiEngineeringFluency.digest.includeAnomalies` | `true` | Include burn-rate anomalies |
| CLI `cli-config.json` | `digest.webhookUrl` / `digest.dayOfWeek` / `digest.includeAnomalies` / `digest.lastSentPeriod` | off | Same schema as the extension settings |
| Server env | `DIGEST_WEBHOOK_URL` | unset (off) | Team digest webhook; unset means the server never makes outbound requests |
| Server env | `DIGEST_DAY_OF_WEEK` | `1` | UTC day of week for the scheduled team digest, 0–6 |
| Server env | `DIGEST_TIMEOUT_MS` | `10000` | Per-attempt timeout (max 60000) |

Local delivery state (`digest.lastSentPeriod` in cli-config.json, `digest.lastSentPeriod`
in the server's `digest_state` table) makes delivery **at most once per period**.

## Payload schema (version 1)

Generic endpoints receive this JSON (`Content-Type: application/json`):

```json
{
  "type": "weekly-digest",
  "version": 1,
  "scope": "team",
  "period": { "from": "2026-11-23", "to": "2026-11-29", "label": "last 7 days" },
  "tokens": { "total": 21500, "byEditor": { "VS Code": 8500 }, "byModel": { "gpt-5": 21000 } },
  "cost": { "estimatedUsd": 3.75 },
  "sessions": 21,
  "fluencyStageDelta": { "from": 2, "to": 3 },
  "budget": { "kind": "tokens", "unit": "tokens", "limit": 100000, "spent": 31500, "pct": 31.5, "state": "ok", "warningThresholdPct": 80, "exceededThresholdPct": 100, "period": "month", "monthKey": "2026-11" },
  "anomalies": [{ "kind": "day-total", "date": "2026-11-26", "ratio": 7.09 }]
}
```

Field notes:

- `period` — the last 7 complete UTC days (`to` = yesterday). Team digests from the server
  use this window; `scope` is `"team"` for server digests and `"local"` for future local ones.
- `tokens.byModel` / `byEditor` — **team totals per label** (model ids and editor names are
  allowed work-context labels as team aggregates). Workspace/repository names, machine and
  dataset identifiers, logins and per-member rows are never included.
- `cost.estimatedUsd` — sum of the uploaders' own cost estimates (the server has no pricing
  table of its own; figures are labeled as estimates everywhere they appear).
- `fluencyStageDelta` — team digests compare the rounded mean of the active uploaders'
  stored overall fluency stage (1–4) against the stage recorded with the previous digest
  (`from` = previous, `to` = current; equal when no previous digest exists). Individual
  scores are never sent.
- `budget` — the team budget status for the current UTC month (see
  [docs/specs/budgets-alerts.md](../specs/budgets-alerts.md) §3), or `null` when unset.
  Advisory only; GitHub's native Copilot spend budgets remain the enforced ceiling.
- `anomalies` — team day-total anomalies: days in the period whose team token total is
  ≥ 3× the mean of the trailing 30 days (≥ 7 baseline days), same semantics as the local
  `detectDayAnomaly`. Aggregate day totals only.

**Slack / Teams adaptation:** when the webhook URL host is `hooks.slack.com` or ends with
`.webhook.office.com`, the sender posts `{"text": "…"}` instead — a markdown rendering of
the same numbers (period, tokens with top models, cost, sessions, fluency delta, budget,
anomalies), which both platforms render as a chat message. Model names come from member
uploads, so each one is rendered inert: inside a code span, with `&`, `<` and `>` escaped
for Slack and HTML and `[text](url)` link syntax removed for Teams, so a label cannot post
`@channel` or a link. The JSON schema carries labels as plain string data; a consumer that
renders them into chat or HTML must escape them itself.

## Delivery and retry policy

- Best-effort, at most once per period (state key above).
- Up to **3 attempts** with exponential backoff **1s, 5s, 25s** on HTTP 5xx, timeouts and
  network errors. HTTP 4xx fails immediately (not retried — the payload or URL is wrong).
- Per-attempt timeout `DIGEST_TIMEOUT_MS` (default 10 s).
- Failures are logged server-side (`[digest] …` plus `digest_state.last_status` /
  `last_error`), never surfaced as user-facing errors.
- Server-side scheduling: an hourly check (started in `startServer`) sends on
  `DIGEST_DAY_OF_WEEK` when `DIGEST_WEBHOOK_URL` is set; admins can trigger a manual run
  with **Send the weekly digest now** under **Admin actions** on `/admin` (signed-in admin
  session; `POST /admin/digest/send`).

## Server endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/admin/digest/send` | Session + CSRF, admin | Send the team digest now (form on `/admin`) |
| `GET` | `/api/team/budget?monthKey=YYYY-MM` | Bearer, any member | Team budget status (also rendered as the card on `/team`) |
| `POST` | `/admin/team-budget`, `/admin/team-budget/clear` | Session + CSRF, admin | Set / clear the advisory team budget (forms on `/admin`, audit-logged) |
| `GET` | `/admin` | Session, admin | Per-member budget proximity (admin-only table) |

The former bearer routes (`PUT`/`DELETE /api/team/budget`, `/api/admin/*`) answer `403` for
every caller.
