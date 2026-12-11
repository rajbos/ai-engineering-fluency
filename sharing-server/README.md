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
                         (GitHub session)       │
                                        [Sharing Server]
                                               │
                                         SQLite DB (./data/)
                                               │
[Web Browser]  ──OAuth login──►  GET /dashboard
```

The dashboard pages are responsive: sign in from a phone browser and the header,
stat cards, charts and upload breakdown reflow to fit the screen.

**The extension already holds a GitHub OAuth session** (the same one used by Copilot
and GitHub PR statistics). When you configure a sharing server endpoint URL, the
extension automatically uses that token for uploads — no API keys, no copy-paste,
no new consent required.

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

That's it. The extension will start uploading data automatically. No authentication
prompt — it reuses your existing GitHub session.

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
| `ALLOWED_GITHUB_ORG` | ❌ | If set, only members of this GitHub org can upload data |
| `WRAPPED_SHARING_ENABLED` | ❌ | Set to `true` to let members publish their Wrapped review to an anonymous link (`/w/<id>`). Off by default: it is the only route that serves data without signing in. See [Published Wrapped links](#published-wrapped-links) |
| `WRAPPED_SHARE_TTL_DAYS` | ❌ | Days a published Wrapped stays reachable, counted from its latest publish (whole number 1-3650, default `365`; any other value falls back to `365`). Applies to links published after the change. See [Published Wrapped links](#published-wrapped-links) |
| `ADMIN_GITHUB_LOGINS` | ❌ | Comma-separated GitHub logins to auto-grant admin access (e.g. `alice,bob`). When set, this list is authoritative: listed users get admin, all others do not. Leave unset to manage admins manually via SQLite. |

## REST API

### Upload daily rollups (used by the VS Code extension)

```
POST /api/upload
Authorization: Bearer <github-token>
Content-Type: application/json

[
  {
    "day": "2026-04-21",
    "model": "gpt-4o",
    "workspaceId": "my-project",
    "workspaceName": "My Project",
    "machineId": "laptop-abc123",
    "machineName": "My Laptop",
    "editor": "Copilot CLI (App)",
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

### Other endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | Public | Health check |
| `GET` | `/api/me` | Bearer token | Current user info |
| `GET` | `/api/data?days=30` | Bearer token | Own usage data (last N days) |
| `GET` | `/auth/github` | Public | Dashboard login (OAuth redirect) |
| `GET` | `/auth/github/callback` | Public | OAuth callback |
| `GET` | `/auth/logout` | Session | Clear session |
| `GET` | `/dashboard` | Session cookie | Web dashboard |
| `GET` | `/team?days=30` | Session cookie | Identity-free Team Insights page |
| `GET` | `/ai-spend?period=YYYY-MM` | Session cookie | AI spend panel — per-repository team aggregates reported by the PR AI-cost GitHub Action |
| `GET` | `/team/export?days=30&format=csv` | Session cookie | Team Insights download (`csv` or `json`), using the same safe projection |
| `GET` | `/api/team-insights?days=30` | Bearer token | Identity-free team totals and own comparison |
| `POST` | `/api/repos/:owner/:repo/ai-spend` | Bearer token | Store a repo-level AI-spend aggregate (optionally keyed to a PR); allowlisted aggregate fields only — see [docs/specs/pr-ai-cost-action.md](../docs/specs/pr-ai-cost-action.md). Trust model: any authenticated team member may report for any repo slug (no repo-ownership check, by design — see [TEAM-DATA-SCOPE.md](../docs/sharing-server/TEAM-DATA-SCOPE.md#repo-ai-spend-issue-2805)); rows are per-uploader, idempotent and rate-limited, and per-user rows are never exposed |
| `GET` | `/api/repos/:owner/:repo/ai-spend?period=YYYY-MM[&pr=N]` | Bearer token | Identity-free team aggregate of reported AI spend for one repo+month (or PR) |
| `GET` | `/api/team/budget?monthKey=YYYY-MM` | Bearer token | Team-aggregate budget status for one UTC month (`budget: null` when unset); the same card renders on `/team` |
| `PUT` | `/api/team/budget` | Bearer token, **admin** | Upsert the advisory monthly team budget `{ monthKey?, kind: "tokens"\|"cost_usd", limit, warningPct?, exceededPct? }`; writes an audit-log entry |
| `DELETE` | `/api/team/budget?kind=…[&monthKey=…]` | Bearer token, **admin** | Clear one budget kind for a month; audit-logged |
| `GET` | `/api/admin/budget/members?monthKey=YYYY-MM` | Bearer token, **admin** | Per-member proximity to the active team budget (`{ userId, login, spent, pct }`, pct desc) — admin-only, also shown on `/admin`; never on member surfaces |
| `POST` | `/api/admin/digest/send` | Bearer token, **admin** | Send the weekly team digest to the configured `DIGEST_WEBHOOK_URL` now (the scheduler also sends it weekly — see [docs/features/WEEKLY-DIGEST.md](../docs/features/WEEKLY-DIGEST.md)) |
| `POST` | `/api/wrapped-shares` | Bearer token | Publish (or replace) your Wrapped review for one period: `{ payload, image? }`. Returns `{ id, path }`. `403` unless `WRAPPED_SHARING_ENABLED=true` |
| `GET` | `/api/wrapped-shares` | Bearer token | Your own published reviews |
| `DELETE` | `/api/wrapped-shares/:id` | Bearer token | Stop sharing one of your reviews |
| `GET` | `/w/:id` | **Public** | A published Wrapped review as a short animated page (plain scrolling page with reduced motion or without script) |
| `GET` | `/w/:id/card.png` | **Public** | Its summary image; also the link preview (`og:image`) |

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
| Per IP (all requests) | 200 requests / minute |
| Per user (uploads) | 100 upload requests / hour |
| Per IP (public `/w/*` pages) | 60 requests / minute, then `429` with `Retry-After` |
| All clients together (public `/w/*` pages) | 1,200 requests / minute, then `503` with `Retry-After` |

The two public limits run before any database lookup, and the shared one holds even when a
flood rotates or spoofs client addresses (`x-forwarded-for` is only as trustworthy as the
proxy in front of the server). Public responses are cacheable for 5 minutes, so put a
reverse proxy or CDN in front if the links will be posted widely: the in-process limits
keep the server responsive, they do not absorb a volumetric attack.

### Caching of published Wrapped reviews

The public `/w/<id>` page and its `card.png` are the only responses meant to be cached by
browsers and proxies. Every other route sends `Cache-Control: private, no-store`.

| Layer | What is kept | For how long | When it is dropped |
|---|---|---|---|
| Browser, CDN or reverse proxy | The page or image | 5 minutes (`Cache-Control: public, max-age=300`) | After 5 minutes it asks again with the `ETag`; an unchanged share answers `304 Not Modified` with no body |
| The server's own lookup | Up to 200 recent lookups, including ids that do not exist | 1 minute | At once, for that id, when its owner republishes or stops sharing |
| The database | The share | `WRAPPED_SHARE_TTL_DAYS` (default 365) | When its owner stops sharing; expired shares are deleted at startup, every hour and on every publish |

**What this means for stopping or replacing a share:** the server answers `404` (or the new
version) immediately, but a browser or CDN that already fetched the page can keep showing the
old copy for up to 5 minutes. A link already pasted into a chat app keeps the preview image that
app stored when it unfurled the link; most apps fetch it once, so only the app can remove it.
Rate-limited and error responses (`429`, `503`, `404`) are never cached as a share.

## Published Wrapped links

Members publish a Wrapped review from the VS Code extension's Wrapped view (see
[docs/features/WRAPPED.md](../docs/features/WRAPPED.md#sharing)). Each member has at most one
link per period: one per calendar year, one for the last 90 days and one for the last 30 days.

### Lifetime

- A link expires `WRAPPED_SHARE_TTL_DAYS` days (default 365) after it was **last** published.
  The expiry date is stored with the share when it is published, so changing the setting
  affects only links published or republished afterwards; existing links keep their date.
- Publishing the same period again replaces the page and image, **keeps the same URL**, and
  sets a fresh expiry date.
- An expired link answers `404 Not found`, exactly like an unknown id. Expired rows are
  deleted at startup, every hour and before every publish, so publishing a period whose link
  has expired creates a new URL.
- The setting takes a whole number of days from 1 to 3650. Anything else (empty, `0`,
  `5000`, `abc`) silently falls back to 365, so check the value if links last longer than
  you expected.

### Stop sharing

`DELETE /api/wrapped-shares/<id>` (the extension's **Stop sharing** button) deletes the row,
image included, at once; a member can delete only their own shares. The link then answers
`404` and cannot be restored: sharing again creates a new URL. Members can list and delete
their shares even while Wrapped sharing is turned off.

### Caching

The cache only makes a widely posted link load fast; it never keeps a share alive. The layers
and their lifetimes are in [Caching of published Wrapped reviews](#caching-of-published-wrapped-reviews).
In short, the server answers a Stop sharing or a republish on the next request, but a browser
or CDN that already fetched the page can keep showing its copy for up to 5 minutes. Near
expiry, the server's 1-minute lookup cache and the 5-minute HTTP cache can add up to about 6
minutes. `404` answers carry `Cache-Control: no-store`, so a CDN that honors the headers never
hides a share behind a stored `404`.

### Turning sharing off

Set `WRAPPED_SHARING_ENABLED` to anything other than `true` (or remove it) and restart the
server. While it is off:

- every `/w/<id>` page and image answers `404`, like an unknown link;
- `POST /api/wrapped-shares` answers `403`, so nobody can publish;
- members can still list and delete their own shares.

Turning it off does **not** delete anything. If you turn it back on, links that have not
expired work again with the same URLs. To remove all published reviews for good, delete the
rows from the `wrapped_shares` table (after a [backup](#backup); use your `DB_PATH` if it differs):

```sh
sqlite3 /data/sharing.db "DELETE FROM wrapped_shares;"
```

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

### Extension points

| Export | Purpose |
|---|---|
| `createApp({ extend })` | Register routes **before** the built-in ones. Because Hono matches in registration order, this also lets you override a built-in path. |
| `createApp({ healthExtra })` | Merge extra fields into `/health`. |
| `createApp({ navExtra })` | Add links to the built-in page headers, so a page you mount through `extend` is reachable from the UI instead of by URL only. Scoped to that app. Labels are escaped, and an href that is not same-origin once the URL is parsed is dropped. |
| `createApp({ mountApi, mountDashboard })` | Opt out of the built-in route groups. |
| `registerSchemaExtension(name, fn)` | Add tables/indexes/migrations. Call before the first `getDb()`. |
| `requireBearerAuth` | Authenticate with the same GitHub token as `/api/upload`, so your rows share the same `user_id`. |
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
- **Add tables, don't widen `usage_uploads`.** Keeping downstream tables separate means
  core migrations and your migrations never conflict.
- **Join on `(user_id, dataset_id, day, workspace_id, machine_id)`** — the natural rollup
  key — and use a `LEFT JOIN`, since upload ordering between clients is not guaranteed.
- **Upsert on that key** so a re-upload of the same day replaces rather than duplicates.
- **Reuse `requireBearerAuth`.** A separate auth scheme would produce a different
  `user_id` and make the two datasets impossible to join.

## Security

- **Bearer token auth** — the extension sends your GitHub OAuth token. The server
  validates it against `GET https://api.github.com/user` and caches the result for
  10 minutes. Bad tokens are cached for 1 minute to prevent API spam.
- **CSRF protection** — the dashboard OAuth flow uses a short-lived state cookie.
- **Signed session cookies** — dashboard sessions use HMAC-SHA256-signed cookies
  storing only `{sub, iat, exp}`. User data is re-read from SQLite on each request.
- **XSS prevention** — all user-supplied strings are HTML-escaped before rendering.
- **Security headers** — the built-in pages send a Content-Security-Policy that only
  runs inline `<script>`/`<style>` blocks carrying a per-request nonce, plus
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and HSTS. Pages you add
  through `createApp({ extend })` are not covered; apply `secureHeaders` from
  `hono/secure-headers` to them yourself.
- **Anonymous Wrapped pages are opt-in** — `/w/<id>` answers only when
  `WRAPPED_SHARING_ENABLED=true`, only for reviews a signed-in member published, and only
  with a validated allowlist of fields that has no place for a name, repository or cost.
  Link ids are 128 random bits. See the [data separation contract](AGENTS.md#public-wrapped-shares).
- **No API keys** — authentication is fully managed by GitHub OAuth; there are no
  API keys to issue, rotate, or leak.

## Privacy note

Unlike the Azure Storage backend which supports anonymized and pseudonymous modes,
the sharing server is **identified mode only** — every upload is linked to a GitHub
user ID. Workspace and machine names are included or excluded based on the extension's
`shareWorkspaceMachineNames` setting (off by default).

A published Wrapped review is the exception a member opts into per review: the public
page shows their totals, top models and tools, style and fluency stages, without their
name. They can remove it at any time, and it expires after a year by default (see
[Published Wrapped links](#published-wrapped-links)).

Identified storage does not grant peers access to those fields. The personal
dashboard, identity-free Team Insights and named admin views have separate
server-enforced access boundaries; see the [data separation contract](AGENTS.md).

## Data schema

```sql
users (
  id, github_id, github_login, github_name, avatar_url,
  created_at, last_seen_at, is_admin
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

The entire state is one SQLite file at `/data/sharing.db` (or the path in `DB_PATH`).
Back it up with any tool that can copy files, or use `sqlite3 /data/sharing.db .dump`.
