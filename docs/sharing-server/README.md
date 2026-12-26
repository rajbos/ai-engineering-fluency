# Self-Hosted Sharing Server

> **Opt-in & self-hosted** — This feature is entirely optional. Nothing is shared unless
> you deploy your own server and explicitly enable the setting in VS Code. No data is
> sent to any third-party service.

The sharing server lets you aggregate Copilot token usage across a team on infrastructure
you own. It is a lightweight Node.js API backed by SQLite — run it with Docker on any
machine, point your team's VS Code extensions at it, and get a shared dashboard without
needing an Azure account.

For server coding, testing or customization, follow the
[authoritative data separation contract](../../sharing-server/AGENTS.md).

## What it does

```
┌──────────────────┐         ┌──────────────────┐         ┌────────────────┐
│  VS Code / CLI   │──POST──▶│  Sharing Server   │──read──▶│  Web Dashboard │
│  (auto-uploads)  │ Bearer  │  (your infra)     │ SQLite  │  (GitHub login)│
└──────────────────┘ token   └──────────────────┘         └────────────────┘
```

1. **Upload** — Each member creates an upload token on the server's dashboard and sets
   it in VS Code (**AI Engineering Fluency: Set Team Server Upload Token**). With the
   sharing server setting enabled, the extension uploads daily usage rollups with it.
2. **Store** — The server looks the token up by its hash, identifies the user, and upserts
   the rollup into a local SQLite database.
3. **View** — Team members sign in to the web dashboard with GitHub OAuth and see their
   own usage — input/output tokens, interactions, days active, editor breakdown, and
   usage trends over time.
4. **Compare** — Open **Team Insights** at `/team` to compare your usage with anonymous
   active uploaders without exposing their identities or uploaded detail.

## Dashboard preview

![Sharing server dashboard](../../sharing-server/images/Sharing-server-overview.png)

The web dashboard shows per-user usage summaries with time-range filters (Today /
Last 7 Days / Last 30 Days), an editor breakdown chart, and a token usage trend graph
grouped by editor or model.

### Team Insights with model, editor and activity breakdowns

![Team Insights with models, editors, repositories and activity](../../sharing-server/images/team-insights.png)

Each breakdown chart has a **Team / You** switch, so you can put your own model or
editor mix next to the team's:

![Team Insights showing the viewer's own model and editor mix](../../sharing-server/images/team-insights-own-mix.png)

### Admin dashboard with named per-user breakdowns

![Admin dashboard with team model/editor trend and per-user breakdown](../../sharing-server/images/admin-dashboard.png)

The screenshots are rendered from deterministic sample data by
`sharing-server/scripts/capture-screenshots.cjs` (headless, isolated fixture
database, no real users). Re-run it after a UI change to refresh them.

## Team Insights

The cookie-authenticated `/team` page offers 7-, 30- and 90-day windows, each
covering exactly N UTC dates including today and excluding future dates.
It shows exact anonymous active-member token/interaction totals, activity-day
counts and a self marker, together with your rank, share of team tokens,
percentile and **Light / Medium / Heavy / Very heavy** relative usage cohort.
Only positive tokens or interactions make a member active; inactive viewers
have no comparison. Trends show the team aggregate and your own usage, never
individual peers' daily series.

Period links (`/team?days=N`) work without JavaScript. The page includes cohort
counts/thresholds and an exact numeric member table, plus expandable daily
team/own totals. The aggregate chart can show team totals or the average per
daily active uploader alongside your own line. CSV and JSON downloads at
`/team/export?days=N&format=csv|json` (choose one format) require the same session
cookie and reuse the safe projection; they cannot reveal additional peer detail.

### What the team can compare

Besides token totals, Team Insights shows the team's **work context** as aggregates
next to your own numbers (see
[TEAM-DATA-SCOPE.md](TEAM-DATA-SCOPE.md) for the full field inventory and the
reasoning):

- **Models**: team tokens, share, uploader count and estimated cost per model, a
  stacked daily trend, and your own share of each model.
- **Editors**: the same per editor (VS Code chat, Copilot CLI, Claude Code, ...),
  to see usage moving between IDE chat and CLI agents over time.
- **Repositories**: workspace folder names with team tokens and uploader counts,
  for uploaders who share readable names.
- **How the team works**: sessions, agent-mode share, tool calls, MCP calls, the
  most-used MCP servers and tools, each with your own number alongside.
- **Estimated cost**: the sum of the uploaders' own price-list estimates, team-wide
  and per model/editor, plus your own.

None of these are attached to a peer row. Which teammate used which model, editor,
repository or server is shown only on the admin dashboard, which also lists each
user's extension version so outdated installs are easy to spot.

Cohorts use interpolated p25/p50/p75 of active members' total input + output tokens
with `<=` boundaries. Ties share rank/cohort; percentile is the percentage of
other active uploaders strictly below you, and is undefined without peers.
See the [comparison definitions](../../sharing-server/AGENTS.md#period-and-comparison-semantics)
and [API reference](../../sharing-server/README.md#team-insights) for
`GET /api/team-insights?days=7|30|90` (choose one value; bearer authentication).

**Anonymous labels are not guaranteed anonymity.** Direct identifiers are removed,
but exact totals and small-team comparisons can still re-identify members.
There is no minimum count or suppression. Named admin detail remains on separate
server-authorized admin routes, and personal uploaded rows remain owner-only.
Even admins viewing Team Insights receive the same identity-free projection.

---

## Setup guide

### Prerequisites

- Docker (or Node.js ≥ 22.5 if running without Docker)
- A [GitHub OAuth App](https://github.com/settings/developers) — needed for the web
  dashboard login

### 1. Create a GitHub OAuth App

1. Go to **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**
2. Fill in:
   - **Application name**: `AI Engineering Fluency` (or any name you like)
   - **Homepage URL**: `https://your-server.example.com`
   - **Authorization callback URL**: `https://your-server.example.com/auth/github/callback`
3. Copy the **Client ID** and generate a **Client Secret**

### 2. Deploy with Docker Compose

Create a `docker-compose.yml`:

```yaml
services:
  sharing-server:
    image: ghcr.io/rajbos/copilot-sharing-server:latest
    ports:
      - "3000:3000"
    environment:
      - GITHUB_CLIENT_ID=your_client_id
      - GITHUB_CLIENT_SECRET=your_client_secret
      - SESSION_SECRET=${SESSION_SECRET:?Missing SESSION_SECRET}
      - BASE_URL=https://your-server.example.com
      # Optional: restrict to members of a specific GitHub org
      # - ALLOWED_GITHUB_ORG=your-org-name
    volumes:
      - sharing_data:/data
    restart: unless-stopped

volumes:
  sharing_data:
```

> **Tip**: Generate `SESSION_SECRET` with `openssl rand -base64 48` and export it (or put it in `.env`) before `docker compose up`. Never copy a literal value from an example; documented placeholders are rejected in production.

Start the server:

```bash
docker compose up -d
```

Verify it's running:

```bash
curl https://your-server.example.com/health
# → {"status":"ok","timestamp":"..."}
```

### 3. Configure the VS Code extension

Add these settings in VS Code (JSON):

```json
{
  "aiEngineeringFluency.backend.sharingServer.enabled": true,
  "aiEngineeringFluency.backend.sharingServer.endpointUrl": "https://your-server.example.com"
}
```

Or search for **AI Engineering Fluency: Sharing Server** in the Settings UI.

That's it. The extension starts uploading daily rollups automatically — no extra
authentication prompt, no API keys. It reuses your existing GitHub session from VS Code.

---

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `GITHUB_CLIENT_ID` | ✅ | — | GitHub OAuth App client ID |
| `GITHUB_CLIENT_SECRET` | ✅ | — | GitHub OAuth App client secret |
| `SESSION_SECRET` | ✅ | — | Random secret for signing session cookies (≥ 32 chars, no leading/trailing whitespace, not a documented example value). **Required unless `NODE_ENV` is explicitly `development` or `test`**: with an unset or any other `NODE_ENV` (including `production`), startup and `createApp()` fail without a strong secret. Generate one with `openssl rand -base64 48`. Only `development`/`test` may use an insecure dev fallback, with a warning |
| `BASE_URL` | ✅ | — | Public URL of the server (no trailing slash) |
| `PORT` | ❌ | `3000` | HTTP listen port |
| `DB_PATH` | ❌ | `/data/sharing.db` | SQLite database file path |
| `ALLOWED_GITHUB_ORG` | ❌ | *(any user)* | Restrict uploads and dashboard to members of this GitHub org |
| `GITHUB_ORG_CHECK_TOKEN` | ❌ | *(user's token)* | Server PAT for the org membership check; also re-checks signed-in dashboard users and upload-token owners every 10 minutes, ending a leaver's sessions and tokens (without it, dashboard membership is checked only at sign-in) |
| `ALLOW_GITHUB_TOKEN_UPLOADS` | ❌ | `false` | Also accept raw GitHub tokens from older clients (migration aid; logs a warning on start) |
| `TRUSTED_PROXY_HOPS` | ❌ | `0` (`1` on Azure Container Apps) | Number of reverse proxies in front of the server. **Set it (usually `1`) if you run behind one**, or all clients share one address in the per-IP limits; see [Client address behind a proxy](../../sharing-server/README.md#client-address-behind-a-proxy) |
| `ADMIN_GITHUB_LOGINS` | ❌ | *(manual)* | Comma-separated GitHub logins that get the admin role; each is bound to the GitHub user ID that first signs in with it (see below) |
| `ADMIN_GITHUB_IDS` | ❌ | — | Optional numeric GitHub user IDs that are admin without a login binding |

---

## How authentication works

- **Data uploads** (from the VS Code extension, the CLI, the desktop app and the GitHub
  Action) use a **Bearer upload token** that the member creates on their dashboard
  (**Upload tokens**: shown once, revocable, optional expiry). The server stores only its
  SHA-256.
- **Admin actions** (team budget, digest send) are forms on `/admin`, used from a signed-in
  browser session. No API token, upload token or GitHub token, can perform them.
- **Older clients** sent the user's GitHub sign-in token. The server accepts that only when
  `ALLOW_GITHUB_TOKEN_UPLOADS=true`; it validates it with `GET https://api.github.com/user`,
  which accepts a GitHub token from *any* app, so leave the flag off once your team has
  switched. See [Upgrading to upload tokens](../../sharing-server/README.md#upgrading-to-upload-tokens).
- **Web dashboard** login uses a standard **GitHub OAuth flow** (the OAuth App you
  created in step 1). Users sign in via the browser and receive a signed session cookie.

If `ALLOWED_GITHUB_ORG` is set, both uploads and dashboard access are restricted to
members of that GitHub organization. Set `GITHUB_ORG_CHECK_TOKEN` as well so a removed
member's upload tokens stop working within 10 minutes; without it, upload tokens work for
30 days after the owner's last dashboard sign-in.

**Admins** are configured by login in `ADMIN_GITHUB_LOGINS`. Because a GitHub login can be
renamed and re-registered by someone else, the server binds each listed login to the
numeric GitHub user ID that first signs in with it, and afterwards grants admin only to
that account. Another account presenting the same login is refused and audited. An admin
who renames on GitHub loses the role until you list the new login and restart. Removing a
login, the last one included, revokes its admin role at the next start; admins set by hand
in SQLite are kept only while no admin is configured. The
admin dashboard shows every binding.

**Before upgrading an older server**, check that `ADMIN_GITHUB_LOGINS` or `ADMIN_GITHUB_IDS`
names your admins. If neither does, every existing admin loses the role at the first start,
admins set by hand included.

Details, including removing, re-adding and
upgrading, are in the [server README](../../sharing-server/README.md#admin-role-logins-bound-to-github-ids).

---

## Privacy & data

- **Opt-in only** — No data is uploaded unless you explicitly enable the setting and
  provide a server URL.
- **Self-hosted** — The server runs on your infrastructure. Data never leaves your
  network (unless you expose the server publicly).
- **Identified storage** — Every upload is linked to a GitHub user ID; uploads are
  not anonymous or pseudonymous (unlike the Azure Storage backend). Team Insights
  removes direct peer identifiers at the server response boundary; see the
  [data separation contract](../../sharing-server/AGENTS.md#team-projection)
  for the allowlist and residual re-identification risk.
- **Workspace/machine names** — Included or excluded based on the extension's
  `shareWorkspaceMachineNames` setting (off by default).
- **Rollups only** — The extension sends daily aggregates (tokens, interactions, model
  names), not raw prompts or completions.
- **Editor attribution** — Each rollup includes the session's editor label. This preserves
  session-specific sources such as `Copilot App` separately from terminal
  `Copilot CLI` usage in the personal dashboard. Peer model/editor labels are
  not included in Team Insights.

---

## Backup

The entire server state lives in a single SQLite file (`/data/sharing.db` by default).
Back it up with SQLite itself (a plain copy of a WAL-mode database can miss recent rows):

```bash
sqlite3 /data/sharing.db ".backup backup.db"   # or: sqlite3 /data/sharing.db .dump > backup.sql
```

The Azure deployment backs up automatically to the Azure Files share: a consistent
snapshot every few minutes and on shutdown, written atomically, with 7 daily
generations (`sharing.YYYY-MM-DD.db`), and it refuses to replace a backup that holds
clearly more data than the live database. `GET /health` reports `backup.status`.
Details: [sharing server README](../../sharing-server/README.md#backup).

---

## Running without Docker

See the [sharing server README](../../sharing-server/README.md) for instructions on
building from source and running locally with Node.js.

For changes, use the [server validation guidance](../VALIDATION.md#sharing-server)
and the [required privacy regression tests](../../sharing-server/AGENTS.md#required-validation).
Downstream route overrides and exports must preserve the same contract.
