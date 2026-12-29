# Change Log

All notable changes to the sharing server (`@rajbos/ai-engineering-fluency-sharing-server`) will be documented in this file.

## [Unreleased]

## [0.6.0] - 2026-12-29

### Upgrade notes
- **Before you upgrade, check that `ADMIN_GITHUB_LOGINS` or `ADMIN_GITHUB_IDS` names your admins.** The first start of this version upgrades the database once. If neither variable names anyone, **every existing admin loses the role**, admins set by hand in SQLite included. The log names them. To restore access, set either variable, restart and sign in again. If a variable does name someone, only the admins it names keep the role, as before. After the upgrade you can still leave both empty and manage admins by hand in SQLite
- **The Compose file now passes `ADMIN_GITHUB_LOGINS` and `ADMIN_GITHUB_IDS` to the container.** If your `.env` already lists admins, that list takes effect when you update the Compose file, and admins it does not name lose the role
- **Behind a reverse proxy? Set `TRUSTED_PROXY_HOPS`** (usually `1`). `x-forwarded-for` is no longer trusted by default, so without it all clients behind your proxy share one address in the per-IP limits. Azure Container Apps is detected and needs no change. Also make sure clients cannot reach the server's port directly
- **Everyone signs in to the dashboard once more.** On HTTPS the session cookie is now `__Host-sharing-session`. Downstream servers that read the cookie with `getCookie(c, COOKIE_NAME)` must use `getSessionUserFromRequest(c)` or `sessionCookieName()` instead. A `BASE_URL` of `http://localhost` (or `127.0.0.1`, `[::1]`) keeps the unprefixed names
- **Update the server before or together with the clients.** Clients now send one machine ID per computer, derived from its hostname. Until every client on a computer is updated, its recent days can be counted twice; this corrects itself for the days the updated clients upload again. Renaming a computer, or rebuilding a container that keeps its session files, starts a new machine ID and leaves the old rows in place, so give such a container a fixed hostname. Usage from CLI sessions moves from "copilot-cli" and "unknown" to the repository it belongs to

### Security
- Removing the last admin from `ADMIN_GITHUB_LOGINS` / `ADMIN_GITHUB_IDS` now revokes the role. An empty list used to be ignored, so the removed admin kept access to the admin dashboard
- The session and OAuth state cookies carry the `__Host-` prefix, so a sibling subdomain can no longer plant one and sign a visitor in to someone else's account (login CSRF)
- The dashboard escapes the category icon of an uploaded fluency score like every other field
- The per-IP limits can no longer be bypassed by forging `x-forwarded-for` on a server that clients reach directly
- With `ALLOW_GITHUB_TOKEN_UPLOADS=true`, a GitHub token is no longer accepted unchecked while the server's budget of GitHub identity checks is used up. A token GitHub accepted in the last 24 hours is now re-checked from a reserved budget that unknown tokens cannot spend, so members still keep working during a flood, and a revoked token or a removed organization member is refused within 10 minutes
- Concurrent requests from one user share a single GitHub organization-membership or token check instead of each starting their own with the server's `GITHUB_ORG_CHECK_TOKEN`
- **Container image:** base image moved to Node 24.24.0, Debian security updates are applied at build time, and the unused npm, npx, corepack and yarn are removed from the runtime image. This clears the open Grype findings on the published image: OS packages, the Node binary and npm's bundled dependencies such as `tar`
- The weekly image secret scan also recognizes GitHub's stateless App installation tokens (`ghs_<APPID>_<JWT>`), which its token pattern missed

### Bug Fixes
- **Uploads from a second machine no longer erase the first one's days.** An upload replaced everything the user had stored for each uploaded day, so a laptop and a container that shared a dataset kept overwriting each other. It now replaces only what that machine uploaded before. This needs both the updated server and updated clients: rows from older clients are still replaced by any of the user's uploads, so one computer is not counted twice

## [0.5.1] - 2026-12-15

### Upgrade notes
- **The library now uses Hono 5.** Downstream Hono 4 consumers must migrate; CommonJS TypeScript consumers need TypeScript 5.9 or newer with `module: Node20` and `moduleResolution: Node16`, or an appropriate bundler configuration (#3098)
- **API bearer auth now accepts only server-issued upload tokens by default.** Clients that send a GitHub token get `401` with `{"code":"upload_token_required"}`. To upgrade without breaking uploads, set `ALLOW_GITHUB_TOKEN_UPLOADS=true`, have members create upload tokens on `/dashboard` and set them in their clients, then remove the flag. With `ALLOWED_GITHUB_ORG`, also set `GITHUB_ORG_CHECK_TOKEN` so removed members' tokens stop working within 10 minutes (see the README's "Upgrading to upload tokens")
- **The admin API is gone; admin actions are forms on `/admin`.** `PUT`/`DELETE /api/team/budget` and every `/api/admin/*` route (`GET /api/admin/budget/members`, `POST /api/admin/digest/send`) now answer `403 {"code":"admin_dashboard_only"}` to every caller. Set or clear the team budget and send the digest under **Admin actions** on `/admin`; per-member budget proximity stays in the `/admin` table. Scripts that called these routes with a token must move to the dashboard

### Features
- **Upload tokens**: members create, list and revoke revocable `aef_…` upload tokens (optional 30/90/365-day expiry) on their own dashboard. A token is shown once; only its SHA-256 is stored. Tokens are owner-only, never reach admin actions, re-checked against `ALLOWED_GITHUB_ORG` on use, and their create/revoke actions are audit-logged
- Correction hotspots on `/team` get a per-repository drill-down: pick a listed repository to chart its daily correction moments, team total next to your own (`practice.corrections.trendsByRepository` in the projection) (#3047)
- **Practice deltas on Team Insights**: `/team` shows a "Change vs previous N days" card comparing correction moments, skill calls, skill-candidate sessions and MCP calls with the same-length window before the selected period, for the team total and for you. `/api/team-insights` carries the same numbers as `practice.deltas`; still team aggregates and your own numbers only, never per person (#3046)
### Security
- Bearer auth no longer trusts any GitHub token for a user, whichever app issued it: the default credential is a server-issued upload token, and GitHub tokens are accepted only behind `ALLOW_GITHUB_TOKEN_UPLOADS=true`
- No bearer token can perform an admin action: setting or clearing the team budget and sending the digest moved to CSRF-protected forms on `/admin`, authorized from the signed-in session, and the former admin API refuses every caller before authenticating, so a leaked token, an admin's included, cannot reach admin actions
- The weekly image security scan now also scans the published image for secrets: its filesystem for secret-shaped content and for `.env`, database, SSH-key or git-credential files, and its config and history for any secret variable baked in (SS-16, #2893)
- Admin logins are now bound to the GitHub account that claims them: each `ADMIN_GITHUB_LOGINS` entry is pinned to the numeric GitHub user ID that first signs in with it, so a renamed or deleted admin login re-registered by someone else no longer grants admin. A mismatched sign-in is refused, audited (`admin-role.binding-mismatch`) and logged; `/admin` lists the bindings; optional `ADMIN_GITHUB_IDS` pins admins by ID. On upgrade, current admins are bound automatically. A listed login whose user is not yet admin now gets the role at that user's next sign-in rather than at startup, and an admin who renames on GitHub loses the role until the new login is listed
- One client can no longer lock members out of uploads and sign-in by spending the server's budget of GitHub identity checks: malformed bearer tokens are refused before any check, sign-ins get their own budget, one address may spend only a small share, and tokens GitHub accepted in the last 24 hours keep working while the budget is exhausted. Per-IP limits now use the `x-forwarded-for` entry added by the trusted proxy (new `TRUSTED_PROXY_HOPS`, default `1` for Azure Container Apps) instead of the client-written first entry, and ignore `x-real-ip`. Pre-2021 GitHub tokens without a `gh*_` prefix are no longer accepted
- A failed weekly-digest delivery no longer writes the `DIGEST_WEBHOOK_URL` (a credential for Slack/Teams webhooks) into the server log or the admin-visible digest status; a `.dockerignore` keeps `.env` and database files out of the Docker build context (#2893)
- A member can no longer make the weekly digest post `@channel`, `@here` or a disguised link to the team's Slack or Teams channel through an uploaded model name. The digest renders every uploaded label in a code span, escapes `&`, `<` and `>` for Slack, and strips HTML and `[text](url)` link syntax for Teams. Uploads now reject model and editor names containing `<`, `>`, backticks or control characters; real model IDs such as `claude-opus-4-1[1m]` and placeholders such as `<synthetic>` are still accepted. Only the rejected entry is dropped, and the response names it in `errors`
### Bug Fixes
- An admin whose admin role is removed now loses access to the admin API (`/api/admin/*`, `PUT`/`DELETE /api/team/budget`) at once, instead of keeping it for up to 10 minutes through the cached bearer token (#2890)

## [0.5.0] - 2026-12-12

### Upgrade notes
- Public Wrapped links were removed before any release. A server that ran an unreleased build may still hold a `wrapped_shares` table, which nothing reads, serves or purges any more. If `WRAPPED_SHARING_ENABLED` was ever `true` there, back up the database and delete the published reviews with `sqlite3 /data/sharing.db "DROP TABLE IF EXISTS wrapped_shares;"` (use your `DB_PATH` if it differs)

### Features
- **Team budget**: an admin can set a monthly team budget (`PUT`/`DELETE /api/team/budget`, audit-logged). `/team` shows a Team budget card with the team's spend against it, and `/admin` shows how close each named member is. Advisory only: GitHub's own Copilot budgets remain the enforced limit (#2950)
- **Weekly digest webhook**: set `DIGEST_WEBHOOK_URL` (with `DIGEST_DAY_OF_WEEK`) to post a weekly, aggregate-only team summary to Slack, Teams or any JSON endpoint, at most once a week, with retries. Admins can send one now with `POST /api/admin/digest/send`. See [WEEKLY-DIGEST.md](../docs/features/WEEKLY-DIGEST.md) (#2950)
- **Team practice insights**: the extension and the desktop app now upload count-only practice signals, and `/team` shows them as team aggregates: skill candidates, correction hotspots per repository, skill and MCP server adoption, a fluency distribution, and team-vs-you trends for corrections, skill calls and MCP calls. `/admin` adds a named per-member practice view (#2822, #2865)
- **AI spend**: the new PR AI-cost GitHub Action can report repository AI spend (`POST /api/repos/:owner/:repo/ai-spend`), shown as identity-free team aggregates on the new `/ai-spend` page and via `GET /api/repos/:owner/:repo/ai-spend` (#2824)

### Bug Fixes
- Sessions from the GitHub Copilot app are labelled **Copilot App** instead of "Copilot CLI (App)" (#2989)
- Copilot **Edit mode**, which Copilot no longer offers, is no longer counted in team rollups (#2864)

## [0.4.0] - 2026-11-26

### Upgrade notes
- **A strong `SESSION_SECRET` is now required.** The server refuses to start unless `NODE_ENV` is `development` or `test`, or `SESSION_SECRET` is at least 32 characters, has no surrounding whitespace and is not a documented placeholder. Set one before upgrading (#2412)
- **Session and sign-in cookies are now `Secure` unless `NODE_ENV` is `development` or `test`** (previously only when it was `production`). A deployment served over plain HTTP on a host other than localhost must run behind TLS, or sign-in fails (#2594)
- **`getTeamInsights()` returns more data:** team-aggregate `dimensions`, `trends`, `activity` and `cost` breakdowns (model, editor, repository, tool and MCP-server names, team totals plus the viewer's own share) and `unnamedRepositories`. Routes that serialize the whole result now expose these aggregates too. No peer identity is added; see [AGENTS.md](AGENTS.md) (#2598)
- **The built-in dashboard pages now send a Content Security Policy** with a per-request script nonce, plus other security headers. Routes added through `extend` keep their own headers (#2594)
- **Request bodies are size-limited.** Uploads are capped at about 20 MiB, which fits the 500-entry batches the clients send (#2594)
- **`engines.node` is now `>=22.14.0`** (was `>=22.5.0`) (#2416)
- The database gains three nullable columns for the new upload fields. They are added automatically and idempotently on startup, so an existing 0.3.0 database needs no manual migration

### Features
- Team Insights shares model, editor, repository, tool and MCP-server breakdowns, daily activity and estimated cost with the team as aggregates plus your own numbers, never per peer (#2598)
- Uploads accept a per-row cost estimate, the client version and validated activity counters from the VS Code extension and the desktop app. Older clients without these fields are still accepted (#2594, #2598)
- The dashboards are usable on phones (#2279)

### Security
- Defence in depth: request body limits, CSP and security headers, `Secure` cookies and a non-root container (#2594)
- The server refuses to start in production without a strong `SESSION_SECRET` (#2412)

### Bug Fixes
- The container mounts the Azure Files share as its `node` user, so backups no longer fail with `EPERM` (#2677)
- Startup: when an existing backup cannot be restored, the server retries, then starts without ever overwriting that backup with its empty database. Backups stay off, and are logged as skipped, until a restart restores the backup. Previously the periodic backup replaced the good backup with the empty one (#2750)
