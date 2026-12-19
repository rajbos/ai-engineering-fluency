# Cross-host parse coordination (VS Code stable, Insiders, desktop app)

> **Status:** Implemented · **Decided/added:** 2026-11-17 · **Updated:** 2026-12-19 · **Code:** `src/fileLock.ts`, `src/machineParseLock.ts`, `src/dataDir.ts`, `src/extensionSessionCache.ts`, `vscode-extension/src/cacheManager.ts`, `desktop/src/main.ts`

## Context

One machine can run VS Code stable, VS Code Insiders and the desktop tray app at the same time.
All three scan and parse the same local AI-session files.

The extension already elects one **refresh leader** per VS Code edition
(`refresh_<cacheId>.lock`) and shares that leader's parse with its other windows through a
snapshot (`cache_<cacheId>.snapshot.json`). Both files live in `globalStorageUri`, which is per
edition. The desktop app uses the CLI cache (`~/.ai-engineering-fluency/cli-cache.json`; `~/.copilot-token-tracker/` before the rename). So the
hosts never see each other: on a cold start three full parses ran concurrently.

The lock had a second gap. Its 30-second heartbeat proved the leader's *process* was alive, not
that its parse was moving. A parse wedged on an await that never settles kept renewing the lock,
and the other windows stayed followers indefinitely.

Uploads are not affected: upload locks are per endpoint and uploads are idempotent per
(user, dataset, day). This work is only about duplicate parsing and hung leaders.

## Decision

### 1. One editor-neutral lock primitive (`src/fileLock.ts`)

The lock logic that lived privately in `CacheManager` is now shared, with the owner identity
injected (`{ id, pid, host }`) instead of read from `vscode.env.sessionId`:

- atomic `wx` create; owner-only renew and release;
- dead-owner check (`process.kill(pid, 0)`), plus the Windows PID-reuse check (a live pid only
  counts when its image is one of our hosts — now including the packaged desktop app,
  `AI Engineering Fluency.exe`, which the old pattern missed);
- 5-minute heartbeat timeout; corrupt-lock recovery;
- **new:** a holder may declare `stallMs` (progress deadline, checked against `progressAt`) and
  `maxHoldMs` (hard cap, checked against `acquiredAt`). The heartbeat only advances `progressAt`
  when the work reported progress since the previous beat;
- **new:** breaking a stale lock happens under a short-lived `<lock>.break` mutex with a re-check,
  so two contenders breaking the same stale lock can no longer both "win" (the second used to
  delete the first one's brand-new lock).

The file keeps the original `sessionId` / `pid` / `timestamp` field names, so mixed extension
versions still understand each other's locks; the new fields are optional.

### 2. A machine-wide parse lock (`src/machineParseLock.ts`)

`~/.copilot-token-tracker/locks/session-parse.lock` is visible to every host. The per-edition
refresh lock still picks one leader per edition; that leader then takes the machine-wide lock
before its heavy parse:

- VS Code: `CacheManager.coordinateCrossHostParse()` (called from the extension's
  `beginRefreshTurn()`) waits up to **2 minutes**, polling every 2 s. The views keep showing the
  cached snapshot meanwhile. `releaseRefreshLock()` ends the turn.
- Desktop: every full-stats parse runs in `inMachineParseTurn()` and waits up to **60 seconds**.

The lock directory keeps its pre-rename location; see [Lock location after the rename](#lock-location-after-the-rename).

A wait that runs out never blocks the parse — the host parses anyway. Coordination is an
optimization, never a correctness requirement. Parse-lock holders declare
`stallMs` = 3 minutes and `maxHoldMs` = 45 minutes, so a hung holder is taken over in minutes
instead of holding everyone up for the full wait.

A lock directory that cannot be used at all (`EACCES`, `ENOTDIR`, `EPERM`, a read-only disk) is
not treated as "held": `tryAcquireFileLock()` reports `'unavailable'`, warns once, and the wait
returns at once, so the host parses straight away instead of polling out the whole wait.

The VS Code refresh-leader lock declares `stallMs` = 5 minutes and `maxHoldMs` = 60 minutes. The
parse's per-file progress callback (`buildProgressCallback()` → `noteRefreshProgress()`) feeds
`progressAt`, so a leader that is alive but stuck is taken over by another window.

After the last file, the leader still computes stats, publishes, writes the snapshot and waits
for a checkpoint before it releases the lock, and none of that is per-file progress. Those phases
run as **busy** phases (`CacheManager.beginRefreshBusy()` / `whileRefreshBusy()`, used by the
extension's stats + publish step, `saveAndAccountForRefresh()` and `awaitInFlightCheckpoint()`).
While one is open, each heartbeat counts as progress, so a second window doesn't take over and
re-parse mid-save. A busy phase only counts for 15 minutes
(`REFRESH_BUSY_PROGRESS_BUDGET_MS`). An await that never settles is therefore still taken over,
about 20 minutes in (budget plus the 5-minute stall limit), well before the 60-minute cap. A
phase left open by a throw is closed when the refresh lock is next acquired or released.

### 3. Snapshots stay per host; peers *read* compatible ones

After its wait, a VS Code leader merges compatible peer snapshots, read-only. Each VS Code leader
advertises its snapshot in `~/.copilot-token-tracker/locks/peer-<hostId>.json`. A peer's snapshot
is merged only when its format string matches exactly: snapshot schema, parse-cache version and
cache identity (`prod` never reads `dev`). The merge uses the same newest-mtime and tombstone
rules as the edition's own snapshot. A peer snapshot no newer than this edition's last Clear
Cache is skipped, so a clear is not undone by pre-clear data.

The result for stable + Insiders on the same build: whichever parses second finds the first's
entries as cache hits and parses only what changed since.

### 4. Lock location after the rename

**Update (2026-12-19).** The product rename moved the per-user data folder from
`~/.copilot-token-tracker/` to `~/.ai-engineering-fluency/` (names in `src/dataDir.ts`). The CLI and
desktop (`cli/src/dataDir.ts`) copy the old folder's files across once (config, caches, search index), never
overwriting a newer file, and leave the old folder in place for hosts on older versions.

The lock directory is the exception: it **stays at `~/.copilot-token-tracker/locks/`**
(`getMachineLockDir()` uses `LEGACY_DATA_DIR_NAME`), and the migration never copies `locks/`.

Hosts update independently (VS Code stable, Insiders, the desktop app and the CLI each ship on
their own schedule), so a machine can run an old extension next to a new desktop app for weeks.
An old host only ever looks in the old directory. If new hosts locked in the new one, the two
groups would never see each other's `session-parse.lock` or `peer-*.json`, and would parse
concurrently again — the exact problem this ADR exists to fix.

Options considered:

- **Move the lock to the new folder.** Breaks coordination with every older host until all of
  them update; nothing tells a host when that has happened.
- **Take the lock in both folders.** New hosts would take the old lock (so old hosts see it) and
  the new one, and read peers from both. Every new host still needs the old directory, so it
  adds a second lock, an acquisition order to get right and a merged peer listing without
  removing the dependency.
- **Keep the old location (chosen).** One lock, seen by every version. The cost is that the old
  folder name stays on disk as a `locks/` subfolder.

Revisit once no supported host version predates the rename: then the lock can move with a
release that takes both for one cycle.

## Trade-off: why not one shared cache

A single shared cache file for all hosts was considered and rejected for now:

- **Different shapes.** The VS Code snapshot holds `SessionFileCache` entries with per-window
  tombstones and a durable clear epoch. The desktop/CLI cache holds CLI `SessionData` under its
  own `CACHE_VERSION`. Converting one into the other is a parser-output mapping that would have
  to stay in lockstep with both.
- **Different writers.** The VS Code snapshot's merge-on-write, tombstone and clear-epoch
  semantics assume every writer is a `CacheManager`. A second kind of writer would have to
  honour all of them or risk resurrecting deleted entries or undoing a Clear Cache.
- **Version skew.** Stable and Insiders often run different extension builds. Per-host files
  degrade cleanly: a mismatched peer is simply ignored, not overwritten with an incompatible
  shape.

Consequences:

- **The desktop app gained the serialization, not the reuse,** when this was decided: its parse no
  longer competed with a VS Code parse, but it still filled its own `cli-cache.json`, and VS Code
  cannot use that cache either.
- **VS Code stable and Insiders gain both,** as long as their parse-cache versions match.

**Update (2026-11-29): one-way, read-only reuse for the desktop.** A cold desktop start measured
17 minutes on a real machine (7,800 session files, a 13 GB Copilot CLI OTel export). Instead of a
shared cache, the desktop now imports, read-only, the extension's snapshot entries whose file still
has the same mtime and size, converting each `SessionFileCache` entry into the CLI `SessionData`
shape (`src/extensionSessionCache.ts`, `importExtensionSessionCache()` in `cli/src/helpers.ts`).
It also starts its Copilot CLI OTel index from the extension's saved one. The objections above to
a *shared* cache still hold and are avoided: the desktop never writes the extension's files (so
tombstones and the clear epoch are untouched), version skew is handled by a minimum extension
cache version (`EXTENSION_SESSION_CACHE_MIN_VERSION`, kept equal to the extension's
`CACHE_VERSION` by a test), and the mapping is one function covered by tests. DB-backed sessions
are not imported: the two caches stamp them differently, and they are cheap to read. VS Code still
does not read the desktop's cache.

## Testing

- `src/test/fileLock.test.ts` covers the primitive and the machine lock with temp dirs: stale
  lock, dead pid, corrupt lock, hung leader takeover, max hold, owner-only renew/release, two
  hosts racing on a free lock and on a stale one, bounded waits, the desktop parse turn, and the
  peer registry.
- `vscode-extension/test/unit/cacheManager-crossHost.test.ts` covers two editions sharing one
  lock dir: peer reuse, version mismatch, Clear Cache, waiting, and progress-aware renewal.

`CacheManager` coordinates across hosts only when `deps.machineLockDir` is set. The extension
sets it; tests do not, so they never touch the real `~/.copilot-token-tracker/locks`.
- `cli/src/test/dataDir.test.ts` covers the data-folder migration (legacy only, both, neither)
  and that `locks/` is never copied; `src/test/dataDir.test.ts` pins the lock path.
