# AI Engineering Fluency — Sharing Server

A self-hosted API server + web dashboard that makes sharing AI Engineering Fluency data
across a team dramatically easier. No Azure account required — anyone with Docker can
host it in minutes.

Development, testing and downstream customization must follow the
[data separation contract](https://github.com/rajbos/ai-engineering-fluency/blob/main/sharing-server/AGENTS.md)
(`sharing-server/AGENTS.md` in this repository, also shipped as `AGENTS.md` in
the published npm package).

## How it works

```
[VS Code Extension]  ──Bearer token──►  POST /api/upload
                     (upload token aef_…)       │
                                        [Sharing Server]
                                               │
                                         SQLite DB (./data/)
                                               │
[Web Browser]  ──OAuth login──►  GET /dashboard
```

The dashboard pages are responsive: sign in from a phone browser and the header,
stat cards, charts and upload breakdown reflow to fit the screen.

**Clients upload with a server-issued upload token.** Each member signs in to the
dashboard with GitHub, creates an upload token under **Upload tokens** (shown once,
revocable, optional expiry) and pastes it into their client: in VS Code with
**AI Engineering Fluency: Set Team Server Upload Token** (stored in VS Code's secret
storage), or as the GitHub Action's `sharing-server-token` secret. The server stores
only a SHA-256 of each token.

Older clients sent the user's GitHub sign-in token instead. The server accepts that only
when the operator sets `ALLOW_GITHUB_TOKEN_UPLOADS=true` (see [Upgrading](#upgrading-to-upload-tokens)),
because a GitHub token from *any* app the user ever authorized would otherwise act as a
credential for this server.

## Quick start with Docker Compose

### 1. Create a GitHub OAuth App

1. Go to **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**
2. Fill in:
   - **Application name**: `AI Engineering Fluency`
   - **Homepage URL**: `https://your-server.example.com`
   - **Authorization callback URL**: `https://your-server.example.com/auth/github/callback`
3. Copy the **Client ID** and generate a **Client Secret**

### 2. Create the compose file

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
      # Number of reverse proxies in front, such as the one that terminates HTTPS for BASE_URL.
      # Leave it out only when clients reach port 3000 directly; with a proxy, also publish
      # the port to the proxy only ("127.0.0.1:3000:3000").
      # - TRUSTED_PROXY_HOPS=1
      # Optional: restrict uploads to members of a specific GitHub org
      # - ALLOWED_GITHUB_ORG=your-org-name
    volumes:
      - sharing_data:/data
    restart: unless-stopped

volumes:
  sharing_data:
```

> **Tip**: Generate `SESSION_SECRET` with `openssl rand -base64 48` in bash, or in PowerShell:
``` powershell
$bytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
($bytes | ForEach-Object { $_.ToString("x2") }) -join '' | Set-Content -Path .session_secret.txt
Get-Content .session_secret.txt
```

> **Upgrading from an image before the non-root change?** The container now runs as
> the unprivileged `node` user (uid 1000). A volume created by an older image is owned
> by root, so hand it over once before starting the new image:
> `docker compose run --rm --user root --entrypoint chown sharing-server -R node:node /data`

### 3. Start and verify

```bash
docker compose up -d
curl https://your-server.example.com/health
# → {"status":"ok","timestamp":"..."}
```

### 4. Configure the VS Code extension

In VS Code settings (JSON):

```json
{
  "aiEngineeringFluency.backend.sharingServer.enabled": true,
  "aiEngineeringFluency.backend.sharingServer.endpointUrl": "https://your-server.example.com"
}
```

Or search for **AI Engineering Fluency: Backend** in the Settings UI and fill in the fields.

Then sign in to the dashboard, create an upload token under **Upload tokens**, and run
**AI Engineering Fluency: Set Team Server Upload Token** in VS Code to paste it. The
extension uploads with that token from then on.

## Building from source

For code changes, also run the [server validation checks](../docs/VALIDATION.md#sharing-server)
and satisfy the data separation contract's HTTP/HTML privacy tests.
The root `.\build.ps1 -Project sharing -Target test` runs the server's `pnpm test`;
run the type/build/headless interaction checks separately as described there.

```bash
# From the repo root:
./build.ps1 -Project sharing

# Or from the sharing-server/ directory:
cd sharing-server
pnpm install --frozen-lockfile
pnpm run build            # development build
pnpm run build:production # minified build
```

`pnpm run lint` reuses the VS Code extension's ESLint install and shared config, which this
folder's own `pnpm install` does not provide. Run `pnpm run lint:setup` once (it installs
`../vscode-extension`'s dependencies), then `pnpm run lint`.

## Running locally (without Docker)

### 1. Install dependencies

```bash
cd sharing-server
pnpm install --frozen-lockfile
```

### 2. Create a `.env` file

Copy the example and fill in your values:

```bash
cp .env.example .env
```

Minimum required in `.env`:

```env
GITHUB_CLIENT_ID=your_github_oauth_app_client_id
GITHUB_CLIENT_SECRET=your_github_oauth_app_client_secret
# Generate with: openssl rand -base64 48
SESSION_SECRET=
BASE_URL=http://localhost:3000
PORT=3000
DB_PATH=./data/sharing.db
```

> **GitHub OAuth App callback URL** for local dev: `http://localhost:3000/auth/github/callback`

### 3. Build and start

```bash
pnpm run build   # compile TypeScript → dist/server.js
pnpm start      # start the server (automatically loads .env via Node --env-file)
```

Or for **watch mode** (auto-restarts `dist/server.js` whenever it changes):

```bash
pnpm run dev
```

> Run `pnpm run build` in a separate terminal to rebuild after editing `src/`. The `dev`
> script uses `node --watch` which restarts automatically when `dist/server.js` changes.

### 4. Verify

```bash
curl http://localhost:3000/health
# → {"status":"ok","timestamp":"..."}
```

For manual verification, open `http://localhost:3000/dashboard` in your browser
to test the OAuth login flow. Automated tests use isolated SQLite fixtures and
stubbed GitHub access, never production data or live GitHub; see the
[required validation contract](AGENTS.md#required-validation).

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `GITHUB_CLIENT_ID` | ✅ | GitHub OAuth App client ID (for dashboard login) |
| `GITHUB_CLIENT_SECRET` | ✅ | GitHub OAuth App client secret (for dashboard login) |
| `SESSION_SECRET` | ✅ | Random secret for signing session cookies (≥ 32 chars, no leading/trailing whitespace, not a documented example value). **Required unless `NODE_ENV` is explicitly `development` or `test`**: with an unset or any other `NODE_ENV` (including `production`), startup and `createApp()` fail without a strong secret. Generate one with `openssl rand -base64 48`. Only `development`/`test` may use an insecure dev fallback, with a warning |
| `BASE_URL` | ✅ | Public base URL of the server (no trailing slash) |
| `PORT` | ❌ | HTTP port (default: `3000`) |
| `DB_PATH` | ❌ | SQLite database path (default: `/data/sharing.db`) |
| `ALLOWED_GITHUB_ORG` | ❌ | If set, only members of this GitHub org can sign in and upload data. Upload tokens are refused once their owner is no longer a member (see `GITHUB_ORG_CHECK_TOKEN`) |
| `GITHUB_ORG_CHECK_TOKEN` | ❌ | Server PAT (classic, `read:org`, SSO-authorized for the org) for the `ALLOWED_GITHUB_ORG` membership check. With it, signed-in dashboard users and upload-token owners are re-checked with GitHub every 10 minutes, so a leaver's sessions end and their upload tokens stop working within that window. Without it, dashboard membership is checked only at sign-in, and upload tokens are honoured only for 30 days after the owner's last dashboard sign-in |
| `ALLOW_GITHUB_TOKEN_UPLOADS` | ❌ | `true` to also accept raw GitHub tokens as API bearer tokens (clients from before upload tokens). **Default off.** Logs a warning on every start while on; see [Upgrading](#upgrading-to-upload-tokens) |
| `TRUSTED_PROXY_HOPS` | ❌ | Number of trusted reverse proxies in front of the server. **Default `0`** (`x-forwarded-for` is ignored), or `1` on Azure Container Apps. **Set it if you run behind a reverse proxy.** With `1` or more, the client address for rate limits is the `x-forwarded-for` entry this many places from the right; `0` uses the TCP peer address. See [Client address behind a proxy](#client-address-behind-a-proxy). |
| `ADMIN_GITHUB_LOGINS` | ❌ | Comma-separated GitHub logins to grant admin access (e.g. `alice,bob`, case-insensitive). Each login is bound to the GitHub user ID that first signs in with it; see [Admin role](#admin-role-logins-bound-to-github-ids). When this or `ADMIN_GITHUB_IDS` is set, the configuration is authoritative: entitled users get admin, all others do not. Leave both unset or empty to manage admins manually via SQLite; removing the last entry revokes the admins the configuration granted (see [Admin role](#admin-role-logins-bound-to-github-ids)). |
| `ADMIN_GITHUB_IDS` | ❌ | Optional comma-separated numeric GitHub user IDs that are admin without a login binding (e.g. `583231`). |

### Admin role: logins bound to GitHub IDs

`ADMIN_GITHUB_LOGINS` names admins by GitHub login, but a login can be renamed or
deleted and then registered by someone else. The server therefore binds each listed
login to the immutable numeric GitHub user ID that **first signs in** with it (trust on
first use), stored in the `admin_bindings` table:

- A user is admin when their current login is listed **and** bound to their GitHub ID,
  or when their ID is pinned in `ADMIN_GITHUB_IDS`.
- A different account signing in with a bound login (any letter case) gets no admin. The
  server writes an `admin-role.binding-mismatch` audit entry (login, bound ID, presented
  ID) and logs a `SECURITY` warning.
- **Renaming:** admin follows the bound ID only while its current login is listed. An admin
  who renames on GitHub loses the role at their next sign-in; the old login stays bound to
  them, so nobody who registers the old name inherits it. Replace the old login with the
  new one in `ADMIN_GITHUB_LOGINS` and restart: the binding moves to the new login when
  the bound account has already signed in under it, otherwise the new login is bound on
  that account's next sign-in.
- **Removing** a login from the list revokes admin and deletes its binding at the next
  start. Re-adding it later binds afresh on the next sign-in with that login, so remove and
  re-add a login (two restarts) to deliberately hand it to a different account.
- **Removing the last entry** works the same. Once neither variable names anyone (unset and
  empty mean the same), the next start revokes every admin the configuration granted and
  keeps admins you set by hand in SQLite. To keep someone after dropping the configuration,
  grant them after that start, by numeric GitHub ID:
  `UPDATE users SET is_admin = 1 WHERE github_id = 583231;`. Find the ID with
  `gh api users/<login> --jq .id` and check that the account is the right person's. Do not
  match on `github_login`: it is not unique, so after a rename the old and the new owner of
  a login could both become admin. The `admin_from_env`
  column records which kind each admin is. A manual grant lasts only while neither variable
  names anyone.
- **Upgrading** an older database: before you upgrade, check that `ADMIN_GITHUB_LOGINS` or
  `ADMIN_GITHUB_IDS` names your admins. The first start upgrades the database once. If
  neither variable names anyone, every existing admin loses the role, admins set by hand
  included; the log names them, and setting either variable, restarting and signing in
  again restores access. Otherwise the configuration decides. A listed login whose existing
  user already holds the admin role is bound to that user's ID, so that admin is neither
  demoted nor left open to a first-come claim. A listed login whose user is not yet admin is
  claimed on that user's next sign-in, not at startup.
- `ADMIN_GITHUB_IDS` is optional, for operators who prefer to pin admins by ID up front
  (find yours with `gh api user --jq .id`).

The admin dashboard (`/admin`) lists every binding (login, bound GitHub ID, bound time)
and any pinned IDs. Bindings never appear on member pages.

## REST API

### Upload daily rollups (used by the VS Code extension)

```
POST /api/upload
Authorization: Bearer <upload-token>
Content-Type: application/json

[
  {
    "day": "2026-04-21",
    "model": "gpt-4o",
    "workspaceId": "my-project",
    "workspaceName": "My Project",
    "machineId": "host-3f9a1c0b7d2e4856",
    "machineName": "My Laptop",
    "editor": "Copilot App",
    "inputTokens": 15000,
    "outputTokens": 8000,
    "interactions": 42,
    "datasetId": "default",
    "estimatedCostUsd": 0.42,
    "clientVersion": "0.52.0",
    "activity": {
      "sessions": 3,
      "modes": { "ask": 4, "agent": 30, "plan": 2, "customAgent": 0, "cli": 5 },
      "toolCalls": 118,
      "toolsByName": { "read_file": 61, "run_in_terminal": 40, "edit_file": 17 },
      "mcpCalls": 6,
      "mcpByServer": { "github": 6 }
    }
  }
]
```

`estimatedCostUsd`, `clientVersion` and `activity` are optional, team-safe extras
(see [docs/sharing-server/TEAM-DATA-SCOPE.md](../docs/sharing-server/TEAM-DATA-SCOPE.md)).
`activity` is a closed set of non-negative integer counters plus two name → count
maps capped at 50 names of at most 128 characters; unknown keys are rejected so
free text can never reach a field the dashboards render as a label. Older clients
that omit these fields keep working.

Accepts up to **500 entries per request**. The server upserts by
`(user_id, dataset_id, day, model, workspace_id, machine_id, editor)` so repeated
uploads are safe and idempotent.

Each upload **replaces** what the same `machineId` stored for the uploaded days, so send
complete days. Other machines' rows are kept when their `machineId` starts with `host-`, the
format current clients send: one ID per computer or container, derived from its hostname. Rows
with any other `machineId` come from older clients and are replaced by every upload.

### Other endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | Public | Health check |
| `GET` | `/api/me` | Bearer token | Current user info |
| `GET` | `/api/data?days=30` | Bearer token | Own usage data (last N days) |
| `GET` | `/auth/github` | Public | Dashboard login (OAuth redirect) |
| `GET` | `/auth/github/callback` | Public | OAuth callback |
| `GET` | `/auth/logout` | Session | Clear session |
| `GET` | `/dashboard` | Session cookie | Web dashboard (includes the **Upload tokens** card) |
| `POST` | `/dashboard/upload-tokens` | Session cookie + CSRF token | Create an upload token for the signed-in user (form: `label`, `expires` = `30`/`90`/`365`/`never`); the response page shows the token once. Audit-logged (`upload-token.create`, never the token or hash) |
| `POST` | `/dashboard/upload-tokens/:id/revoke` | Session cookie + CSRF token | Revoke one of the signed-in user's own tokens; audit-logged (`upload-token.revoke`) |
| `GET` | `/team?days=30` | Session cookie | Identity-free Team Insights page |
| `GET` | `/ai-spend?period=YYYY-MM` | Session cookie | AI spend panel — per-repository team aggregates reported by the PR AI-cost GitHub Action |
| `GET` | `/team/export?days=30&format=csv` | Session cookie | Team Insights download (`csv` or `json`), using the same safe projection |
| `GET` | `/api/team-insights?days=30` | Bearer token | Identity-free team totals and own comparison |
| `POST` | `/api/repos/:owner/:repo/ai-spend` | Bearer token | Store a repo-level AI-spend aggregate (optionally keyed to a PR); allowlisted aggregate fields only — see [docs/specs/pr-ai-cost-action.md](../docs/specs/pr-ai-cost-action.md). Trust model: any authenticated team member may report for any repo slug (no repo-ownership check, by design — see [TEAM-DATA-SCOPE.md](../docs/sharing-server/TEAM-DATA-SCOPE.md#repo-ai-spend-issue-2805)); rows are per-uploader, idempotent and rate-limited, and per-user rows are never exposed |
| `GET` | `/api/repos/:owner/:repo/ai-spend?period=YYYY-MM[&pr=N]` | Bearer token | Identity-free team aggregate of reported AI spend for one repo+month (or PR) |
| `GET` | `/api/team/budget?monthKey=YYYY-MM` | Bearer token | Team-aggregate budget status for one UTC month (`budget: null` when unset); the same card renders on `/team` |
| `GET` | `/admin` | Session cookie, **admin** | Admin dashboard: all-user usage, per-member budget proximity, admin bindings, and the **Admin actions** forms below |
| `POST` | `/admin/team-budget` | Session cookie + CSRF token, **admin** | Upsert the advisory monthly team budget (form: `monthKey`, `kind` = `tokens`/`cost_usd`, `limit`, optional `warningPct`, `exceededPct`); audit-logged (`team-budget.upsert`) |
| `POST` | `/admin/team-budget/clear` | Session cookie + CSRF token, **admin** | Clear one budget kind for a month (form: `monthKey`, `kind`); audit-logged (`team-budget.delete`) |
| `POST` | `/admin/digest/send` | Session cookie + CSRF token, **admin** | Send the weekly team digest to the configured `DIGEST_WEBHOOK_URL` now (the scheduler also sends it weekly — see [docs/features/WEEKLY-DIGEST.md](../docs/features/WEEKLY-DIGEST.md)); audit-logged (`digest.manual-send`), success or failure |
| `PUT`, `DELETE` | `/api/team/budget` | — | **Removed admin API**: `403 {"code":"admin_dashboard_only"}` for every caller. Use the `/admin` forms |
| any | `/api/admin/*` | — | **Removed admin API** (was `GET /api/admin/budget/members`, `POST /api/admin/digest/send`): `403 {"code":"admin_dashboard_only"}` for every caller |

### Team Insights

`/team` and `/api/team-insights` accept `days=7`, `days=30` or `days=90`.
Omitted, malformed or unsupported values default to 30.
Each window covers exactly N UTC calendar dates including today, beginning N−1
dates ago; future-dated uploads are excluded.

Team Insights shows exact numeric period totals for anonymous active members,
marks your own row, and compares your input + output tokens with active uploaders:
rank, share of team tokens, percentile and a **Light / Medium / Heavy / Very heavy**
usage cohort. Registered users without positive tokens or interactions in the
window are not active members. If you are inactive, your `self` row has zero
numeric totals/activity/share and `rank`, `percentile` and `cohort` are `null`;
you are excluded from `members`.
Only aggregate team and your own daily trends are exposed, never peer daily series.

Period filters are full-page `/team?days=N` links and work without JavaScript.
The page includes cohort counts/thresholds, an exact numeric member table and
expandable exact daily team/own totals. Trend modes compare your own line with
either team totals or the team average per **daily active uploader**, not all
registered users or the entire period's active-member count.
The personal and admin dashboards abbreviate token counts as K, M or B,
including chart ticks and tooltips; Team Insights keeps exact values in its
numeric tables and exports.
The page footer shows the sharing-server package version alongside the
deployment branch, commit and timestamp, so a deployed instance can be
compared with the published npm version.

Download the selected period with cookie-authenticated
`/team/export?days=N&format=csv` or `format=json` (N is 7, 30 or 90).
Both formats use the same safe Team Insights projection; exports do not add
peer identities, metadata or per-peer daily data.

Tied token totals have the same rank and cohort. Cohorts use interpolated
p25/p50/p75 thresholds with `<=` boundaries; percentile counts only other active
uploaders with strictly lower totals, and is undefined when there are no peers.
These are relative usage groups, not productivity ratings. See the
[authoritative comparison definitions](AGENTS.md#period-and-comparison-semantics).
If team tokens total zero, `sharePercent` is `0` and the UI displays `0.0%` by
convention, rather than claiming a mathematically defined share.

**Anonymous labels remove direct identifiers, not all re-identification risk.**
Exact totals and small-team comparisons can reveal identity; there is no
minimum team size or suppression. Peer responses are an explicit numeric
allowlist plus self flags and calculated comparisons/cohorts, not uploaded rows.
The [data separation contract](AGENTS.md#team-projection) applies to API JSON,
HTML, embedded scripts, chart data and any new exports. Personal uploaded data
remains owner-only; named member detail remains server-authorized admin-only.
Admins using member surfaces receive the same identity-free team shape.
Personalized and team responses use `Cache-Control: private, no-store`.

#### Team Insights JSON response

The API returns the following explicit projection (the server keeps grouping IDs
internal):

| Field | Contents |
|---|---|
| `days`, `startDay`, `endDay` | Selected duration and inclusive UTC date bounds |
| `summary` | `activeUsers`, `inputTokens`, `outputTokens`, `totalTokens`, `interactions`, `averageTokens`, `medianTokens` |
| `members` | Active member rows, without identifiers |
| `self` | Your member row, including the zero-valued inactive case |
| `cohorts` | Rows with `label` and `members` (count) |
| `daily` | Rows with `day`, `inputTokens`, `outputTokens`, `totalTokens`, `interactions`, `ownTokens`, `activeUsers` |
| `quartiles` | Interpolated token thresholds `q1`, `q2`, `q3` |
| `dimensions` | `models`, `editors`, `repositories`: team slices per label with `label`, `inputTokens`, `outputTokens`, `totalTokens`, `interactions`, `estimatedCostUsd`, `activeUsers`, `sharePercent`, and the viewer's `ownTokens`, `ownInteractions`, `ownCostUsd`, `ownSharePercent` |
| `unnamedRepositories` | `totalTokens` and `ownTokens` uploaded without a readable workspace name |
| `trends` | `models` and `editors`: `labels` (top eight plus `Other`) and `daily` rows with `day`, `team[]`, `own[]` token series per label |
| `activity` | `team` and `self` totals (`sessions`, `modes`, `toolCalls`, `mcpCalls`, `uploadersWithActivity`), plus `mcpServers` and `tools` rows with `name`, `calls`, `activeUsers`, `ownCalls` |
| `cost` | `totalCostUsd`, `ownCostUsd`, `activeUsersWithCost` from the uploaded estimates |

The breakdown labels (model ids, editor names, repository folder names, tool and MCP
server names) are team-shared work context and appear only as team aggregates with
the viewer's own share. They are never attached to a peer row; the named per-user
version lives on the admin dashboard. Member pages say so in their warning banner.

Each `members`/`self` row contains only `isSelf`, `inputTokens`, `outputTokens`,
`totalTokens`, `interactions`, `daysActive`, `tokensPerActiveDay`, `sharePercent`,
`rank`, `percentile` and `cohort`. `daily.activeUsers` is that date's active
uploader count; `daily.ownTokens` belongs only to the authenticated viewer.
There are no stable member aliases or peer-specific daily rows.

## Rate limits

| Scope | Limit |
|---|---|
| Per IP (API requests and OAuth sign-in callbacks) | 200 requests / minute |
| Per IP (GitHub identity checks, each of bearer tokens and sign-ins) | 20 / minute |
| Per user (uploads) | 100 upload requests / hour |
| Whole server (GitHub identity checks for uncached bearer tokens) | 60 / minute |
| Whole server (GitHub identity re-checks for recently accepted bearer tokens, once the budget above is used up) | 60 / minute |
| Whole server (GitHub identity checks for OAuth sign-ins) | 60 / minute |

A GitHub identity check is a call to GitHub to validate a bearer token the server has not
seen recently, or the token exchange of an OAuth sign-in. Several layers keep one client
from locking members out by using up those checks:

- **Malformed tokens cost nothing.** A bearer token that does not have the shape of a GitHub
  token (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` or `github_pat_`, at least 36 characters
  after the prefix; see `src/tokenFormat.ts`) gets `401` before any cache lookup, budget
  or GitHub call. Pre-2021 tokens without a prefix are not accepted.
- **Per-path budgets.** Bearer tokens and sign-ins have separate server-wide budgets, so a
  flood of fake upload tokens cannot block sign-in, and the reverse.
- **Per-address share.** One client address may spend at most 20 checks per minute on
  each path, well below any server-wide budget.
- **Known members keep working.** Tokens in the 10-minute cache are not counted. While the
  bearer budget is exhausted, a token GitHub accepted in the last 24 hours is re-checked
  from a reserved budget that unknown tokens cannot spend (the server keeps only SHA-256
  hashes, never tokens); unknown tokens get `429` with `Retry-After`. No token is accepted
  without a check because a budget ran out, so a token revoked on GitHub, or whose owner
  left `ALLOWED_GITHUB_ORG`, stops working within 10 minutes during a flood too.
- **Concurrent requests share one check.** Requests that arrive together with the same
  token, or from the same signed-in user, wait for one GitHub check instead of each
  starting their own.

### Client address behind a proxy

Per-IP limits key on the client address. Every proxy appends the address it received the
request from to `x-forwarded-for`, so the server uses the entry `TRUSTED_PROXY_HOPS`
places from the **right** and ignores everything further left, which the client wrote
itself. A spoofed prefix can neither dodge a limit nor spend another address's quota.
`x-real-ip` is never trusted.

| Deployment | `TRUSTED_PROXY_HOPS` |
|---|---|
| Azure Container Apps ingress (the shipped Terraform) | `1` (default there) |
| One reverse proxy (nginx, Caddy, Traefik, App Service, ...) | `1` (**must be set**) |
| Another proxy in front of that, such as Azure Front Door or a CDN | `2` |
| Exposed directly, no proxy (the shipped Docker Compose file) | `0` (default; use the TCP peer address) |

If the chain is shorter than the configured hops, its left-most entry is used. Setting
the value too high lets clients choose their own address; too low makes all clients
behind the outer proxy share one address. The server logs a warning once when it ignores
`x-forwarded-for` because the variable is unset. Only trust a proxy that clients cannot
bypass: if they can also reach the server's port directly, they can forge the header.

## Extending this server

This server is also published as a library so you can build a customised server on top of
it without forking. Import `createApp` and `startServer`, mount your own routes and
register your own tables:

```ts
import {
	createApp,
	startServer,
	registerSchemaExtension,
	requireBearerAuth,
	renderNavExtra,
	getDb,
} from '@rajbos/ai-engineering-fluency-sharing-server';
import { Hono } from 'hono';

// Runs before the first getDb(), so the table exists at startup.
registerSchemaExtension('my-metrics', (db) => {
	db.exec(`CREATE TABLE IF NOT EXISTS my_metrics (
		id           INTEGER PRIMARY KEY,
		user_id      INTEGER NOT NULL REFERENCES users(id),
		dataset_id   TEXT NOT NULL DEFAULT 'default',
		day          TEXT NOT NULL,
		workspace_id TEXT NOT NULL,
		machine_id   TEXT NOT NULL,
		metrics_json TEXT NOT NULL,
		UNIQUE(user_id, dataset_id, day, workspace_id, machine_id)
	)`);
});

const routes = new Hono();
routes.post('/upload', requireBearerAuth, async (c) => {
	const user = c.get('user');
	// … store rows for user.id …
	return c.json({ ok: true });
});

// The page the nav link points at. `renderNavExtra` renders the same downstream
// links here, so your page header stays consistent with the built-in ones.
const page = new Hono();
page.get('/mine', (c) =>
	c.html(`<!doctype html><html><body>
		<header>
			<a href="/dashboard">My Dashboard</a>
			<a href="/team">Team Insights</a>
			${renderNavExtra(c, '/mine')}
		</header>
		<main>…</main>
	</body></html>`),
);

const app = createApp({
	healthExtra: () => ({ edition: 'my-company' }),
	navExtra: () => [{ href: '/mine', label: 'My Insights' }],
	extend: (a) => a.route('/api/mine', routes).route('/', page),
});

await startServer(app);
```

The library uses Hono 5 and requires Node.js 22.14 or newer. CommonJS
TypeScript consumers can use TypeScript 5.9 or newer with `"module": "Node20"`
and `"moduleResolution": "Node16"` to resolve Hono's ESM exports.

### Extension points

| Export | Purpose |
|---|---|
| `createApp({ extend })` | Register routes **before** the built-in ones. Because Hono matches in registration order, this also lets you override a built-in path. |
| `createApp({ healthExtra })` | Merge extra fields into `/health`. |
| `createApp({ navExtra })` | Add links to the built-in page headers, so a page you mount through `extend` is reachable from the UI instead of by URL only. Scoped to that app. Labels are escaped, and an href that is not same-origin once the URL is parsed is dropped. |
| `createApp({ mountApi, mountDashboard })` | Opt out of the built-in route groups. |
| `registerSchemaExtension(name, fn)` | Add tables/indexes/migrations. Call before the first `getDb()`. The core tables belong to this package, so do not write to them. The name `ai_engineering_fluency_core_schema` is reserved: the server refuses to start if a table of that name is not its own. The core does not use `PRAGMA user_version`, so you can keep your own version there. |
| `requireBearerAuth` | Authenticate with the same upload token as `/api/upload` (or a GitHub token when `ALLOW_GITHUB_TOKEN_UPLOADS=true`), so your rows share the same `user_id`. Sets `user` and `authKind` (`'upload-token'` or `'github-token'`) on the context; upload tokens are upload-scoped, so do not let them authorize admin actions. `validateGitHubToken` checks a GitHub token directly and ignores the flag. |
| `getTeamInsights(viewerId, days)`, `parseTeamDays(raw)` | Reuse the safe Team Insights projection and supported-period parsing. Derive `viewerId` only from server-authenticated identity, never request/query input. |
| `TeamInsights`, `TeamMember`, `UsageCohort` | Public TypeScript types for the identity-free projection. |
| `renderNavExtra(c, currentPath)`, `NavLink` | Render the same downstream links inside your own page header, so navigation stays consistent across built-in and custom pages. |
| `startServer(app, opts)` | Backup/restore, DB init with retry, periodic backup, graceful shutdown. If a backup exists but cannot be restored (after retries), the server starts on an empty database and refuses every backup until a restart restores it, so the good backup is never overwritten. |

### Guidance

- **Preserve the [data separation contract](https://github.com/rajbos/ai-engineering-fluency/blob/main/sharing-server/AGENTS.md).**
  Overrides registered before built-in routes can bypass their protection:
  retain owner/admin authorization and the same allowlisted member projection,
  including caching, charts and exports. Add the contract's HTTP/HTML privacy
  regression tests for custom routes; importing the library alone does not
  enforce these boundaries on your extensions.
- **Authenticate every route you add through `extend`.** `createApp` applies no
  authentication to them: a route without its own guard is public, and an override of
  a built-in path (for example `/api/team-insights`) loses that path's protection unless
  the override applies it again. Guard bearer routes with `requireBearerAuth`; guard
  cookie pages with `resolveSessionUser(getCookie(c, COOKIE_NAME))`, rejecting the request
  when it returns nothing. It verifies the signature and expiry, loads the user and rejects
  revoked cookies (sign-out ends every session of that user); `decodeSession` with
  `getUserById` alone does not check revocation. Check
  `is_admin` on the server for admin routes. Take the user id only from that identity,
  never from the query or body. Leave a route public only on purpose, as `/health` is.
  [`extendAuth.test.ts`](https://github.com/rajbos/ai-engineering-fluency/blob/main/sharing-server/src/test/extendAuth.test.ts)
  shows each pattern over real HTTP requests.
- **Add tables, don't widen `usage_uploads`.** Keeping downstream tables separate means
  core migrations and your migrations never conflict.
- **Join on `(user_id, dataset_id, day, workspace_id, machine_id)`** — the natural rollup
  key — and use a `LEFT JOIN`, since upload ordering between clients is not guaranteed.
- **Upsert on that key** so a re-upload of the same day replaces rather than duplicates.
- **Reuse `requireBearerAuth`.** A separate auth scheme would produce a different
  `user_id` and make the two datasets impossible to join.

## Security

- **Bearer token auth** — clients send a server-issued upload token (`aef_` + 256
  random bits). Only its SHA-256 is stored, with its owner, label, creation and
  last-use time and optional expiry. Tokens are owner-only, revocable from the
  dashboard, never reach admin actions, and stop working when the owner fails the
  `ALLOWED_GITHUB_ORG` check. With `ALLOW_GITHUB_TOKEN_UPLOADS=true` the server also
  accepts a raw GitHub token, validated against `GET https://api.github.com/user`
  (cached 10 minutes; bad tokens cached 1 minute). GitHub does not document a way to
  tell which app issued a token from that call, so that path cannot be limited to
  this project's clients: it is a migration aid only.
- **Admin actions are browser-only** — setting or clearing the team budget and sending
  the digest are forms on `/admin`, authorized server-side from the session's user row
  (the admin role bound to the GitHub ID at sign-in). No bearer token, GitHub or
  upload token, reaches an admin action, whatever `ALLOW_GITHUB_TOKEN_UPLOADS` says: the
  former admin API answers `403` before authenticating.
- **CSRF protection** — the dashboard OAuth flow uses a short-lived state cookie. The
  upload-token and admin forms are the only cookie-authenticated POSTs: they refuse
  cross-site requests (`Sec-Fetch-Site`, `Origin`) and require a CSRF token derived from
  the session cookie with the server secret.
- **Signed session cookies** — dashboard sessions use HMAC-SHA256-signed cookies
  storing only `{sub, iat, exp}`. User data is re-read from SQLite on each request.
- **XSS prevention** — all user-supplied strings are HTML-escaped before rendering.
- **Security headers** — the built-in pages send a Content-Security-Policy that only
  runs inline `<script>`/`<style>` blocks carrying a per-request nonce, plus
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and HSTS. Pages you add
  through `createApp({ extend })` are not covered; apply `secureHeaders` from
  `hono/secure-headers` to them yourself.

## Upgrading to upload tokens

Servers before upload tokens accepted any valid GitHub token as an API credential. From
this version, **API bearer auth accepts only server-issued upload tokens unless you set
`ALLOW_GITHUB_TOKEN_UPLOADS=true`**. Older clients get `401` with
`{"code":"upload_token_required"}` until they switch.

To upgrade an existing team without breaking uploads:

1. Deploy with `ALLOW_GITHUB_TOKEN_UPLOADS=true`. Nothing changes for clients; the
   server logs a warning on every start.
2. Ask each member to sign in to the dashboard, create an upload token, and set it in
   their client (VS Code: **Set Team Server Upload Token**; desktop app: **Team Server…** ›
   **Upload token**; GitHub Action: the `sharing-server-token` secret). Clients with an upload token stop sending GitHub tokens.
3. Remove `ALLOW_GITHUB_TOKEN_UPLOADS` (or set it to `false`) and restart.

New deployments should leave the flag unset. If you use `ALLOWED_GITHUB_ORG`, also set
`GITHUB_ORG_CHECK_TOKEN` so removed members' tokens stop working within 10 minutes.

## Privacy note

Unlike the Azure Storage backend which supports anonymized and pseudonymous modes,
the sharing server is **identified mode only** — every upload is linked to a GitHub
user ID. Workspace and machine names are included or excluded based on the extension's
`shareWorkspaceMachineNames` setting (off by default).

Identified storage does not grant peers access to those fields. The personal
dashboard, identity-free Team Insights and named admin views have separate
server-enforced access boundaries; see the [data separation contract](AGENTS.md).

## Data schema

```sql
users (
  id, github_id, github_login, github_name, avatar_url,
  created_at, last_seen_at, is_admin,
  admin_from_env   -- 1 when is_admin came from ADMIN_GITHUB_LOGINS / ADMIN_GITHUB_IDS
)

admin_bindings (
  login,       -- lowercased ADMIN_GITHUB_LOGINS entry (primary key)
  github_id,   -- numeric GitHub user ID that first signed in with it
  bound_at
)

ai_engineering_fluency_core_schema (
  id, owner, version   -- one row: which one-time core upgrades have run
)

usage_uploads (
  id, user_id, dataset_id, day, model,
  workspace_id, workspace_name, machine_id, machine_name, editor,
  input_tokens, output_tokens, interactions, schema_version,
  uploaded_at, fluency_json,
  estimated_cost_usd, client_version, activity_json   -- nullable team-safe extras
)
-- UNIQUE(user_id, dataset_id, day, model, workspace_id, machine_id, editor)
```

## Backup

The entire state is one SQLite file. Without `LOCAL_DATA_DIR` it lives at
`$DATA_DIR/sharing.db`; back it up with `sqlite3 sharing.db ".backup copy.db"` or
`sqlite3 sharing.db .dump` (a plain file copy of a WAL-mode database can miss recent rows).

### Automatic backup to Azure Files (`LOCAL_DATA_DIR` set)

In the Azure deployment SQLite runs on local container disk (`LOCAL_DATA_DIR`, set to
`/tmp/db`) and `DATA_DIR` (`/data`, the Azure Files mount) is only a backup store, because
SQLite cannot lock files on SMB. `startServer` restores on start and backs up every 5 minutes
(`backupIntervalMs`) and on SIGTERM/SIGINT:

- **Consistent snapshot.** Each backup is `VACUUM INTO` a temporary file on local disk, so it
  holds every committed row, including rows still in the `-wal` file. SQLite never opens a
  file on the share; the share only receives plain file copies.
- **Atomic replace.** The snapshot is copied to a temporary file beside `/data/sharing.db` and
  renamed over it, so a failed or interrupted copy never leaves a torn backup.
- **Dated generations.** The first backup of each UTC day is also kept as
  `/data/sharing.YYYY-MM-DD.db`; the newest 7 are kept and older ones pruned.
- **Never overwrite a good backup with an empty start.** If the backup exists but cannot be
  stat'ed or copied at startup (anything other than "file not found"), or `sharing.db` is
  missing while dated generations exist, the server starts on an empty database and refuses
  every backup until a restart restores it. A backup is also refused, with an error log line,
  when the existing backup has more than twice as many `users` rows as the live database.
  Set `BACKUP_ALLOW_SHRINK=true` for one run if such a drop is intended.
- **Visible status.** `GET /health` includes `backup.status` (`ok`, `failed`, `refused`,
  `pending` before the first attempt, or `disabled` without `LOCAL_DATA_DIR`) and
  `backup.lastSuccessAt`. Alert on anything other than `ok`/`pending`.

To restore an older generation, stop the server, copy `/data/sharing.YYYY-MM-DD.db` over
`/data/sharing.db`, and start it again.
