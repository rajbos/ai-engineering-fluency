# AI Engineering Fluency — Windows Desktop App

A lightweight Electron tray app that surfaces the same dashboards as the VS Code
extension (Details, Environmental Impact, Token Usage Chart, Efficiency, Work Items,
Repository Heatmap, Usage Analysis, Fluency Score, Scoring Guide, Diagnostics) outside of VS Code.

## Install

Download `AI-Engineering-Fluency-Setup-<version>.exe` from the newest
**Desktop App** release on the
[releases page](https://github.com/rajbos/ai-engineering-fluency/releases) and
run it. Windows x64 only for now.

The installer is not code-signed, so Windows SmartScreen shows "Windows
protected your PC" on first run — choose **More info → Run anyway**.

The app lives in the system tray. It checks for a new version shortly after
launch and every six hours, downloads it in the background, and offers
**Restart to install** in the tray menu (it also installs on the next quit).
**Check for updates** in the same menu checks on demand.

**Help → About AI Engineering Fluency…** opens the About window with the app logo,
project link and current version. The window opens at once and then starts a check,
showing checking, download progress, a ready-to-install action, or a retryable error
using the same updater state as the tray. While it is on screen, update results appear
only there and not as a Windows notification as well.

The **status bar** at the bottom of every view shows the tokens used today and in the
last 30 days, like the extension's status bar item in VS Code. Click it to open Details.
The tray icon's tooltip and the first line of its menu show the same values.

### Display settings

The window's **View** menu and the tray menu have three checkboxes, each the
desktop counterpart of a VS Code extension setting with the same default:

| Menu item | Extension setting | Default | What it does |
|---|---|---|---|
| **Compact numbers (1.2M)** | `display.compactNumbers` | on | Groups large numbers as 1.2M / 345K; off shows full numbers. |
| **24-hour clock** | `display.use24HourTime` | on | Usage Analysis shows session times as 14:30; off shows 2:30 PM. |
| **Hide automatic tool calls** | `display.hideAutomaticToolCalls` | on | Usage Analysis leaves the tool calls the agent makes on its own (file reads, searches) out of its tool lists; off shows every call. |

A change re-renders the open view at once and is kept across restarts in
`display-settings.json` in the app's `userData` folder
(`%APPDATA%\ai-engineering-fluency-desktop\`). **Open Display Settings** on
the Diagnostics view's **Display** tab shows the same checkboxes. That tab's
status-bar and monthly-budget inputs are VS Code-only and hidden here.

### What the app remembers

Choices you make in the views are kept in `view-state.json` in the same `userData`
folder (the counterpart of the extension's global state), so they survive restarts:

- **Insight cards** on Usage Analysis → Insights: dismissed, snoozed (7 days) and
  done cards stay that way. A card's buttons that only move between views (Activity,
  Corrections, Health, Skill Suggestions, Efficiency, ...) work; the ones that need
  VS Code (extensions view, `mcp.json`, Copilot Chat) are hidden.
- **Recent Sessions look-back** (Usage Analysis → Sessions): last 7 days, last 30
  days and this month come with the page; **last 90 days** is read on request in the
  background job process and kept until the next refresh.
- **Fluency Score tips** you dismissed per category, and **Reset Dismissed Tips**.
- **Details table sort and filters** and the **session columns** chosen on Usage Analysis.
- **Share the Fluency Score** (LinkedIn, Bluesky): the card is saved under
  `share-cards\` in `userData` (the ten newest are kept), the caption is copied, the
  platform's share page opens and the saved card is shown in Explorer so you can
  attach it. Mastodon and the PNG / PDF / PowerPoint export menu stay hidden: Mastodon
  needs your own instance, and PDF / PowerPoint export needs libraries the app does
  not bundle yet.

## Uploading to a team server

**Team Server…** in the app window's **File** menu, or in the tray menu, opens
a settings window that uploads this
machine's daily usage rollups to a self-hosted
[sharing server](../sharing-server/README.md), the same data the VS Code
extension's `backend.sharingServer.*` settings send. That lets the desktop app
feed one server while VS Code and VS Code Insiders feed others.

- **Server URL**: `https://` only (`http://` is accepted for `localhost`).
- **Sharing profile**, **dataset ID**, **lookback** and **include names** mean
  the same as the extension's `backend.sharingProfile`, `backend.datasetId`,
  `backend.lookbackDays` and `backend.shareWorkspaceMachineNames`. Use the same
  dataset ID as any other client uploading to the same server.
- **Upload token**: paste a token created on the server's dashboard (**Upload
  tokens** card; it starts with `aef_`). It is what the app sends when set, and
  servers refuse GitHub sign-in tokens unless their operator allows them. It is
  encrypted like the GitHub token below, in `team-server-upload-token.bin`;
  without an OS credential store it is kept only until the app restarts. The
  page never shows it again: **Remove token** deletes it.
- **Sign in with GitHub** (for servers that still accept GitHub tokens) uses the
  OAuth device flow (scope `read:user`); the token is encrypted with Windows' credential protection (Electron
  `safeStorage`) under `%APPDATA%\ai-engineering-fluency-desktop\team-server-token.bin`.
  Settings live next to it in `team-server.json`, with the last upload result.
- **Save** confirms with "Saved." or shows why the settings were rejected. The
  **Sync** section shows the last attempt, the last successful upload and the
  server's message or error, and updates live while the window is open.
- **Diagnostics** shows the signed-in GitHub login (GitHub Auth tab) and the
  Team Server state (Backend Storage › Team Server) from this sign-in. Its
  **Authenticate with GitHub**, **Configure/Manage Team Server** and
  "GitHub Authentication Required" buttons open this window; **Disconnect
  GitHub** signs out here (deletes the stored token). The view updates as the
  state changes.
- **OAuth client ID (publisher setup, once):** device-flow sign-in goes through
  one GitHub OAuth App owned by whoever publishes the app, with "Enable Device
  Flow" ticked. Its client ID is public and ships in the build as
  `GITHUB_OAUTH_CLIENT_ID` (`src/teamServer.ts`); people installing the app
  never set it, they only sign in. `AIEF_GITHUB_CLIENT_ID` overrides it for
  development. If it is empty, the sign-in button is disabled.
- **Org-restricted servers:** the server checks `ALLOWED_GITHUB_ORG` membership
  with its own `GITHUB_ORG_CHECK_TOKEN` when set. Without it the check falls
  back to the user's token, which lacks `read:org`, so only public org members
  get through.
- Each upload sends the daily rollups to `/api/upload` and the fluency score
  (the one the **Fluency Score** view shows) to `/api/fluency-score`, the same
  two calls the extension makes. They succeed or fail independently and the
  status shows both.
- Uploads run a minute after launch, then every 15 minutes, and on
  **Upload to team server now**. The tray shows the last result.

What is uploaded is decided by shared code, not by this app: the rollup builder
and payload live in `../src/teamServer/` and each session is parsed by the CLI's
session processing (`getSessionFileCacheForRollups`). The server replaces a
user's rows per (dataset, day) on each upload, so a repeat upload is idempotent.

## How it works

The desktop app does **not** reimplement the UI. It reuses the existing
artifacts from the other packages in this repo:

- **Webview bundles** — the IIFE panel bundles are copied from
  `../vscode-extension/dist/webview/` at build time (see
  [`esbuild.js`](esbuild.js) → `copyStaticAssets`). Each bundle already includes
  the `vscode-elements` web components it uses, so no separate toolkit is loaded.
- **Stats logic** — `src/main.ts` imports session discovery and stat
  calculations directly from `../cli/src/helpers` and
  `../vscode-extension/src/`.

### First launch reuses the VS Code extension's cache

Parsed sessions are cached in `~/.ai-engineering-fluency/cli-cache.json` (shared
with the CLI), so only the first launch parses every session file. When the
AI Engineering Fluency extension is installed in VS Code or VS Code Insiders,
that first launch starts from what the extension already parsed instead:

- **Session cache.** Before its first parse the app reads each edition's
  `%APPDATA%\Code[ - Insiders]\User\globalStorage\robbos.ai-engineering-fluency\cache_prod.snapshot.json`
  and imports every entry whose file still has the same mtime and size, converted
  to the desktop's cache shape (`importExtensionSessionCache` in
  `../cli/src/helpers.ts`, conversion in `../src/extensionSessionCache.ts`).
  Snapshots from an older extension cache version than this build understands,
  details-only placeholders, DB-backed sessions and files changed since are
  skipped; those sessions are parsed as before.
- **Copilot CLI OTel index.** The index of `~/.copilot/otel` is saved to the
  app's `userData` folder. On a cold start it begins from the extension's saved
  `copilot-cli-otel-index.json` when that one is further along, and reads only
  what was appended since, instead of the whole export (which can be many GB).

Both are read-only towards the extension: nothing is ever written to its
storage. Without the extension the app behaves as before. The import result is
logged to the console (`[cache-import]`, `[otel]`).

### Work Items and Repository Heatmap

Both views are built by the same shared code as the extension's panels
(`../src/workItemCollector.ts` + `../src/workItemsViewBuilder.ts`, and
`../src/repoHeatmapCollector.ts` + `../src/repoHeatmapViewBuilder.ts`) and run in the
job worker (`src/jobWorker.ts`) so reading every session log never blocks the main
process. Work Items covers the last 30 days of sessions. The Repository Heatmap keeps a
per-session scan cache, `repo-heatmap-cache.json`, in the app's `userData` folder
(owner-only, because it holds repository paths), so only the first open reads every log;
a missing or unreadable cache just means one full re-scan. Both are derived locally and
never uploaded. They open from the **Go** and tray menus: no other view links to them.

`src/preload.ts` exposes an `acquireVsCodeApi()` shim so the unmodified webview
bundles run without changes — `postMessage` is routed to the main process over
IPC. Panels are served from an in-process `app://` protocol handler rather than
from disk.

## Build

```sh
pnpm install
pnpm run build
```

The desktop build depends on the extension's webview bundles
(`../vscode-extension/dist/webview/*.js`). If those are missing, `esbuild.js`
builds the extension automatically before continuing, so a fresh checkout works
with a single `pnpm run build`.

That auto-build requires the extension's dependencies to be installed. If it
cannot complete it fails with a clear error rather than silently producing an app
with blank panels — in that case build the extension manually first:

```sh
cd ../vscode-extension && pnpm install && pnpm run compile
```

## Scripts

| Script                  | Purpose                                                        |
| ----------------------- | -------------------------------------------------------------- |
| `pnpm run build`         | Development bundle (sourcemaps, no minify) → `dist/`.          |
| `pnpm run build:production` | Production bundle (minified).                               |
| `pnpm run dev`           | Watch mode: rebuild on change and relaunch Electron.           |
| `pnpm start`             | Build then launch Electron once.                               |
| `pnpm run pack`          | Production build + `electron-builder --dir` (unpacked app), then `check:fuses:packaged`. |
| `pnpm run dist`          | Production build + NSIS installer → `release/` (never publishes), then `check:fuses:packaged`. |
| `pnpm run check:fuses`   | `package.json` still asks for every hardened Electron fuse (no build needed). |
| `pnpm run check-types`   | `tsc --noEmit`. See the caveat below.                          |

In development the app writes its Electron profile to `.dev-profile/` (kept out
of `%APPDATA%` so hot-reload restarts don't fight over a shared, locked cache).
`.dev-profile/`, the Electron logs, and `release/` are all git-ignored.

## Packaging

Installer config lives under `build` in [`package.json`](package.json).
Installers are written to `release/` (separate from the esbuild `dist/` output so
they are never re-packaged into the next build). Target: NSIS (x64).

[`build/installer.nsh`](build/installer.nsh) is a custom NSIS include that
electron-builder picks up automatically. It sets `ManifestDPIAware true` so the
installer and uninstaller render sharply on scaled (HiDPI) displays instead of
being bitmap-stretched by Windows.

### Electron fuses and ASAR integrity

`build.electronFuses` makes electron-builder flip Electron's
[fuses](https://www.electronjs.org/docs/latest/tutorial/fuses) in the packaged exe:
`ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` / `NODE_EXTRA_CA_CERTS` and `--inspect` are
ignored, the app loads only from `resources/app.asar`, `file://` gets no extra
privileges, cookies are encrypted, and the exe refuses to start if `app.asar` no
longer matches the header hash electron-builder embeds in it. Background jobs
use `utilityProcess`, which needs none of the disabled features, so keep it that
way (`child_process.fork` of the app exe would need `ELECTRON_RUN_AS_NODE`).

[`scripts/validate-desktop-fuses.js`](../scripts/validate-desktop-fuses.js) reads
the packaged exe (it never launches it) and fails `pack` / `dist`, and so the
installer PR check and the release, if a fuse is wrong, the app ships outside
`app.asar`, or the embedded integrity hash does not match. The installer is not
Authenticode-signed, so the integrity check stops a swapped `app.asar` but not
someone who can also rewrite the exe.

The bundled `makensis` cannot open paths longer than 260 characters. If
`pnpm run dist` fails with `!include: could not open file` from a deeply nested
checkout (for example a git worktree), build from a shorter path, such as a
drive mapped with `subst`.

## Releasing

1. Bump `version` in `package.json` (and `pnpm-lock.yaml`) and merge that.
2. Tag the merge commit `desktop/v<version>` and push the tag.

[`desktop-publish.yml`](../.github/workflows/desktop-publish.yml) then builds
the installer, creates the **Desktop App v<version>** release, and updates the
auto-update feed. Running that workflow manually builds the installer as a
workflow artifact without releasing anything.

### Why the update feed is a separate release

`electron-updater`'s GitHub provider reads `latest.yml` from the repository's
"latest release". This repo ships several products, so that is usually a VS Code
extension, CLI or JetBrains release with no `latest.yml` in it. The app
therefore uses the `generic` provider against a fixed URL: the rolling
`desktop-latest` release, which holds a single `latest.yml` whose download URLs
point at the installer in the versioned release. Do not delete that release or
tag — installed apps stop finding updates without it.

## Icons

`assets/icon.png` (512×512) is the installer/window icon — electron-builder
derives the multi-resolution `.ico` from it. It is also copied into `dist/` as
`about-logo.png` for the About window. `assets/tray-icon.png` (256×256) is
the system tray icon, copied into `dist/` at build time so both icons ship with
the packaged app. They are cropped from the shared 645×645 brand logo
(`../visualstudio-extension/src/AIEngineeringFluency/assets/logo.png`) and can be
regenerated with:

```sh
npx electron scripts/generate-icon.js
```

## Type checking

`pnpm run check-types` (`tsc --noEmit`) is a real, passing gate on the desktop
app's own TypeScript. `tsconfig.json` lists only `src/**/*.ts` as inputs and lets
`tsc` follow the actual import graph into `../cli` and `../vscode-extension`, so
those sibling sources are checked exactly as the desktop app consumes them — not
by globbing whole sibling trees (which previously dragged in unrelated CLI
command/test files with their own dependencies and pre-existing errors). `DOM` is
added to `lib` because some transitively-imported webview helpers (e.g.
`shared/dataLoader`) reference `window`.

Run it from `desktop/` after installing dependencies in the sibling packages so
their types (`chalk`, `sql.js`, `@types/node`) resolve:

```sh
(cd ../cli && pnpm install)
(cd ../vscode-extension && pnpm install)
pnpm install
pnpm run check-types
```

The authoritative build gate remains `pnpm run build` (esbuild, which follows only
the real import graph). `check-types` is the stricter companion that also reports
type errors in every file it touches.

## Staying in sync with the extension

The views are the extension's, but the host code around them (message handlers,
theme tokens, which views exist) is this app's own. `pnpm run check` runs the
type-check plus two checks that fail when that host code falls behind the
extension; the `desktop-build` workflow runs them on every PR that touches
`desktop/`, `src/`, `cli/` or the extension's sources.

- `pnpm run check:contract` — every message a bundled view can post is handled in
  `registerIpcHandlers` or listed in
  [`src/unsupportedWebviewCommands.json`](src/unsupportedWebviewCommands.json).
  Hiding a control is done there (status `hidden` plus its selectors), not in
  `main.ts`. When you add a handler, remove the command's entry.
- `pnpm run check:shell` — the `--vscode-*` theme tokens come from the
  visual-view-diff harness's `lib/theme-*.css`; add a missing token there.
- Screenshots: a PR touching `desktop/` gets before/after screenshots of every
  panel in the CI screenshot comment (`scripts/desktop-visual-diff.js`, run from
  the repo root; output in `visual-output/`).
- `pnpm run check:render` — after `pnpm run build`: builds every panel page with
  `src/panelPage.ts` over fixture sessions and loads it headlessly (needs
  Playwright); fails on script errors, an empty `#root` or a missing codicon font.
  Page-building code belongs in `panelPage.ts` (no `electron` import), not `main.ts`.
- `pnpm run check:views` — reports extension views this app does not ship yet.

Details: [docs/VALIDATION.md](../docs/VALIDATION.md#desktop-app).
