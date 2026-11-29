# Security model: local-data-review

Lightweight model derived from reading `local-review.js`, `build-payloads.ts` and
`compare-harnesses.ts`. Update it in the same PR as any change that adds or alters a
trigger surface (see "Skill security classification" in `.github/skills/README.md`).

## What the scripts do and talk to

- `local-review.js` bundles `build-payloads.ts` with esbuild, runs the bundle under
  Node, renders each resulting payload in headless Chromium through Playwright with
  the `visual-view-diff` page shell (`lib/harness.js`), and writes screenshots, text
  dumps and reports.
- `build-payloads.ts` reads the operator's AI session logs from their real home
  directory through the repo's own readers (`cli/src/helpers`, `desktop/src/panelPage`)
  and writes one JSON payload per view.
- `compare-harnesses.ts` (bundled with esbuild by `bundle.js`, like `build-payloads.ts`)
  reads the efficiency payload and runs the shared `compareHarnesses()` /
  `compareModelAcrossHarnesses()` from `src/efficiencyAnalysis.ts` over it.
- The scripts make no network requests. The rendered bundles run in Chromium with
  every non-local request and WebSocket refused (`blockNetwork` in
  `visual-view-diff/lib/browser.js`).

## Credentials used and where they come from

None are read or sent. The payload builder runs with the caller's environment and
file access, because reading the home directory's session data is its purpose.

## Untrusted inputs parsed

- The operator's own session files, parsed by the repo's readers (the same code the
  shipped CLI runs). Their content ends up in payloads, screenshots and text dumps.
- The checked-out code: `build-payloads.ts` and everything it imports from `cli/src`,
  `desktop/src` and `src/` is executed in Node; the webview bundles in
  `vscode-extension/dist/webview` are executed in Chromium.
- `visual-view-diff/views.config.json` drives which bundles load and which UI steps
  are replayed. It is read through `readConfig`, which enforces the id allowlist and
  drops `fixtureDir`.
- CLI arguments. `--theme` must be `dark` or `light`; `--window` must be one of the
  Compare window ids; `--out` and `--workspace` are paths the operator chooses.

## What it writes and where

Only under the output directory: `local-review-output/` at the repo root (git-ignored)
or `--out`.

- `payloads/*.json`, `shots/*.png`, `text/*.txt`, `report.md`, `render-report.json`,
  `comparison.md`, `comparison.json`, the marker file `.local-data-review-output`.
- `.build/` (the esbuild bundles of `build-payloads.ts` and `compare-harnesses.ts`, and a
  copy of `sql-wasm.wasm`). The tests bundle `compare-harnesses.ts` into an OS temp
  directory they delete afterwards.
- `.pages/` (generated HTML pages that embed the payloads), deleted when rendering
  ends.
- `shots/`, `text/` and `.pages/` are deleted and recreated on each run.

**All of it is private session-derived data** (trigger 6): titles, repository and
workspace names and paths appear in payloads, screenshots and text dumps by default.
That is the purpose of the skill, so there is no opt-in flag; the control is that
nothing is written outside a git-ignored local directory and nothing is uploaded.
`comparison.md` and `comparison.json` hold numbers plus editor, model and skill names
only.

## External programs run

- `node <bundle>` for the payload builder, via `spawnSync` with an argument array and
  no shell.
- `node npm-cli.js root -g` to locate a global Playwright (`visual-view-diff/lib/browser.js`).
- Chromium via Playwright, launched with default options.

## Mitigations in the code

- A non-default `--out` must be empty or carry this skill's marker file; a symlinked
  or non-directory output path is refused (`prepareOutDir`). Only `shots/`, `text/`
  and `.pages/` inside it are ever deleted.
- The default output directory is listed in `.gitignore`.
- Chromium pages load only `file:`, `data:` and `blob:` URLs, so a payload or bundle
  cannot send session data anywhere.
- Embedded JSON has every `<` escaped (`toScriptJson` in `visual-view-diff/lib/harness.js`),
  so session text cannot close the script tag of the generated page.
- No editor or IDE is launched, and there is no CI workflow for this skill.

## Known gaps

Recorded, not fixed here.

- Nothing technical stops an operator or agent from copying a screenshot or payload
  out of the output directory into an issue, PR or chat. `SKILL.md` forbids it; that
  is an instruction, not a control.
- `--out` pointing at a synced or shared folder would replicate private data. The
  script does not detect that.
- Skill names in `comparison.md` can themselves be private.
- The payload builder executes the working tree's code with the operator's full
  file access. It is safe only for a checkout the operator already trusts.
- The network block covers what Playwright routes (HTTP(S) and WebSockets), not
  channels such as WebRTC.
