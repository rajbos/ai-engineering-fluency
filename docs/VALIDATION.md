# Validating a change before it ships

This is the map of what checks exist, what each one can and cannot catch, and
which command to run when.

## Why this document exists

The type checker and the unit suite cover the logic. They do not cover the two
seams where this codebase actually breaks after a burst of merged PRs:

1. **The webview ↔ extension host seam.** A panel talks to the host over
   `postMessage`, which is untyped by construction. A button can post
   `{ command: 'copyFailed' }` forever while the host has no branch for it —
   nothing fails to compile, no test goes red, and the click silently does
   nothing.
2. **The markup ↔ listener seam.** A `<button>` nobody called
   `addEventListener` on looks exactly like a working one, in the source, in a
   screenshot, and in a code review.

Both classes are invisible to every check that does not either read both sides
of the wire or actually click the thing. That is what the checks below add.

## One command before a release

```bash
cd vscode-extension && pnpm run preflight
```

Runs everything, in stages, on your machine, against your real editor data. It
does **not** stop at the first failure — a release decision needs the whole
picture, so it runs every check and prints one verdict at the end.

```bash
pnpm run preflight --list             # what it would run, and why each one exists
pnpm run preflight --quick            # skip the slow browser stage (~2 min faster)
pnpm run preflight --stage local      # only the checks that need real editor data
pnpm run preflight --skip visual      # everything except one check
pnpm run preflight --json             # machine-readable
```

Exit codes: `0` release-ready, `1` a required check failed, `2` preflight could
not run.

### Why it must run on your machine

CI has no Copilot history, no `~/.copilot/data.db` and no JetBrains logs, so the
`local` stage can only ever run where you are. That stage is the reason to run
preflight at all rather than trusting a green PR: it is the only place that
validates the extension against session data from the editors you actually use.

A check that reports **“not available on this machine”** is listed separately
rather than counted as a pass. On a release machine those lines are the ones
worth reading — a green run that checked nothing is exactly the failure mode
this is meant to prevent.

## The stages

### `static` — compiles, lints, and the wiring the compiler cannot see

| Check | Command | Catches |
|---|---|---|
| `types` | `pnpm run check-types` | type errors |
| `lint` | `pnpm run lint` | lint errors, and ESLint warnings growing past `lint-baseline.json` |
| `css` | `pnpm run lint:css` | any Stylelint finding in webview CSS (rules in the root `.stylelintrc.json`) |
| `json` | `pnpm run lint:json` | malformed data files |
| `l10n` | `pnpm run lint:l10n` | localization keys out of sync |
| `compile` | `pnpm run compile` | build failures |
| `contract` | `pnpm run check:contract` | **a message with no handler on the other side** |

### `test` — the unit suite

| Check | Command |
|---|---|
| `unit` | `pnpm run test:node` |

### Moving tests toward behavioral contracts

Prefer a small number of synthetic scenarios through a real public boundary over
separate tests for every implementation helper. For example, the CLI
`sessionCountConsistency.test.ts` runs the built CLI in an isolated fake home and
checks that `usage`, `usage-analysis`, `chart`, and `all` agree for populated and
empty data. This exercises discovery, parsing, aggregation and serialization
together; the existing lower-level tests still cover sub-agent and daily-count
edges that this CLI fixture does not.

Good next candidates are the same session fixtures across editor adapters and
hosts, and authenticated HTTP responses and exports on the sharing server. Assert
meaningful values and privacy invariants, not only that JSON parses or that two
outputs happen to agree. Keep targeted unit tests for boundary cases, security,
errors, and algorithms that are hard to reach or diagnose through a public API.

Migrate incrementally: add the contract test first, then compare the affected
modules' line, function and branch coverage and relevant mutation results before
removing a lower-level test. The extension's `pnpm run test:coverage` thresholds
cover only its configured subset of modules and run the extension test suite;
they do not measure a spawned CLI process. A passing threshold is therefore not
proof that a CLI contract replaces a unit test's coverage. Keep the existing
test where comparable coverage and behavior have not been demonstrated.

### `ui` — what the panels actually do when you click them

| Check | Command | Catches |
|---|---|---|
| `interaction` | `pnpm run check:interaction` | **a control that does nothing when clicked** |
| `xss` | `pnpm run check:xss` | **session text (a prompt, path or repo name) parsed as markup in a panel** |
| `visual` | `pnpm run visual:diff` | what the change looks like, next to the merge base |

### `local` — your real editor data on this machine

| Check | Command | Catches |
|---|---|---|
| `editor-data` | `pnpm run check:editor-data` | an editor that stopped producing readable sessions |
| `session-schemas` | `node .github/skills/validate-session-schemas/validate-session-schemas.js` | a log format that drifted |
| `debug-log-schema` | `node .github/skills/discover-debug-log-schema/discover-debug-log-schema.js` | VS Code Chat debug-log drift silently turning exact billing into estimates |
| `editor-names` | `node .github/skills/validate-editor-names/validate-editor-names.js` | CLI and extension disagreeing on an editor's name |
| `app-db` | `node .github/skills/validate-app-db-schema/validate-schema.js` | `data.db` schema drift |
| `model-pricing` | `node .github/skills/validate-model-pricing/validate-model-pricing.js` | a model with no pricing entry (advisory) |

## The two new checks, in detail

### `check:contract` — webview message contract

```bash
pnpm run check:contract
```

Reads both sides of the `postMessage` wire and reports any message with no
counterpart, in either direction:

- **webview → extension**: a command a bundle can post that no host branch
  handles. The button click goes nowhere.
- **extension → webview**: a command the host posts that no webview branch
  handles. The UI never updates.

Commands are collected with the TypeScript AST, so all three dispatch shapes
this codebase uses count: a `switch (message.command)`, an `=== 'literal'`
comparison, and the keys of a `Record<string, Handler>` map (whether that map is
a typed variable or returned from a method like `_getAnalysisMessageHandlers`).

The *handled* side is additionally widened by a plain-text scan, which reaches
handlers living inside inline `<script>` template literals (the repo-root `src/loadingHtml.ts`,
`vscode-extension/src/backend/configPanel.ts`) that the AST sees as one opaque string. Widening the
handled set can only ever hide a finding, never invent one. That asymmetry is
deliberate: a checker that cries wolf gets switched off, so precision on
findings is worth more than exhaustiveness.

Runs in CI on every PR, and as a unit test (`test/unit/webviewContract.test.ts`)
so a regression also fails the normal test suite.

**If it flags something you believe is fine**, add it to `ALLOWED_UNHANDLED` in
`scripts/validate-webview-contract.js` **with the reason**. Keep that list
short — it is the escape hatch, not the norm.

### `check:xss` — XSS sentinel render (WV-01)

```bash
pnpm run check:xss
pnpm run check:xss --view usage,logviewer     # one or more views
pnpm run check:xss --json                     # machine-readable result
```

Renders every registered panel with the same headless harness as
`check:interaction`, after appending an HTML-injection payload
(`"'><img … onerror=…><svg … onload=…>`) to every string in the view's fixture,
to every object key that is data rather than a field name (model, editor and
repository names used as map keys), and to every host message its declared
`states` deliver. Each view is checked in
its initial render and in every state. It **fails** when a payload handler runs,
or when the payload's markup becomes a DOM element at any point (a
`MutationObserver` catches elements a later re-render removed), or when a view
renders nothing with the poisoned data. It reports, without failing, how often the
payload is visible as escaped text per view: a view with zero has no coverage from
its fixture. Dates, locale tags, colours, numeric strings, lower-case enum tokens
(`pull-request`, `agent`) and the `command`, `locale`, `timeZone` and
`currency` fields are left unpoisoned because they are structure, not session text.

Before any view, it renders a canary page with a deliberate `innerHTML` sink and
exits 2 if the detector does not flag it, so a broken detector cannot pass.
The pure helpers are unit-tested in `scripts/webview-xss-sentinel.test.js`.
This is check WV-01 in [SECURITY-TESTING.md](SECURITY-TESTING.md).

### `check:interaction` — interaction smoke

```bash
pnpm run check:interaction
pnpm run check:interaction --view chart,usage      # one or more views
pnpm run check:interaction --isolate               # reload between clicks (slow, exhaustive)
pnpm run check:interaction --concurrency 1         # one view at a time (default 4)
```

Renders the **real** webview bundles headlessly (reusing the `visual-view-diff`
harness — never the Extension Development Host, see *Never Launch a Real
Editor/IDE Instance* in `AGENTS.md`), then exercises every interactive control —
clicking buttons, links, checkboxes and radios, and **changing `<select>`
dropdowns to another option** — and records what happened:

| Outcome | Meaning |
|---|---|
| `posted` | posted a message to the host — wired |
| `dom-only` | changed the DOM but posted nothing — wired, client-side only |
| `noop-selected` | already the selected option; doing nothing is correct |
| `skipped` | not clickable in this pass (something else was covering it) |
| `inconclusive` | the DOM never settled, so the result is not trustworthy |
| `dead` | **posted nothing and changed nothing — a finding** |
| `click-threw` / `change-threw` | **threw an error — a finding** |

It also flags a control that posts a command with no host handler, which is the
half the static check cannot see: a command name computed at runtime
(`{ command: someVar }`) resolving to something nobody handles.

Three details matter for trusting the result:

- **`<select>` is driven by `selectOption`, not by a click.** Playwright's click
  only opens the native picker, which the page never sees, so a dropdown clicked
  that way fires no `change` event and looks inert. Every `<select>` is instead
  set to its first other enabled option, firing `input` + `change` the way a user
  picking an option does. A `<select>` with only one usable option is skipped —
  there is nothing to change it to. Without this, every dropdown in the extension
  (chart filters, the Efficiency scope toolbar) would ship silently unvalidated.

- **Focus state is normalized away** before the DOM is fingerprinted. Clicking
  anything moves focus, and focus is visible in the markup (`vscode-button`
  carries a `focused` attribute). Hashing raw `innerHTML` reports a DOM change
  for *every* click, which scores dead buttons as wired — a false negative in
  the direction that matters most.
- **The DOM must go quiet** before each measurement, so a slow re-render from
  the previous click is not credited to the next control.

Controls are clicked in one pass over a single page, so a click that opens a
dialog can hide later controls; those are reported as `skipped`, never as
failures. Use `--isolate` to reload the page between clicks when a view's
results look polluted — it is exhaustive but takes ~10 minutes for all views,
which is why it is not the default.

**Adding a view to the crawl** means adding it to
`.github/skills/visual-view-diff/views.config.json` — the same registry the
visual diff uses, so a view added for one is picked up by both.

**Scenarios** cover what the one-pass crawl cannot reach: a `<select>`, which is
changed rather than clicked, and a control that only appears once another one has
been used. A view declares them in the same registry:

```jsonc
"scenarios": [{
  "name": "Models tab: every mode/window/model combination still compares",
  "expect": ".model-sides",           // must still be on screen after every step
  "steps": [
    { "click": "[data-tab=\"models\"]" },
    { "select": "#model-b", "value": "claude-haiku-4.5" },
    { "select": "#window", "value": "prev30" }
  ]
}]
```

Each scenario replays on its own fresh page. A `select` step without a `value`
takes the next enabled option. A step that cannot run, throws, or leaves `expect`
no longer *showing* is a finding — "showing" means present **and** rendered (not
`display:none`, `visibility:hidden`, or zero-sized), the same test the control
crawl uses. That last check is how the Models tab proves a picker reconciles
instead of dropping to an empty state.

A step can also carry its own `expect` (must be showing after *that* step) and
`expectHidden` (must not be showing after it), for a toggle whose result only
holds once it was clicked — e.g. `{ "click": "button[data-mcp-view=\"tool\"]",
"expect": "#mcp-period-tool", "expectHidden": "#mcp-period-server" }`.

A scenario can list `steady` selectors: controls that must stay in the same place
from the moment they first show until the last step. Use it where a label or status
line changes next to other buttons, because a click that is pressed before such a move
and released after it misses its button. Scrolling and transforms do not count as a move.

### A note on the visual diff's baseline

`visual:diff` compares against the merge base with `origin/main`. **On a shallow
clone that ref can be dozens of commits behind its real tip**, and the baseline
then lands on a much older tree — so half the views come back "changed" for
reasons unrelated to the change under review. The script warns when it detects
this; run `git fetch --unshallow` (or pass `--base <ref>`) for a comparison you
can trust. The CI job checks out with `fetch-depth: 0` for the same reason.

Baseline and current render side by side, each with `--concurrency` pages at
once (default 4). Almost all of a render is fixed settle waits, so this is where
the run's time goes. The run prints a per-phase timing table at the end and
writes it to `visual-output/timings.md`; CI appends that table to the
`ui-checks` job summary. If a diff looks noisy, rerun with `--concurrency 1` to
rule out machine load.

If a render fails (a click that timed out on a loaded runner, say), the diff does
not run, and `visual-diff.js` writes `visual-output/diff/report.json` with a
`renderFailures` block (failed renders per side, plus the view, state, theme and
reason of the first 50) in place of the comparisons. The badge and desktop steps
merge into it and keep the block; the job summary and the PR comment then open with
a warning that the webview screenshots could not be compared, and never say "No
visual changes". Nothing is retried and no timeout is raised: re-run the job.

## What CI runs

| Job | Checks |
|---|---|
| `build` | types, lint, css, json, l10n, compile, **contract**, unit tests |
| `ui-checks` (PRs only) | **interaction smoke**, **visual view diff vs the merge base** (extension changes); **badge emulator screenshots vs the merge base** (`badge-app/` changes, see [badge-app/README.md](../badge-app/README.md#try-it-in-the-emulator)); **desktop panel screenshots vs the merge base** (`desktop/` changes, see [Desktop app](#desktop-app)) |
| `ui-checks-comment.yml` (`workflow_run`, same-repo PRs) | posts the screenshots as a PR comment (holds `GH_PAT`; runs from the default branch) |
| `desktop-build` (`desktop-build.yml`) | desktop type-check, **desktop message contract**, **webview page shell**, **unit tests**, production build, **headless render of every view**, build-output check; host view sync (informational); **NSIS installer build + DPI-aware manifest check** (Windows job, only when `desktop/build/**`, `desktop/package.json` or `desktop/pnpm-lock.yaml` change) |
| `validate-skills` / `security-classification` | **every skill that ships scripts has a `SECURITY.md` or an exempt/pending entry** (`node scripts/validate-skill-security.js`, over all skills) |

`ui-checks` renders every view in its initial state and in each tab/mode it
declares as a `state` in `views.config.json`, then **posts the before/after/diff
images as a comment on the PR** (one comment, replaced on every push) with
`gh pr comment --attach`, rendered by
`.github/workflows/scripts/visual-diff-comment.js`. A reviewer sees the UI
change where they review, instead of inferring it from a CSS diff. The full set
of screenshots is also uploaded as the `webview-screenshots` artifact and the
report table goes into the job summary. The visual diff reports rather than
gates — a visual change is usually intended — while the interaction smoke does
gate, because a dead control never is.

The comment script treats `report.json` as untrusted, `renderFailures` included:
counts are clamped, ids and themes allowlisted, reason text stripped of Markdown,
HTML, mentions and links, and everything bounded. Like the rest of that script it
runs from the default branch, so a change to it only applies once merged.

Two things to know about that comment:

- `gh --attach` only uploads with a **user** token (OAuth or a PAT); the Actions
  installation token is refused. The job uses the repository's `GH_PAT` secret
  for the upload, so the comment is authored by that user. Without the secret
  the comment still posts, minus the inline images, linking to the artifact.
  The secret is deliberately kept away from PR code. `ui-checks` compiles,
  clicks and renders with read-only permissions and no secrets, then uploads
  `webview-screenshots`. A separate `workflow_run` workflow,
  `ui-checks-comment.yml`, holds `GH_PAT`. For a same-repository `pull_request`
  GitHub runs the workflow definition from the PR, so a secret-holding job
  inside `ci.yml` could be edited by the PR author; a `workflow_run` workflow
  always runs from the default branch, so it cannot. It checks out the default
  branch, takes the PR number, base commit and run URL from the triggering
  event, downloads the artifact and treats it as untrusted data (never executed,
  never interpolated into a shell command; the renderer allowlists every field
  and each image is checked for type, size and PNG signature before it is
  attached). Consequences: a change to that workflow or to the publisher script
  only takes effect once merged, the comment appears after CI finishes, and a
  failure to post fails that workflow rather than the required "CI result"
  check.
  Keep `GH_PAT` narrow, but not narrower than the upload: attaching files
  [needs push access](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli),
  so a fine-grained token limited to this repository needs *Contents: write*
  (that is push access) plus *Pull requests: write* to author the comment.
  gh's pre-flight checks the user's role on the repository, not the token's
  own grants, so a token without *Contents: write* passes that check and then
  fails at upload with `HTTP 403: Resource not accessible by personal access
  token`. A token with *Contents: write* but no *Pull requests: write*
  uploads fine and then fails on the comment with `Resource not accessible by
  personal access token (addComment)`. Whenever images were due but could not
  be attached, the comment itself opens with a warning saying why, and a job
  annotation repeats it: that `GH_PAT` is not configured, that
  it could not be authenticated (with gh's error from `gh api user`, which
  may be a bad token or a transient GitHub/network failure), or, when gh got
  as far as the upload, gh's error from `gh pr comment --attach` with a
  permission hint. A missing permission therefore shows up on the PR rather
  than only on the checks page. That step also **fails the job** when images
  were due and a configured `GH_PAT` could not deliver them (rejected token,
  failed upload): the comment is still posted without images, then the step
  exits non-zero so an expired or under-scoped token is a red check instead of
  a silent gap. Only an unset `GH_PAT` stays a notice, and so does a GitHub API rate limit (the upload is retried once, then the comment is posted without images and a warning is raised). Dependabot runs skip the
  workflow entirely (no secrets and a read-only `GITHUB_TOKEN`, so not even the
  image-free comment can post); their screenshots stay in the artifact.
- Fork PRs get a read-only token and no secrets, so they only get the artifact.
- Only a comment authored by one of the workflow's own identities (the Actions
  bot, the PAT's user) **and** whose body *starts* with the marker is ever
  replaced; the newest one survives, so two runs that race still converge on a
  single comment. Identity is the ownership proof, never body text: a comment
  someone else writes to look like ours is left alone. After a PAT rotation the
  previous user's comment is no longer recognised and needs deleting by hand.

### Startup benchmark

`.github/workflows/startup-benchmark.yml` runs `scripts/benchmark/startup-bench.cjs` on pull requests
that touch extension or shared source. It starts the built extension, with a stand-in for `vscode`,
over a few thousand generated sessions, for both the base branch and the pull request.

| What it finds | Result |
|---|---|
| 25 or more extra blocking calls on the extension host | the check **fails** and names the function |
| A timing 25% and 250 ms slower | a **warning** on the pull request |

The count decides because it is the same on a fast runner and a busy laptop; a file read per session
takes a moment on one and freezes VS Code for minutes on the other. It sees what the extension does
from activation to the end of its first refresh, so a view that blocks when opened is not covered,
and neither are sessions kept in databases. ESLint covers the rest of the source: the ratchet below
stops a file from adding a `…Sync` call, and a `no-restricted-syntax` selector rejects importing one by name
(`import { execFileSync } from 'child_process'`), which the ratchet's property rule cannot see.

To run it locally, build (`node esbuild.js` in `vscode-extension/`) and then:

```bash
node scripts/benchmark/startup-bench.cjs --head vscode-extension
```

## What is deliberately not covered

- **The Team Dashboard view** needs a configured backend to render meaningful
  data, so it is disabled in `views.config.json` and skipped by both the
  interaction smoke and the visual diff.
- **Binary/DB session formats** (Crush sqlite, Visual Studio MessagePack,
  Continue, Mistral Vibe, Claude Desktop) are not schema-validated; they need
  the adapters' own binary parsers. `check:editor-data` lists them so their
  absence is visible rather than silent.
- **A dead control that is already the selected option** is reported as
  `noop-selected`, not as a finding. That is the trade for not carrying three
  standing false positives on the chart view's segmented controls.

## Desktop app

The desktop app (`desktop/`) renders the extension's webview bundles in Electron
with its own host code in `desktop/src/main.ts` and `desktop/src/panelPage.ts` (the
page of each panel; it imports no `electron`). Nothing about that wiring fails
to compile when it drifts, so five checks compare the desktop app with the
extension it borrows from. From `desktop/`:

```bash
pnpm run check           # check-types + check:contract + check:shell + check:fuses + unit tests
pnpm run build           # the render check loads the built dist/webview
pnpm run check:render    # headless render of every view (needs Playwright, see below)
pnpm run check:preload   # sandboxed preloads load and expose their bridge (also run by check:render)
pnpm run check:views     # which extension views the desktop does not ship (report)
pnpm run dist && pnpm run check:installer   # build the NSIS installer, check its manifest is DPI-aware (Windows)
```

or from the repo root, `./build.ps1 -Project desktop -Target test`.

- **`check:contract`** (`scripts/validate-desktop-contract.js`) — for every view
  in `WEBVIEW_BUNDLES` (`desktop/esbuild.js`) it follows the view's imports from
  `vscode-extension/src/webview/<view>/main.ts`, collects every `command` the view
  can post, and requires each one to be handled in `registerIpcHandlers` (a branch
  that does nothing, such as a bare `case 'x': break;`, does not count) or listed
  in `desktop/src/unsupportedWebviewCommands.json` as `hidden` (with the CSS
  selectors that hide its controls — `main.ts` builds its hidden-controls CSS from
  this list), `gap` (still visible and dead; recorded, not decided) or `no-op`
  (background notices such as telemetry or preferences). A new button in a shared
  view therefore fails the desktop check until someone decides what the desktop
  does with it. Commands whose name is computed at runtime are covered too: a
  `{ command: x }` with `x` read from a `data-*` attribute is resolved from the
  view's markup (scoped to the class the click handler is attached through), and
  a parameter typed as a union of string literals resolves to those literals. A
  computed name that resolves to neither fails unless it is listed under
  `unresolvedComputedCommands` with a reason. Message objects built by a helper
  and forwarded (`postMessage(msg)` with `msg` returned by a function in the
  view) are traced to the helper's returned literals, and a relay lambda passed
  to a helper whose parameter is named `postMessage` is followed into it.
  `hidden` is checked per control, not per command: for every place a hidden
  command is posted, the check works out which control the click handler is
  attached to (`getElementById` / `querySelector(All)` / an `if` on `.id` or
  `classList`, following helpers to their callers) and fails if that control is
  not in the entry's `hiddenBy`, so a new button posting an already-hidden
  command cannot ship visible and dead. A site whose control cannot be
  determined fails unless listed under the entry's `unresolvedControlSites`. Stale entries fail too: a command that is now handled or no longer
  posted, or a hidden selector whose id/class is gone from the views. A hidden
  selector must also be specific to its command: one whose id/class appears in
  another view that does not post that command fails, because the desktop CSS
  applies to every panel and would hide that view's controls too.
- **`check:shell`** (`scripts/validate-webview-shell.js`) — every `--vscode-*`
  token used under `vscode-extension/src/webview/` and `src/webview/` must be
  defined in the visual-view-diff harness's `lib/theme-dark.css` and
  `lib/theme-light.css`, and every used colour token also in the high-contrast
  overlays `lib/theme-hc.css` / `lib/theme-hc-light.css` (the desktop app does
  not load those, but the visual diff renders with them, and a missing colour
  falls back to the Modern value). The desktop app inlines the two base files rather than
  keeping its own copy, and the check fails if `panelPage.ts` starts defining tokens
  itself. It also checks the codicon stylesheet and font are copied and linked.
- **`check:render`** (`scripts/validate-desktop-render.js`) — builds every panel's
  page with the desktop's own `buildPanelHtml` (`desktop/src/panelPage.ts`) over
  session files written to a temporary HOME (a populated history and an empty one),
  loads each page in headless Chromium in the dark and light theme (with the
  browser's color scheme set to match, because the app's theme tokens follow
  `prefers-color-scheme` as Electron does), and fails on a
  script or console error, a failed request, an empty `#root` or a codicon font that
  does not load. The app serves a page from `app://panel` and its scripts from
  `app://static`; the check reproduces that two-origin split with two local servers
  without CORS headers, so a font linked from the wrong origin fails here too. It
  needs the built webviews (`pnpm run build`) and Playwright, found the way the
  visual-diff harness finds it (a global install, or the locked install under
  `.github/workflows/dependencies/playwright`). It is not part of `pnpm run check`,
  because of that build and browser; `desktop-build` runs it. It never opens Electron.
  The temporary HOME is a git-ignored `desktop/.render-check-*` folder rather than
  the OS temp directory, because the session readers refuse files under the temp
  directory (`src/utils/safeFileRead.ts`); there the populated scenario read as empty.
- **Desktop screenshots on PRs** (`scripts/desktop-visual-diff.js`) — for a PR
  touching `desktop/`, CI's `ui-checks` job builds the desktop app at the merge base
  (in a temporary `git worktree`) and at the head, runs the render check on both
  with `--screenshots` (same fixture sessions, same pinned clock), compares them
  with the visual-view-diff harness and adds the `desktop-*` panels to the same
  report, artifact and PR screenshot comment as the webviews and the badge. It
  fails when the head's panels do not render; visual changes are only reported.
  Run it locally after `pnpm install` in `vscode-extension/`, `cli/` and `desktop/`:
  `node scripts/desktop-visual-diff.js` (output in `visual-output/`). Changes to
  the shared webviews or `src/` are screenshotted by the webview diff instead.
- **`check:preload`** (`scripts/validate-desktop-preloads.js`) — for every
  `new BrowserWindow` in `desktop/src/main.ts` whose preload runs with
  `sandbox: true`, loads the built `desktop/dist/<preload>.js` the way Electron's
  sandboxed renderer does (wrapped in a function with only `require` for
  `electron`/`events`/`timers`/`url`, no `__filename` or `__dirname`) and fails if
  it throws, exposes nothing through `contextBridge`, or lacks a
  `window.<api>.<member>` the desktop page calls. A sandboxed preload that throws
  leaves its window's buttons dead with no visible error; the Team Server window
  shipped that way because the shared esbuild banner read `__filename`.
  It also asserts (security check DK-01) that every `new BrowserWindow`,
  `BrowserView` or `WebContentsView` in `desktop/src/*.ts` passes an inline
  `webPreferences` literal with `contextIsolation: true`, `nodeIntegration: false`
  and `sandbox: true`, and sets none of `nodeIntegrationInSubFrames`,
  `nodeIntegrationInWorker`, `webviewTag`, `webSecurity: false` or
  `allowRunningInsecureContent`; unit tests in `scripts/validate-desktop-preloads.test.js`.
  `check:render` runs it first (not for a `--repo-root` baseline), so CI gates on it.
- **`check:views`** — the `sync-host-views` skill, which reports extension views
  the desktop (like Visual Studio and JetBrains) does not ship, and desktop views
  that are bundled but not in `PANEL_MENU` or the other way round.

The contract and shell checks also run as unit tests in the extension suite
(`vscode-extension/test/unit/desktopSyncChecks.test.ts`), so an extension change
that would break the desktop fails there too.

Not covered: messages the desktop sends *to* a view (such as `loadingStep` and
`sessionFilesLoaded`), and clicking the views' controls (the render check only loads
each page).

## Release provenance (artifact attestations)

Every file this repository releases carries a Sigstore-backed GitHub build-provenance
attestation, tying its SHA-256 digest to the repository, workflow, commit and runner:

| Release | Workflow | Attested file | Where the attestation is made |
|---|---|---|---|
| VS Code extension (stable + nightly) | `release.yml`, `vscode-nightly-prerelease.yml` | VSIX (+ SBOM attestation) | separate `attest` job, `.github/actions/vsix-attest` |
| Visual Studio extension | `release.yml`, `visualstudio-publish.yml` | VSIX | separate attest job, `.github/actions/attest-files` |
| JetBrains plugin | `jetbrains-publish.yml` | plugin ZIP | separate `attest` job, `.github/actions/attest-files` |
| Desktop app | `desktop-publish.yml` | Windows installer `.exe` | separate `attest` job, `.github/actions/attest-files` |
| CLI npm package | `cli-publish.yml` | npm tarball | publish job (it already holds `id-token` for npm) |
| Sharing server npm package | `sharing-server-publish.yml` | npm tarball | publish job (it already holds `id-token` for npm) |
| Sharing server container image | `sharing-server-deploy.yml` | `ghcr.io/rajbos/copilot-sharing-server` digest | build job, also pushed to GHCR |

Each attestation is verified in the same run, pinned to this repository, the signing
workflow file, the run's ref and GitHub-hosted runners
(`gh attestation verify --signer-workflow … --source-ref … --deny-self-hosted-runners`).
`attest-files` then downloads the same-named asset from the GitHub release and verifies
it too, so a release asset that is not the attested bytes fails the run.

For the npm packages the workflow packs once and publishes that exact tarball with
`--provenance`, so npm also records its own SLSA provenance. After publishing,
`.github/workflows/scripts/verify-npm-publish.sh` checks that the registry's `integrity`
equals the attested tarball's SHA-512 and that npm holds a SLSA v1 provenance for it,
before the version-bump PR or GitHub release is created. The tarball is attached to the
GitHub release. The sharing-server image is verified before the deploy job promotes its
digest to Azure.

After publishing, `.github/workflows/verify-release-attestations.yml` repeats the check
weekly (DS-01): it downloads the newest release asset of every component and runs
`scripts/verify-release-attestations.sh`, which verifies each one pinned to the
component's own publish workflow, the release tag or `main`, and GitHub-hosted runners.
A release asset replaced after publishing fails that run. Run it by hand for specific
releases with `workflow_dispatch` (input `tags`) or locally:
`bash scripts/verify-release-attestations.sh cli/v0.9.0` (needs `gh`, logged in).
Its stubbed scenario tests (`scripts/verify-release-attestations.test.sh`) run on PRs
that touch the script.

Not covered yet: the Visual Studio and JetBrains marketplace uploads happen in the build
job, before the attest job runs, so those publishes are not gated on verification the
way the VS Code `publish` job is. The desktop app's `latest.yml` and `.blockmap` update
metadata are not attested (`latest.yml` already carries the installer's SHA-512).

To verify a download (needs the [GitHub CLI](https://cli.github.com/)):

```sh
gh attestation verify <file> --repo rajbos/ai-engineering-fluency
gh attestation verify oci://ghcr.io/rajbos/copilot-sharing-server:latest --repo rajbos/ai-engineering-fluency
npm audit signatures   # in a project that installed the npm package
```

### VS Code extension VSIX

Every VS Code extension VSIX built by `release.yml` and the nightly pre-release
workflow ships with SPDX JSON SBOMs and Sigstore-backed GitHub attestations
(build provenance and SBOM). The shared logic is the composite action
`.github/actions/vsix-attest`. In both workflows a separate `attest` job attests
the VSIX workflow artifact, and the `publish` job re-verifies the same artifact
before it publishes to the Marketplace or Open VSX. The job that builds the VSIX
can neither sign nor publish it. SBOMs are attached to the
GitHub release (nightlies keep them as the `vsix-sbom` workflow artifact).

## Sharing server

The extension preflight above does not validate the sharing server.
`sharing-server/scripts/capture-screenshots.cjs` renders the member, admin and
personal pages from deterministic sample data into `sharing-server/images/` for the
docs (same headless harness as the interaction check; never an IDE). Server coding
and testing follow the [authoritative data separation contract](../sharing-server/AGENTS.md),
including its HTTP/HTML privacy regression checklist. Unlike the extension's
`local` stage, server tests must never read production data or call live GitHub:
use isolated temporary SQLite fixtures, never user databases, and stub authentication.

From `sharing-server`, run:

```sh
pnpm run check-types
pnpm run build
pnpm test
pnpm run check:interaction
```

The server's `check:interaction` is a reproducible headless browser check,
separate from the extension command of the same name. It requires an existing
Playwright installation and its Chromium browser, resolved through
`.github/skills/visual-view-diff/lib/browser.js`; no new dependencies are added.
Against an isolated temporary-fixture server, it clicks period links, team-total
and daily-average trend modes, raw daily-total expansion, CSV/JSON downloads and
personal-dashboard navigation. It also loads the personal dashboard, Team
Insights and the admin dashboard at phone widths (390px and 320px) and fails if
any of them is wider than the screen; only tables may scroll sideways, inside
their own card. It never launches an editor or IDE and does not use production
data or live GitHub.

The root test entry point is:

```powershell
.\build.ps1 -Project sharing -Target test
```

It runs the server's `pnpm test`, not the separate type/build/interaction checks.
The deployment workflow gates on `pnpm run check-types`, `pnpm test` and
`pnpm run check:interaction`, using the repository's locked Playwright tooling.
The package publishing workflow also runs `pnpm run check-types` and `pnpm test`
before the library build.

Exercise `/team` with a session cookie and `/api/team-insights` with a bearer token
through actual HTTP routes, plus both CSV and JSON `/team/export` downloads with
a session cookie. Verify the full-page period links also work without JavaScript,
daily-average denominators use daily active uploaders, and expanded totals match
the safe payload. Inspect complete responses, including hidden markup
and embedded scripts, with exact key allowlists and seeded sentinel-absence
assertions. Cover owner/admin authorization, identity-free admin member views,
private/no-store caching, and the contract's UTC-window, activity, ties, quartiles
and no-peer edge cases. New exports and downstream route overrides need the same
checks. A chart screenshot or a helper-only unit test cannot establish separation.
All automated verification is non-interactive; never launch a GUI editor/IDE.

## ESLint ratchet

`pnpm run lint` (in `vscode-extension/`) runs `scripts/check-lint-baseline.mjs`, which runs ESLint over `src` and `../src`:

- `@typescript-eslint` recommended (non type-aware) is enabled. Rules with legacy violations (`no-unused-vars`, `no-require-imports`, ...) stay `warn`; the rest are `error`.
- `no-explicit-any` is `error` everywhere except files listed in `lint-baseline.json` (legacy, `warn`), `cli/` and tests (off). New files cannot introduce `any`.
- `max-lines` (6000) is `error`; `extension.ts` has its own, much lower limit in `eslint.config.mjs` (`fileCeilings`). When it is hit, move code to `src/panels/` or `src/services/`; never raise it.
- Warnings are counted per rule and per file against `lint-baseline.json`. A count may shrink, never grow, and a new rule/file pair fails. After paying warnings down run `pnpm run lint:baseline:update` and commit the baseline so the ratchet tightens.
