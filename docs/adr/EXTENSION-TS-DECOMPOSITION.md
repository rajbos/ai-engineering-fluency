# extension.ts Decomposition

> **Status:** Executed, except for the items under [What is left](#what-is-left) · **Proposed:** 2026-09-12 · **Executed:** 2026-12-15

## Why

`vscode-extension/src/extension.ts` had grown to 16,000 lines, almost all of it one
`CopilotTokenTracker` class with over 640 methods. Its `max-lines` limit was pinned at the file's
exact size, so any change that added a line failed lint. The limit was right; the problem was that
a new feature had nowhere else to go, because every panel and every service was a set of methods on
that class.

So the order was chosen by **where new code lands**, not by which code was easiest to move: first
the code outside the class, then a seam for panels, then the panels and the services.

## Where things are now

`extension.ts` is the composition root. It owns the `ExtensionContext`, the ecosystem adapters, the
session-file cache and the stats store, and it wires the parts below together.

| Folder | Holds | Examples |
|---|---|---|
| `src/panels/` | One controller per webview panel: opening it, its messages, its HTML | `detailsPanel.ts`, `usageAnalysisPanel.ts`, `diagnosticsPanel.ts` |
| `src/services/` | State and work that is not tied to one panel | `statsRefresher.ts`, `usageStatsService.ts`, `githubAccountService.ts`, `worktreeService.ts` |
| `src/commands/` | Command registration and activation helpers | `viewCommands.ts`, `backendSetup.ts` |
| `src/*.ts` | Pure functions taken from the top of the file | `refreshPolicy.ts`, `statusBarFormat.ts`, `serverMemoriesPolicy.ts`, `worktreeRemoval.ts` |

(All under `vscode-extension/`.) The panels and services are not in `src/backend/`, because that
folder is inside the `test:coverage` gate and the moved UI code has no unit tests of its own yet.

## The pattern

Each class takes one constructor argument, a **host interface** declared in its own file that lists
exactly what it needs from outside:

```ts
export interface ServerMemoriesServiceHost {
	readonly panels: Pick<PanelSlots, 'analysis'>;
	readonly github: Pick<GitHubAccountService, '_githubSignedOutByUser'>;
	log(message: string): void;
}

export class ServerMemoriesService {
	constructor(private readonly host: ServerMemoriesServiceHost) {}
}
```

`CopilotTokenTracker` satisfies the interface itself: `readonly serverMemories: ServerMemoriesService
= new ServerMemoriesService(this);`. No module imports `extension.ts`.

- **Panel controllers** extend `PanelHost` (`src/panels/panelHost.ts`) with what else they need.
- **Open panels** live in one `PanelSlots` object (`src/panels/panelSlots.ts`). Disposal and
  broadcasts go over every slot, so a new view cannot be forgotten. Add its id to `PANEL_IDS`.
- **Shared statistics** live in one `StatsStore` (`src/services/statsStore.ts`). Capture
  `stats.generation` before the first `await` of a computation and pass that capture to
  `stats.record()`; reading it again at the write would let data from before a clear count as
  current. The getters return nothing once a value is outdated, so there is no raw field to misuse.
- **Do not read `this.host` in a field initializer.** The tracker creates these objects while its
  own fields are still being set.
- **Never pass a host method unbound.** `this.host.log.bind(this)` type-checks and is wrong; bind to
  `this.host` or use an arrow function.

## What keeps it this way

- `max-lines` gives `extension.ts` its own limit, far below the general one, with some room for
  wiring (`fileCeilings` in `eslint.config.mjs`).
- `test/unit/extensionActivation.test.ts` activates the real extension headlessly over the sample
  sessions, opens and refreshes every view, and disposes it.
- Structural tests read the source through `readTrackerSource()`, which joins `extension.ts` with
  these folders, so moving a method between them does not break a test.
- `scripts/validate-webview-contract.js` follows a panel's message handlers across the files.

## What is left

- **Session parsing into the shared `src/`.** `SessionLogReader` and the per-session cache methods
  still on the tracker (`getSessionFileDataCached()`, `getSessionFileDetails()` and their helpers)
  overlap what the CLI does. Moving them has the most value for reuse and the most risk: move in
  batches of 10 to 15 methods and run the `validate-session-schemas` and `validate-model-pricing`
  skills after each one.
- **Unit tests per class.** A host interface can be faked, which the old class could not be.
