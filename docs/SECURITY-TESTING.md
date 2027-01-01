# Security testing and pen-test plan

This document defines the security checks we want in place for everything we publish.
It is the catalog the pen test is derived from: each check has a stable ID, a tier (how
often it runs) and a status, so each gap can become an issue.

- To **report** a vulnerability, follow [SECURITY.md](../SECURITY.md); do not open a public issue.
- The sharing server's privacy contract is authoritative in
  [sharing-server/AGENTS.md](../sharing-server/AGENTS.md). This plan tests it, it does not restate it.
- [VALIDATION.md](VALIDATION.md) describes the functional checks that already exist.

## Method

1. **Inventory** the surfaces and their trust boundaries (below).
2. **Threat-model each surface with STRIDE** (below): for every surface, ask which of the six
   threat categories apply and write the concrete threat.
3. **Turn each threat into a check** with an ID, a tier and a status.
4. **Rank** gaps by likelihood × impact and file one issue per implementable check.

### STRIDE categories used here

| Letter | Threat | Violated property | Typical question for us |
|---|---|---|---|
| **S** | Spoofing | Authenticity | Can someone act as another user, server, publisher or workflow? |
| **T** | Tampering | Integrity | Can data, code, a build artifact or an update be altered? |
| **R** | Repudiation | Non-repudiation | Can an action happen with no trace of who did it? |
| **I** | Information disclosure | Confidentiality | Can prompts, paths, repo names, tokens or peer data leak? |
| **D** | Denial of service | Availability | Can input exhaust CPU, memory, disk or the service? |
| **E** | Elevation of privilege | Authorization | Can a lower-privileged actor reach higher-privileged behavior? |

### Tiers

| Tier | Meaning |
|---|---|
| **PR** | Automated on every pull request |
| **Sched** | Automated on a schedule or per release |
| **Manual** | Hands-on pen test, per release or quarterly; agent-assisted where possible |

### Status

**Have** (exists today), **Partial** (exists but incomplete), **Gap** (to implement).
Status reflects what was observed in the repository when this was written; verify before relying on it.

### Rules of engagement

- Test only isolated fixtures and local instances. Never read user or production data, never call
  live GitHub, never attack the production sharing-server deployment or the marketplaces.
- Never launch a real editor or IDE (see [AGENTS.md](../AGENTS.md)); use headless tooling.
- Use synthetic sentinel values in test data (fake peer names, repo names, tokens) so a leak is greppable.
- Findings go to private vulnerability reporting while unfixed; file public issues only for
  hardening work that discloses nothing exploitable.

## Surfaces and trust boundaries

| ID | Surface | What crosses the boundary | Highest-risk data |
|---|---|---|---|
| **SS** | Sharing server (`sharing-server/`, npm package, `ghcr.io` image) | Network requests from members, admins, anonymous users; GitHub OAuth; uploads from extensions | Personal rollups, team data, identity |
| **WV** | Webviews (VS Code, Visual Studio, JetBrains, desktop panels) | Untrusted text from session logs rendered as HTML; `postMessage` commands | Prompts, file paths, repo names |
| **DK** | Desktop app (`desktop/`, Electron) | IPC, external URLs, auto-update, stored credentials | Team-server token, local logs |
| **PA** | Local parsers and shared `src/` (also used by CLI) | Session files written by other tools or by an attacker-influenced repo | Host filesystem, CPU, memory |
| **CL** | CLI, npm package, `github-action/` | Arguments, environment, uploads, action inputs | Tokens, uploaded rollups |
| **AG** | Agents and skills (`.github/`, `.claude/`, Copilot plugin `copilot-app/`) | Model input from issues/PRs/log files; commands skills run | Repo write access, secrets |
| **CI** | CI/CD and release workflows (`.github/workflows/`) | Fork PRs, issue text, third-party actions, publish tokens | Publish credentials, repo write |
| **DS** | Distribution (VS Code Marketplace, Open VSX, JetBrains, Visual Studio, npm, GitHub Releases) | Installed artifacts | Users' machines |
| **DA** | Data at rest and exported/shared data (local caches, exports, share cards, Azure storage loader, badge app) | Files and uploads | PII, repo names, tokens |

## STRIDE analysis per surface

Each row is a threat and the check that tests or prevents it.

### SS: Sharing server

| Check | STRIDE | Threat | Check / pen-test action | Tier | Status |
|---|---|---|---|---|---|
| SS-01 | S | Forged or replayed session cookie, bearer token or OAuth callback (state/CSRF) | Fuzz session and token handling; verify OAuth `state` and redirect URI validation; cookie flags (`HttpOnly`, `Secure`, `SameSite`). Session revocation (a per-user `session_epoch`: sign-out ends every session of that user) and the 10-minute org re-check for cookie sessions (needs `GITHUB_ORG_CHECK_TOKEN`; without it membership is checked only at sign-in, as documented) are covered too. Bearer auth uses server-issued, hashed, revocable upload tokens; raw GitHub tokens (from any app) only with `ALLOW_GITHUB_TOKEN_UPLOADS=true`, and upload-token owners are re-checked against `ALLOWED_GITHUB_ORG` on use (`uploadTokens.test.ts`). Automated in `sharing-server/src/test/authSpoofing.test.ts`, `cookieSecurity.test.ts` and `extendAuth.test.ts` | Manual + PR | Have |
| SS-02 | S | Uploader claims another user's identity | Verify identity is derived only from the authenticated principal, never from body or query | PR | Have (`sharing-server/src/test/uploaderIdentity.test.ts`) |
| SS-03 | T | State-changing routes accept cross-site requests | CSRF test on every non-GET route and on logout/admin actions (`sharing-server/src/test/csrf.test.ts`: routes enumerated from the app; non-GET routes are bearer-only except the upload-token and `/admin` forms, which refuse cross-site requests and need a per-session CSRF token; cookie GET pages are read-only, no CORS) | PR | Have |
| SS-04 | T | Upload payload alters another user's data or injects stored script | Boundary-value and malformed upload tests; stored-XSS sentinel in every uploaded string (`sharing-server/src/test/uploadSecurity.test.ts`) | PR | Have |
| SS-05 | R | Admin actions leave no audit trail | Review which admin and delete actions are logged and for how long ([review](#ss-05-admin-audit-trail-review)); `auditLog.test.ts` covers the audited actions | Manual + PR | Have |
| SS-06 | I | IDOR: user A reads user B's personal data via ids or query params | Authorization matrix: anonymous / user A / user B / admin against every route (`sharing-server/src/test/authzMatrix.test.ts`; fails when a new route is not classified) | PR | Have |
| SS-07 | I | Team surfaces leak peer identity or label-to-peer pairing | Sentinel tests over full HTML, embedded scripts, JSON, CSV (contract in `sharing-server/AGENTS.md`) | PR | Have |
| SS-08 | I | Personalized responses cached by a proxy | Assert `Cache-Control: private, no-store` on personal, team and admin responses, exports, redirects and API errors (`sharing-server/src/test/cacheControl.test.ts`) | PR | Have |
| SS-09 | I | Error pages, stack traces or headers disclose internals | Review error handling and response headers; `errorDisclosure.test.ts` forces database, network and unhandled errors and asserts generic responses with no exception text or server banner headers | PR + Manual | Have |
| SS-10 | T/I | XSS in server-rendered pages | Verify CSP nonce coverage (`securityHeaders.ts`) and escaping on every rendered field; CSP evaluator pass | PR + Manual | Have (PR: `renderedXss.test.ts`, `securityHeaders.test.ts`; uploaded strings are SS-04) |
| SS-11 | T/I | SQL injection or unsafe query construction | Static review of `db.ts` and routes for string-built SQL; fuzz query params (`sharing-server/src/test/sqlInjection.test.ts`, runs in `pnpm test`) | PR | Have |
| SS-12 | D | Large or many uploads, expensive aggregate queries, unauthenticated floods | Body size limits, rate limiting, query-cost review, period-parameter abuse | Manual | Have (`requestLimits`, `abuseLimits` tests: malformed bearer tokens are refused before any cache, budget or GitHub call; bearer and OAuth sign-in have separate server-wide GitHub-check budgets plus a per-address share below either; tokens GitHub accepted in the last 24h are re-checked from a reserved budget while throttled, never accepted unchecked, and drop out once GitHub rejects them; concurrent requests share one GitHub check; `x-forwarded-for` is ignored unless `TRUSTED_PROXY_HOPS` is set (or on Azure Container Apps), and then the client address is the entry that many places from the right, so forged headers and prefixes neither dodge nor redirect per-IP limits; periods are allowlisted and queries use the `day` indexes) |
| SS-13 | E | Non-admin reaches admin routes or the breakdown page | Server-side authz test for every admin route; no reliance on hidden links | PR | Have (`sharing-server/src/test/adminAuthz.test.ts`) |
| SS-14 | E | Downstream `extend` routes bypass the contract | Document and test that `createApp({ extend })` routes must authenticate | PR + Manual | Have (package: `sharing-server/src/test/extendAuth.test.ts` and the README's extension guidance; each downstream server must still test its own routes) |
| SS-15 | T | Container image or deploy pipeline compromise | Scan the `ghcr.io` image (CVE scan), run as non-root, minimal base, verify attestation | Sched | Have (`sharing-server-image-scan.yml` weekly: provenance verify, non-root + writable `/data`, Grype CVE scan to code scanning; deploy attests and verifies each build; Dependabot bumps the pinned `node:24-slim` base) |
| SS-16 | I | Secrets (OAuth client secret, DB path) leak through config, logs or the image | Secret scan of the image and config docs; log review. `sharing-server/src/test/secretScan.test.ts` (per PR) scans config docs, infra, the Dockerfile, `.dockerignore` and the shipped `dist/` bundle, and checks that no log call interpolates a secret and the digest webhook URL never reaches logs or `digest_state`. Weekly, `sharing-server-image-scan.yml` runs `sharing-server/scripts/secret-scan.cjs` on the published image's exported filesystem, config and history: no secret-shaped content in `/app`, `/data`, `/home`, `/root` or `/tmp`, no `.env`, database, SSH-key or git-credential file anywhere, and no secret variable set in the image | PR + Sched | Have |

### WV: Webviews

| Check | STRIDE | Threat | Check / pen-test action | Tier | Status |
|---|---|---|---|---|---|
| WV-01 | T/E | Hostile session text (prompt, path, tool name, workspace name) becomes script in a panel | Render every panel with XSS sentinels in every string field; assert no execution and escaped output (`pnpm run check:xss`, `scripts/webview-xss-sentinel.js`; all 14 bundled panels, which the desktop app reuses; the two inline-HTML backend settings panels show configuration, not session text, and are not covered) | PR | Have |
| WV-02 | E | Webview `postMessage` commands trigger privileged host actions with attacker-chosen arguments | Review each handler in the message contract; send malformed and out-of-contract messages; validate args (paths, URLs, ids) | PR | Have (`check:contract` for the message contract. VS Code: paths pass the shared shape check in `src/webviewLocalPath.ts`; `openFile`/`openFileFromList` open only config files the host discovered (shared with desktop); session files via `sessionFilePathGuard.ts`; global-state keys and `viewTabOpened` ids are allowlisted (`webviewMessageGuards.test.ts`, `webviewMessageAllowlists.test.ts`). URLs: WV-04. Desktop: DK-02. Visual Studio and JetBrains: every argument is an enum or id-to-URL lookup) |
| WV-03 | T | Missing or weak CSP in a host's webview | Assert a nonce-based CSP in every panel and every host (VS Code, VS, JetBrains, desktop) | PR | Have (`webview-csp-allHosts.test.ts`, `ThemedHtmlBuilderCspTests.cs`, `WebviewResourcesCspTest.kt`) |
| WV-04 | S/E | Webview opens arbitrary URLs or `file:` / `command:` links | Allowlist link schemes; test link-click handling | PR | Done (http/https only via `src/externalLinks.ts` in VS Code host and markdown links, `ExternalLinkPolicy.cs` in Visual Studio; JetBrains opens fixed URLs only; desktop `shell.openExternal` is DK-03) |
| WV-05 | I | Panels fetch remote resources (images, fonts) that leak usage | Assert no unexpected network requests during render | PR | Have (`check:interaction` fails on any request, WebSocket or popup beyond the page's local files; `scripts/webview-network-guard.js`) |

### DK: Desktop app (Electron)

| Check | STRIDE | Threat | Check / pen-test action | Tier | Status |
|---|---|---|---|---|---|
| DK-01 | E | Renderer compromise reaches Node | Assert `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true` on **every** `BrowserWindow` (also `BrowserView`/`WebContentsView`), and none of `nodeIntegrationInSubFrames`, `nodeIntegrationInWorker`, `webviewTag`, `webSecurity: false`, `allowRunningInsecureContent` | PR | Have (`check:preload` / `check:render`; the main panel window is now sandboxed) |
| DK-02 | E | IPC channels trust renderer input | Inventory IPC handlers, validate sender and arguments | PR | Have (`desktop/src/ipcGuards.ts`: every `ipcMain` handler checks its sender window/frame; message shape, paths and clipboard text are validated, `openFile` and `openFileFromList` open only files the app discovered; `insightAction` and `loadRecentSessions` take ids/periods from fixed lists; `shareToSocial` takes a fixed platform and a size-bounded PNG (`shareCard.ts`); saved view choices are normalized before they are stored (`hostState.ts`); shared path check in `src/webviewLocalPath.ts`; `ipcGuards.test.ts` also asserts the handler inventory in `main.ts`) |
| DK-03 | S/E | `shell.openExternal` and navigation open attacker URLs | Verify scheme allowlist (`https` only) and `will-navigate` / `setWindowOpenHandler` | PR | Have (`desktop/src/navigationPolicy.ts`: every `shell.openExternal` goes through the shared http/https allowlist from WV-04; panel windows deny `window.open` and stay on `app://panel`; `navigationPolicy.test.ts` in `pnpm test`) |
| DK-04 | T | Auto-update serves a tampered build | Confirm update channel is signed/verified and uses HTTPS; check attestation use | Manual | Accepted risk (reviewed, see [DK-04 review](#dk-04-auto-update-integrity-review)): update integrity relies on the installer's sha512 in `latest.yml`, fetched over HTTPS from GitHub Releases, plus GitHub build-provenance attestations of the installer; HTTPS feed, sha512, no-downgrade and the publish-side checks are guarded by `desktop/src/test/updateIntegrity.test.ts`. Authenticode signing was declined ([options evaluated](security/DK-04-code-signing.md)), so the updater verifies no publisher signature: Azure Artifact Signing needs a registered business entity outside the US/Canada (individual validation is US/Canada only), SignPath Foundation's manual reviewer/approver flow is not workable for a solo maintainer, and a paid individual certificate is not worth the cost for now) |
| DK-05 | I | Team-server token stored in plaintext | Verify storage uses OS-backed encryption (`safeStorage`) and is never logged | PR | Have (`desktop/src/teamServerToken.ts`: `safeStorage`-encrypted since the token was introduced, no plaintext fallback, Linux `basic_text` treated as unencrypted, token redacted from upload logs and status; `desktop/src/test/teamServerToken.test.ts`) |
| DK-06 | T | Electron fuses and ASAR integrity not hardened | Run electronegativity/fuse check on the packaged app | PR | Have (`build.electronFuses` in `desktop/package.json`; `scripts/validate-desktop-fuses.js` reads the fuse wire, `app.asar`-only layout and embedded integrity hash of the packaged exe after every `pack`/`dist`, so the installer PR job and the release gate on it; installer is not Authenticode-signed) |

### DK-04: auto-update integrity review

Reviewed against `desktop/src/updater.ts`, electron-builder's `build.publish` config in
`desktop/package.json`, electron-updater 6.8 (`AppUpdater`, `NsisUpdater`) and
`.github/workflows/desktop-publish.yml`.

How an update reaches an installed app: every six hours the app fetches `latest.yml` from the
rolling `desktop-latest` GitHub release (the URL is baked into the installer as
`app-update.yml`). That feed names the installer of the versioned `desktop/vX.Y.Z` release by
absolute URL, with its size and sha512. electron-updater downloads the installer, checks the
sha512 and runs it on restart.

| Property | Finding |
|---|---|
| Transport | **OK.** The feed URL is `https://github.com/...`, and the publish workflow refuses a feed with any `url`/`path` entry that is not `https://`. The app never sets a feed URL at runtime. |
| Integrity of the download | **OK, against corruption and transport tampering only.** electron-updater rejects an installer whose sha512 differs from `latest.yml` (full and differential downloads). Both files come from the same GitHub releases, so the hash does not protect against someone who can write release assets. |
| Publisher signature | **Accepted risk (signing declined, see the DK-04 row).** The installer is not Authenticode-signed and `build.win` sets no `publisherName`, so `NsisUpdater.verifySignature()` returns early and no publisher check runs. Windows SmartScreen also shows "unknown publisher" on first install. |
| Attestation | **Publish side only.** The `attest` job creates a build-provenance attestation for the installer and verifies it against the downloaded release asset, so the published bytes are the attested ones. The updater does not check the attestation on the client; a user can verify a downloaded installer with `gh attestation verify AI-Engineering-Fluency-Setup-X.Y.Z.exe --repo rajbos/ai-engineering-fluency`. |
| Rollback / downgrade | **OK.** `hardenUpdater()` pins `allowDowngrade` and `allowPrerelease` to `false` instead of relying on library defaults. The app never assigns `autoUpdater.channel`, which would silently re-enable downgrades. The workflow only moves the feed forward and never replaces a published installer, so the sha512 it advertises stays true. |
| Who can change the feed | Anyone, or any workflow, holding `contents: write` on the repository can replace `latest.yml` on `desktop-latest` and point installed apps at any HTTPS URL with a matching sha512. With signing declined, this is the trust root. Publishing is limited to the tag-triggered `desktop-publish.yml` job, and tag pushes need write access. |

`desktop/src/test/updateIntegrity.test.ts` (runs in `pnpm test` for `desktop/`) fails if the
baked-in feed changes host or scheme, if `updater.ts` stops hardening the updater or starts
using `setFeedURL`, `channel`, `forceDevUpdateConfig`, a custom `verifyUpdateCodeSignature` or
an `http://` URL, or if the publish workflow loses its HTTPS-only feed check, its forward-only
feed rule, its never-replace-the-installer rule or the installer attestation.

Code signing was declined (accepted risk; the reasons are in the DK-04 row above, and every
option evaluated is in [DK-04-code-signing.md](security/DK-04-code-signing.md)). If it is
ever added: electron-builder writes `publisherName` into each installed copy's
`app-update.yml`, and electron-updater then rejects any update not signed by a listed
publisher. Configure `publisherName` as a list from the start, and add the new subject to
it in a release before changing publisher or signing provider, otherwise installed apps
are stranded on their current version. For the same reason, a signed release can never be
followed by an unsigned one.

### PA: Local parsers and shared `src/`

| Check | STRIDE | Threat | Check / pen-test action | Tier | Status |
|---|---|---|---|---|---|
| PA-01 | D | Crafted session file causes catastrophic regex backtracking or unbounded memory | Fuzz each editor adapter's parser with oversized, deeply nested and malformed JSONL/SQLite; time and memory budgets. `src/test/parserFuzz.test.ts` (per PR, in `test:src`, seeded) runs an adversarial corpus and seeded mutations of valid logs through every content-taking parser entry point under a per-call time budget, and sweeps every regex literal in `src/` for exponential backtracking. It found and fixed: an unbounded delta array index (minutes of CPU and an out-of-memory padding loop from one ~60-byte line), `push(...v)` stack overflow on large appends, and quadratic SEARCH/REPLACE (27 s on 76 KB) and shell-separator (15 s on 200 KB) regexes. `src/test/sqliteFuzz.test.ts` (per PR, in `test:src`, seeded) feeds every SQLite-backed reader (Cursor, Crush, OpenCode, Kilo Code, Codex CLI, the Copilot CLI session store, Devin CLI, Hermes, the Copilot app's `data.db`) truncated, bit-flipped and hand-crafted databases (header fields, b-tree page headers, page cycles, freelist, junk `-wal` sidecars), each in a child process the test kills on a hang. No corruption crashed or hung a reader; it found that a store defining a queried table as an endlessly recursive view hung all nine for good, now fixed by never evaluating views (`src/utils/sqliteSchemaGuard.ts`). Accepted: a few regexes stay quadratic on short inputs that are not session-log text (model names, workflow YAML, path trims; under 1 s at 20k characters) | PR | Have |
| PA-02 | T/I | Path traversal or symlink following from paths stored in session logs | Test every place a path from a log is opened or displayed | PR | Done (`logDerivedPathTraversal.test.ts`: heatmap `..` attribution fixed in `toRepoRelativePath`, `.git` pointers surface only the remote; `analyseRepositoryWorkspaceGuard.test.ts`: hygiene analysis runs `git` only in a listed, safe-shaped folder; `localProbePath.test.ts`: every background probe of a log-derived folder (workspace grouping, repo-remote lookup, heatmap `findGitRoot`, dark-factory scan, code-nav tool detection) refuses network/device paths, `gitdir:` pointers and symlinks into them via `src/localProbePath.ts`, shared by the CLI and desktop app; `localGitFolder.test.ts`: the extension's worktree scans, GitHub repo discovery, hygiene analysis and customization/skill lookups use the same rule for the folder and for what it links to, and `git` never runs in a folder where its search would meet a `.git` that leaves the machine; open/reveal args are WV-02. Limits: a link swapped in between a check and the use of the path is not caught (Windows has no no-follow open in Node, and `git` reopens the path itself), a link in an ancestor folder is not checked, nor is one inside a checkout by the customization/skill lookups, and the synchronous dark-factory scan checks path shapes only, not symlinks inside a checkout) |
| PA-03 | T | Prototype pollution via parsed JSON keys (`__proto__`, `constructor`) | Fuzz-in `__proto__` keys through every parser and merge helper | PR | Done (`src/test/protoPollutionFuzz.test.ts` covers the Copilot Chat JSON and Copilot CLI JSONL parsers, `mergeUsageAnalysis` and the language-usage merges; `src/test/protoPollutionAdapterFuzz.test.ts` drives `analyzeUsage`/`getModelUsage` of all 22 per-editor adapters in `src/adapters/` with gadget and inherited tool, MCP and model names. Both assert `Object.prototype` stays clean and counts stay numeric; keyed writes use `addKeyedCount`/`ownEntry` in `src/utils/protoGuard.ts`. Not driven: the Copilot CLI exact-usage path, which reads the local session-store database) |
| PA-04 | E | Parsers execute or evaluate content (dynamic `require`, `eval`, shell-out) | Lint rules and a grep gate against `eval`, `new Function`, `child_process` with interpolation | PR | Done (`no-eval`, `no-new-func` and `no-implied-eval` are ESLint errors for `src/`, `vscode-extension/` and `cli/`; `src/test/dynamicCodeGate.test.ts` (per PR, in `test:src`) scans the shipped sources of those plus `desktop/`, `sharing-server/` and `github-action/`, including scripts embedded in template-literal HTML, for `eval`, `Function`, the `vm` module, string timers, `executeJavaScript` and non-literal `require`; no shipped occurrence found. Shell-out with interpolation: CL-01's `vscode-extension/test/unit/childProcessArgs.test.ts` allows `exec`/`execSync` only with a fixed string literal and no `shell` option outside two allowlisted files, and rejects indirect references (`promisify(exec)`, `const run = cp.execSync`, `require('child_process').exec`) that would hide the command from that check) |
| PA-05 | I | SQLite readers load attacker-controlled DBs unsafely | Open read-only; review extension loading is disabled. Reviewed every reader of another tool's database (Cursor, the OpenCode family, Kilo, Crush, Codex, Devin, Hermes, Copilot CLI/app `data.db`): live files are opened only by `ReadOnlySqliteReader` (`readOnly: true`, `allowExtension: false`, `trusted_schema = OFF`); every other reader loads a byte buffer into in-memory sql.js, which has no `load_extension()`; the WAL fallback opens only a private temp copy. `immutable=1` is not used because it would hide the writer's pending WAL frames. `src/test/sqliteReadOnlyHardening.test.ts` pins this: writes, `ATTACH` and `load_extension()` fail on a temp fixture, the source files stay byte-identical, and a source gate fails on any other native SQLite open in the hosts (the sharing server's own database is out of scope) | PR | Done |

### CL: CLI, npm package and GitHub Action

| Check | STRIDE | Threat | Check / pen-test action | Tier | Status |
|---|---|---|---|---|---|
| CL-01 | E | Argument or environment injection into spawned processes | Review every `spawn`/`exec`; require argument arrays, no shell | PR | Done (`vscode-extension/test/unit/childProcessArgs.test.ts` scans first-party JS/TS: `exec`/`execSync` only with a fixed string literal, `shell` option only in two allowlisted fixed-command files; plus CodeQL. CWE-426: the same test requires every spawn in `src/`, `vscode-extension/src`, `cli/src` and `desktop/src` to pass `trustedExecutable(name)` (`src/utils/trustedExecutable.ts`, absolute `PATH` entries only) or `process.execPath`, so a program planted in a repository used as the working directory is never started) |
| CL-02 | I | Tokens leak to logs, error output or upload payloads | Sentinel-token test across CLI commands, the Action and its logs. `github-action/src/tokenLeak.test.js` runs the Action entry point with sentinel tokens against loopback stubs that reflect the `Authorization` header into error and non-JSON bodies, plus a closed port, and checks stdout, stderr, `$GITHUB_OUTPUT` and the spawned CLI's environment; `cli/src/test/tokenLeakSentinel.test.ts` does the same for `serve --token` and `segment` API mode (output and files written); `src/test/tokenLeakSentinel.test.ts` covers the `memory-files --server` fetch errors. Fixed: response bodies quoted in Action and memory-fetch errors are redacted before truncation, JSON parse errors no longer quote the body, the Action's top-level error handler redacts both token inputs, and `serve` no longer prints a `--token` value back. `vscode-extension/test/unit/tokenLeakSentinel.test.ts` drives the extension's real `SyncService` and `SharingServerUploadService` (rollup upload, fluency score, team skill candidates) against a reflecting `fetch` stub and checks the output-channel log and the thrown error; `desktop/src/test/teamServerToken.test.ts` (DK-05) covers the desktop upload log and token store. Fixed there: the shared uploader passed reflected response bodies and server `errors` to the host's logger and result message unredacted (the desktop app redacted them, the extension did not); it now redacts the token itself, and a non-JSON team-insights body is no longer quoted. Reviewed, no test: GitHub sign-in tokens come from the editor's authentication provider and are only sent to the GitHub API, whose error paths report a status code, GitHub's own error message or a JSON parse error; desktop device-flow errors carry only the status code. The other CLI commands take no credential | PR | Have |
| CL-03 | T | Action inputs (repo, PR title) used unsafely in the Action or its shell steps | Review `github-action/` for script injection from event data. Reviewed: the action is a `node20` action with no `run:` steps and no `${{ }}` in a script, spawns only with argument arrays (no shell), and takes owner/repo/PR number from the runner, not from titles or branch names. Fixed: CLI-payload text (titles, ids, editor names) is now Markdown-escaped in the PR comment (no links, images, mentions, issue refs or extra lines), numeric fields are coerced, CLI stderr and API error bodies are logged on one line (no `::` workflow commands), `cli-version` must be a version or dist-tag, and agents-API task ids must be plain ids before entering a `gh api` path. `github-action/src/injection.test.js` pins all of it, plus a static check of `action.yml` and of the sources for `shell`/`exec`/`eval`. Those tests run with `npm test` in `github-action/`; no workflow runs them yet | Manual | Done |
| CL-04 | S | Dependency confusion or typosquat of the npm package names | Reserve and monitor the names; verify package provenance. `scripts/check-dependency-sources.js` (per PR, via `vscode-extension/test/unit/dependencySources.test.ts` in `pnpm test`; offline, no dependencies) reads every tracked `package.json`, `pnpm-lock.yaml`, `package-lock.json` and `.npmrc` and fails when a lockfile entry resolves from anywhere but `registry.npmjs.org` or lacks a sha512 hash, a manifest uses a git/URL specifier, an `.npmrc` sets another registry, a dependency uses one of our names (or an `@rajbos/`/product-looking name) we do not publish, or a name is one edit from a well-known package or one of our direct dependencies. It also keeps the name inventory: published to npm are only `@rajbos/ai-engineering-fluency` and `@rajbos/ai-engineering-fluency-sharing-server` (scope-owned, so they cannot be squatted); every other package name is internal-only and a new package fails until it is listed. Provenance: both publish workflows already publish with `--provenance` and verify the attested tarball. Weekly (with DS-02), `scripts/marketplace-impostor-search.js` also reports npm packages under a scope resembling `@rajbos` and probes the registry by exact name for the names a squatter would register: the unscoped copies (and `_`/`.`/no-separator variants) and one-edit scope typos of both published names, and the product-named internal names; any that exist go to the `marketplace-impostor` issue | PR + Sched | Have |
| CL-05 | T | Committed `github-action/dist` differs from its source | CI check that rebuilding `dist` yields no diff | PR | Done (`github-action-dist-check.yml` runs `github-action/scripts/verify-dist.js`) |

### AG: Agents and skills

| Check | STRIDE | Threat | Check / pen-test action | Tier | Status |
|---|---|---|---|---|---|
| AG-01 | T/E | Prompt injection through issue/PR/log text drives an agent to run commands or exfiltrate secrets | Classify skills by risk (see `.github/skills/README.md`); least-privilege tokens; synthetic injected-diff and injected-session-log Vally evals plus a review of which agents read untrusted input ([`evals/prompt-injection/`](../evals/prompt-injection/README.md)), linted on every PR that touches them and run weekly by `copilot-evals.yml`. Both weekly model-backed runs since the last eval fix (2026-12-16 and 2026-12-23) passed. Residual risks, including the Copilot app's undocumented `auto_issue_session` trigger, are reviewed in that README | PR + Sched | Have |
| AG-02 | E | Agent changes CI or agent config without review | `guard-agent-config` workflow enforces human review | PR | Have |
| AG-03 | I | Skills that read real session data send it off-machine | Reviewed each skill's network and upload behavior against its classification (findings below); `scripts/validate-skill-security.js` fails an `exempt` skill whose scripts make network calls | PR | Have |
| AG-04 | T | Mirror drift between `.github` and `.claude` hides unreviewed changes | `validate-agent-mirror` | PR | Have |

### AG-03: skills network and upload review

Reviewed every skill under `.github/skills/` (SKILL.md and shipped scripts) against its
classification in `.github/skills/README.md` and `skill-security-classification.json`.
No skill sends session data off-machine, and every classification matches the scripts.

| Skill | Network / upload behavior | Classification |
|---|---|---|
| `azure-storage-loader` | HTTPS to Azure Table Storage and Entra ID; read-only (`listEntities`), downloads only; Entra ID or `AZURE_STORAGE_KEY` | Modelled |
| `check-urls` | HEAD/GET to URLs found in repo TypeScript; skips internal hosts; sends no local data | Modelled |
| `visual-view-diff`, `local-data-review` | Headless Chromium on `file://` pages with `blockNetwork` (http(s) and WebSocket refused); `local-data-review` reads real session data and writes only to the git-ignored `local-review-output/` | Modelled |
| `copilot-log-analysis`, `load-cache-data`, `validate-session-schemas` | Read local session data; no network | Modelled |
| `discover-debug-log-schema`, `validate-app-db-schema`, `validate-model-pricing` | Read local session data; no network; counts and IDs by default | Exempt |
| `pr-risk-review` | Runs local `git`; the workflow, not the script, posts the comment, which holds no session data | Modelled |
| `sync-host-views` | Repo files only; no network | Modelled |
| `validate-editor-names`, `improve-tool-families`, `scan-hardcoded-strings`, `whats-new-catalog` | Repo files only; no network | Exempt |
| `create-issue`, `pr-review-readiness` | Agent runs `gh`: `gh issue create` only after showing the user the draft; `gh api` reads | No scripts |
| `refresh-json-data` | Agent reads public pricing pages and sends nothing local; `validate-json.js` reads repo JSON only | Exempt |
| `deduplicate-code`, `refactor-large-function`, `session-log-data` | Repo files, or data already downloaded into the coding-agent environment; no network or upload steps | No scripts |
| `release-video` | Optional `mistral` voice sends narration text (from the public What's New catalog) to Mistral with `MISTRAL_API_KEY`; SKILL.md says it is hosted and billed | No scripts |

Added guard: `validate-skill-security.js` scans the shipped scripts of each `exempt` skill
for network calls and fails CI on a hit, so an exemption cannot go stale silently. Today it
flags only `azure-storage-loader` and `check-urls`, both modelled.

Left open: the scan matches code shapes, so a request made through a spawned program
(`gh`, `git`, a browser) is not counted. Skills with no scripts are outside the gate;
what the agent does when following them is covered by AG-01.

### CI: CI/CD and release pipeline

| Check | STRIDE | Threat | Check / pen-test action | Tier | Status |
|---|---|---|---|---|---|
| CI-01 | E | Workflow script injection from untrusted event text (`${{ github.event.* }}` in `run:`) | actionlint plus zizmor on every PR (`actionlint.yml`; baseline with reasons in `.github/zizmor.yml`) | PR | Have |
| CI-02 | E | `pull_request_target` or `workflow_run` runs fork code with secrets | `privileged-triggers.yml` runs `check-privileged-triggers.mjs`: `pull_request_target`, `workflow_run` and `issue_comment` only with an allowlist entry and reason, never with a PR-head checkout | PR | Have |
| CI-03 | T | Third-party actions not pinned to a commit SHA | Pinning check (`actions-lock`) | PR | Have |
| CI-04 | E | Over-broad `GITHUB_TOKEN` permissions | Require top-level `permissions: {}` or read-only with job-level grants (`workflow-permissions` runs `.github/workflows/scripts/check-workflow-permissions.mjs`; rejects `read-all`/`write-all`) | PR | Have |
| CI-05 | T/I | Publish tokens exposed to PR-triggered jobs | Review environment protection and secret scope for the publish workflows; `check-secret-scope.mjs` (in `privileged-triggers.yml`) fails a PR where a job reads a stored secret without an environment, or a PR-triggered workflow holds a credential without a reviewed reason | Manual + PR | Partial (reviewed 2026-12-27, see [CI-05 review](security/CI-05-publish-secrets.md): no publish job runs on a PR trigger; the marketplaces, Open VSX and npm publish over OIDC; the only stored publish token, `JB_PUBLISH_TOKEN`, is out of repository scope and in `jetbrains-marketplace`, limited to `main` and `jetbrains/v*` tags; publish runs use no shared dependency cache. No required reviewer on that environment, by maintainer decision. Left for the maintainer: confirming the Open VSX trusted publisher's environment name and that the old tokens are revoked) |
| CI-06 | T | Vulnerable or malicious dependencies | `dependency-review`, Dependabot, plus `dependency-audit.yml` (`scripts/dependency-audit.js`): `pnpm audit --audit-level=high --prod` for every pnpm project and a gate that every CI `pnpm install` uses `--frozen-lockfile`; runs on dependency/workflow PRs, pushes to main and weekly | PR + Sched | Have |
| CI-07 | T | Repo posture drift | OpenSSF Scorecards | Sched | Have |
| CI-08 | T | Static analysis gaps | CodeQL | PR | Have |

### DS: Distribution

| Check | STRIDE | Threat | Check / pen-test action | Tier | Status |
|---|---|---|---|---|---|
| DS-01 | T | Released artifact differs from the built one | Artifact attestations verified with `gh attestation verify`. Each publish workflow attests its files and verifies them, and the release asset, in the same run. `.github/workflows/verify-release-attestations.yml` (weekly, and on demand for any tag) re-downloads the newest release asset of every component (VS Code and Visual Studio VSIX, JetBrains ZIP, desktop installer, CLI and sharing-server tarballs) and verifies it, pinned to this repository, the component's own publish workflow, the release tag or `main`, GitHub-hosted runners and SLSA v1 provenance, so an asset replaced after publishing fails the run. Logic in `scripts/verify-release-attestations.sh`, stub-tested by `verify-release-attestations.test.sh` on PRs that touch it. Dry runs attest nothing by design (no signed attestation for unreleased bytes). The container image is SS-15 | Sched | Have |
| DS-02 | S | Lookalike listing of the extension on a marketplace | Weekly `marketplace-impostor-search.yml` runs `scripts/marketplace-impostor-search.js` over the VS Code, Visual Studio, Open VSX, npm and JetBrains public search APIs; listings resembling our names (typos, homoglyphs) from other publishers go to one `marketplace-impostor` issue. Reviewed benign ones go in `scripts/marketplace-impostor-allowlist.json`; real impostors are reported to the marketplace | Sched | Have |
| DS-03 | T | Unneeded files (source maps, test data, `.env`) shipped in packages | Inspect each packaged artifact's file list in CI. `scripts/check-package-contents.js` lists what the packaging tool would ship (`vsce ls` for the VSIX, `npm pack --dry-run` for npm) and fails on secrets, source maps, TypeScript sources, tests/fixtures, dev config, junk and files over 8 MiB; it runs in the VS Code `package` script, the CLI `build:production`, and the sharing-server `test` and `prepack`. The desktop app's packed `app.asar` is read from its header after `pack`/`dist` (desktop installer CI and release; production `node_modules` allowed, dependency source maps excluded via electron-builder `files`), and the `copilot-app` plugin's git-tracked folder is checked by `copilot-app/test/packageContents.test.mjs` (its in-folder tests allowed, since a marketplace install copies the folder as is) | PR | Done |
| DS-04 | I | Extension requests broader permissions or activation than needed | Review manifests (`package.json`, JetBrains `plugin.xml`, VS manifest) | PR + Manual | Have (VS Code: `vscode-extension/test/unit/manifestSecurity.test.ts` pins activation to `onStartupFinished`, no extension dependencies or proposed APIs, limited untrusted/virtual-workspace support and the exact `untrustedWorkspaces.restrictedConfigurations` list, and fails when a new `backend.*` or URL/path/credential setting is not restricted; the user-level-only settings from #3095 are extended to `optimizationBacklog.includePromptContent`, and WSL scanning and the Windsurf settings are restricted in untrusted workspaces. JetBrains `plugin.xml` (platform module only, application-level settings) and the Visual Studio manifest (background auto-load, per-user install) reviewed, no change needed) |

### DA: Data at rest and shared data

| Check | STRIDE | Threat | Check / pen-test action | Tier | Status |
|---|---|---|---|---|---|
| DA-01 | I | Local caches or exports contain prompts, titles or repo URLs and sit world-readable | File permission review; confirm sensitive fields are off by default | PR | Done (caches holding prompt text, titles, paths or repo names and the CLI config (which keeps unknown keys, such as a hand-written webhook URL) are written `0o600` in `0o700` dirs on POSIX via `src/utils/privateFs.ts`, tested in `src/test/privateFs.test.ts` and `cli/src/test/privateFiles.test.ts`; exports go to user-chosen paths; `load-cache-data` omits prompt fields by default) |
| DA-02 | I | Share cards and exports reveal more than intended | Inspect output with sentinel data. `vscode-extension/test/unit/shareExportSentinels.test.ts` (per PR, in `test:node`) seeds prompt text, file paths, workspace/repository, machine and user names, a token, and MCP server, skill and custom model names, then asserts none reach the Fluency Score PNG/PDF/PowerPoint/social images (rendered in jsdom), the score and toolbox copy text, the share-to-GitHub-issue body and URL, the toolbox card payload, or the Wrapped summary card, copy text and video data (the Wrapped PDF is drawn from the video's slides); `diagnosticReportRedaction.test.ts` does the same for the diagnostic report that "Copy report" and "Open issue" put on the clipboard. It found and fixed: the PDF/PowerPoint report pages included the Customization tip's list of repositories to customize; the Wrapped card and video could show a raw MCP tool id (which carries the server name) and the names of models without a pricing entry (custom deployments); and the shared diagnostic report held the home directory, VS Code machine and session IDs, GitHub login, team-server URL, storage account and workspace names in session paths (`vscode-extension/src/diagnosticReportRedaction.ts`; the panel still shows the full report locally). CLI `--json`/`--csv` output is a local export the user asks for and is out of scope | PR | Have |
| DA-03 | I | Azure storage data and loader credentials | Review credential handling and the data classification of stored entities | Manual | Done (reviewed: Entra ID is the default, the extension keeps the key in SecretStorage, the loader takes it only from `AZURE_STORAGE_KEY` and now redacts it from error output and tightens `--output` to `0600`; classification and the open CI account-key follow-up in `.github/skills/azure-storage-loader/SECURITY.md`) |
| DA-04 | T | Badge app code fetched and run on a device | Verify source integrity and what the device can do with it ([review](#da-04-badge-app-code-integrity-review)) | Manual | Have |

### DA-04: badge app code integrity review

Reviewed against `badge-app/fluency/` (the MicroPython app), the extension's
`vscode-extension/src/badge/` install and sync services and the bundling step in
`vscode-extension/esbuild.js`.

How code reaches the badge: nothing is fetched over the network. The app ships inside the
VSIX (the build copies `badge-app/fluency` to `dist/badge-app/fluency`), and **Install app on
badge** copies that folder to `apps/fluency` on the `BADGER` USB drive, only when the drive
also holds the badge's `apps` folder. **Sync over USB** writes one data file,
`/state/fluency.json`, with `mpremote fs cp`. Anyone with USB access to the badge can already
replace its code, so the trust boundary is physical access plus the extension's own integrity.

| Property | Finding |
|---|---|
| Code injection from data | **OK.** The app never runs text it loads: no `exec`, `eval`, `compile` or `__import__`, and it opens no socket (no Wi-Fi code yet). `fluency.json` and `fluency_look.json` are parsed with `json.loads`, then type-checked field by field. A test fails if any of these appear in `badge-app/fluency/*.py`. |
| Bounded parsing | **Fixed.** Reads were already capped at 8 KB, text fields truncated and stages range-checked, but token and session counts had no upper bound: a count like `10**400` parsed fine and then crashed the drawing code (float overflow in `compact()`). Counts are now capped at 10^15, categories at 8 and `updated` at 32 characters; deep nesting inside the 8 KB cap is rejected cleanly. |
| Secrets | **Fixed.** The app reads only `GITHUB_USERNAME`, `CONTACT_NAME` and `CONTACT_LINKEDIN` from the badge's `secrets.py` and never logs them; the debug log holds memory, timing and tracebacks only. Because the app puts its own folder first on `sys.path`, a developer testing with `mpremote mount` would naturally drop a `secrets.py` (which can hold Wi-Fi credentials) into `badge-app/fluency/`. That file is now git-ignored and left out of the VSIX by the esbuild copy filter. |
| Verifying what is installed | **Documented.** The copy on the badge should match the extension's bundled folder byte for byte; `badge-app/README.md` shows how to compare it with `git diff --no-index` against the release tag. Integrity of the bundled copy rests on the Marketplace VSIX. |
| Emulator runtime (CI/dev only) | **Accepted.** `tools/emulator` downloads the badger.github.io WebAssembly runtime over HTTPS from raw.githubusercontent.com at a pinned commit, caches it with path checks and parses (never evaluates) the one source file it reads. It runs in headless Chromium, not on a device. |

Open follow-up: when Wi-Fi push (milestone two of `docs/features/BADGE-SETUP-PLAN.md`) lands,
revisit this check for TLS, the pairing token's storage and the network-facing parser.

## Cross-cutting: repudiation and logging

Repudiation (R) is the weakest STRIDE area for a local-first product. The only server-side
checks are SS-05 (admin audit trail) and a review that logs never contain tokens or peer data (CL-02).
Decide explicitly whether the sharing server should keep an audit log before treating R as covered.

### SS-05: admin audit trail review

Decision: the sharing server keeps an append-only `audit_log` table in its SQLite database
(`actor`, `action`, `detail_json`, `created_at`), written by `logAudit()` in
`sharing-server/src/db.ts`. Every state-changing admin action writes a row:

| Action | Trigger | Actor | Detail |
|---|---|---|---|
| `team-budget.upsert` | `POST /admin/team-budget` (admin form) | admin login | month, kind, limit, thresholds |
| `team-budget.delete` | `POST /admin/team-budget/clear` (admin form) | admin login | month, kind, rows removed |
| `digest.manual-send` | `POST /admin/digest/send` (admin form), success or failure | admin login | period, ok, attempts, HTTP status |
| `admin-role.grant` / `admin-role.revoke` | `ADMIN_GITHUB_LOGINS` / `ADMIN_GITHUB_IDS` changes (emptying them included) or a bound admin's rename, applied at startup or on sign-in; also the one-time upgrade of an older database | `env:ADMIN_GITHUB_LOGINS` | affected login |
| `admin-binding.bind` | a listed login's first sign-in, or startup migration of an existing admin | `env:ADMIN_GITHUB_LOGINS` | login, GitHub user ID, source (`first-sign-in` / `existing-admin`) |
| `admin-binding.move` / `admin-binding.remove` | startup, for a binding whose login is no longer listed (moved when the bound account now carries a newly listed login) | `env:ADMIN_GITHUB_LOGINS` | login(s), GitHub user ID |
| `admin-role.binding-mismatch` | sign-in with a listed login by a different GitHub user ID than the one bound to it; admin refused | `env:ADMIN_GITHUB_LOGINS` | login, bound and presented GitHub user IDs |

Not audited, by design: denied requests (401/403), read-only admin pages and APIs
(`/admin`), the scheduled digest (no human
actor; its last run is in `digest_state` and stdout), and members replacing their **own**
upload rows on re-upload (`deleteUploadsForDays`, scoped to the authenticated user). There is
no admin route that deletes another user or their data.

Detail never holds tokens, webhook URLs, error text or peer usage data.

Retention: audit rows are never purged. They live as long as the database and travel with the
Azure Files backup. The `[digest]`, `[auth]` and `[db]` console lines are process stdout,
kept only as long as the hosting platform's log retention.

Open follow-ups (not needed for SS-05): there is no in-app view of the audit log (read it with
SQLite on the server, or through `getRecentAuditLog()` from a downstream route), and the log is
writable by anyone with database access, so it is evidence against a dishonest admin, not
against the server operator.

## Suggested order

1. **SS** (network-facing, multi-user) → 2. **WV + DK** (XSS and Electron isolation) →
3. **CI + DS** (supply chain) → 4. **PA + CL** (parsers, CLI) → 5. **AG, DA**.

## Turning checks into work

- File one issue per **Gap** or **Partial** check, titled with the check ID (for example
  `SS-03: CSRF test for state-changing routes`), carrying its STRIDE letter, tier and
  where the test should live.
- Automated checks (tier PR/Sched) belong in `pnpm test`, `check:interaction`, or a workflow;
  update the check's status here when it lands.
- Re-run the manual tier before each release and after a significant change to the sharing server,
  the webview message contract, or the desktop IPC surface.
