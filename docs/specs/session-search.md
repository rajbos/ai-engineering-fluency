---
title: Cross-Session Search (issue #2808)
description: Specification for searchable agent history — shared local index, CLI `query` command, and the planned editor search UI
lastUpdated: 2026-11-26
status: in-progress
version: 0.1
branch: vibe/session-search-2808
---

# Cross-Session Search — spec (issue #2808)

"Ask your history": full-text search across **all** parsed agent sessions, not just the one open in
the log viewer. Today session content is trapped per-session; the CLI reports aggregates but cannot
answer content questions ("which sessions touched `auth.py` last week?", "what did I ask about
migrations?").

**Persona:** an individual developer who wants their agent history to be a searchable personal
knowledge base — **all local, nothing uploaded**.

## Status

| Slice | State |
|---|---|
| Shared index — `src/sessionSearchIndex.ts` | **Landed** (PR #2837, merged): incremental on-disk inverted index, content extraction, persistence |
| Query API — `src/sessionSearch.ts` | **Landed** (PR #2837, merged): text + filters → ranked hits with snippets; unit tests incl. 100k-message perf |
| CLI `query` command (+ `--json`) | **Landed** (PR #2837, merged): `cli/src/commands/query.ts`, wired in `program.ts`, tests in `cli/src/test/query.test.ts` |
| Extension search UI (log-viewer search box + Usage Analysis sessions-tab search, deep-linking to the matching turn) | **Landed** (this PR): host service + webview wiring, see below |
| Sharing server / team search | Out of scope (privacy contract) — possible later as aggregate-only follow-up |

## Design

### Data flow

```
session files on disk ──discovery──▶ per-file fingerprint (mtime+size, activity for DB sessions)
        │  changed only
        ▼
messages: adapter buildTurns() ──or──▶ generic content extractor (VS Code JSON/delta JSONL, CLI events.jsonl)
        │
        ▼
src/sessionSearchIndex.ts ──▶ search-index.json (atomic write, next to cli-cache.json)
        │
        ▼
src/sessionSearch.ts searchIndex() ──▶ ranked hits with snippets ──▶ CLI text/JSON · extension UI (next)
```

### Index (`src/sessionSearchIndex.ts`)

- One JSON file (`~/.ai-engineering-fluency/search-index.json` for the CLI), written atomically
  (temp + rename) after `compactIndex()`. Versioned (`SEARCH_INDEX_VERSION`); a missing, corrupt
  or version-mismatched file yields an empty index and is rebuilt — a bad index never breaks search.
- Per session: `file`, `editor`/`editorId`, `workspacePath`, `repository`, `title`,
  `lastInteraction`, `fingerprint`, `epoch`, and `messages[]` (`role`, `text` truncated to 4,000
  chars, `timestamp`, `model`, `turnNumber`).
- Inverted index: `term → postings`, posting = `[sessionOrdinal, messageIndex, tf, epoch]`.
  Re-indexing bumps the session's `epoch` instead of physically removing old postings, so
  incremental updates are O(new content); `compactIndex()` drops stale postings at save time.
- **Incremental**: a session is re-indexed only when its fingerprint changed. Fingerprint =
  `mtimeMs:size:activityMs`; DB-backed (virtual) sessions are keyed on the adapter-reported
  last-activity time (the shared database's mtime moves for every session in it), the same rule
  as the CLI's `sessionCacheStamp`. Sessions whose files disappear are pruned.
- **Graceful degradation**: sessions from adapters without `buildTurns()` (Copilot Chat paths,
  JetBrains msgpack) or with unparseable content are indexed with zero messages — they never match
  and never fail the run.
- **Recency cap**: at most `DEFAULT_MAX_INDEXED_SESSIONS` (5,000) sessions stay indexed, ranked by
  last interaction (falling back to the newest message timestamp); older sessions are dropped via
  `enforceSessionCap()`, which rewrites the surviving sessions' ordinals in all postings so a
  dropped session can never match, and the update stats report the dropped count as `capped`. This
  bounds `search-index.json` (~88 MB on a years-long history without it) at a fixed session count.
  Hosts override via `updateSearchIndex(..., { maxSessions })`; `0` disables the cap.
- **Message extraction** reuses the shared parsers: `buildTurns()` for adapter-owned files;
  `extractMessagesFromSessionContent()` (delta JSONL via `reconstructJsonlStateAsync`, VS Code
  JSON `requests`/`history`, event JSONL `user.message`/`assistant.message`) for the rest. No
  parsing logic is reimplemented in any host.

### Query API (`src/sessionSearch.ts`)

`searchIndex(index, { text, editor?, repo?, since?, role?, limit?, now? })` →
`{ query, hits[], totalMatchingMessages, sessionsMatched, indexStats }`.

- Text: bare words are OR-matched as whole unicode tokens; `"quoted phrases"` must appear verbatim
  (phrase bonus). Empty/whitespace queries return no hits.
- Filters: `editor` (adapter id, display name or substring, case-insensitive), `repo`
  (substring of repository or workspace path), `since` (`24h`/`30d`/`4w`/ISO date/epoch/Date;
  message timestamp with session `lastInteraction` fallback), `role` (`user`|`assistant`), `limit`
  (default 50).
- Ranking: per matched term `tf × idf` (idf over all indexed messages) + exact-phrase bonus +
  recency boost (`2 · e^(−ageDays/30)`). Ties: newest first. Deterministic, no external services.
- Snippets: whitespace-collapsed excerpt centered on the earliest match, elided with `…`.

### CLI (`query`)

`ai-engineering-fluency query "<text>" [--editor X] [--repo Y] [--since 30d] [--role user|assistant] [--limit N] [--json] [--reindex]`

- Text output groups hits by session (sessions newest first) with turn/role/timestamp/model/score
  and the snippet; free text is passed through `sanitizeForDisplay()` (terminal-escape safe).
- `--json` prints the shared response shape verbatim, so every host can consume identical results.
- Global `--no-cache` also skips reading/writing `search-index.json` for the run; `--reindex`
  forces a full rebuild. Index updates are best-effort (a failed save never fails the query).

### Performance

- First build is incremental and resumable (fingerprint-gated; atomic saves).
- Queries over 100k+ messages return in < 1s — asserted in `src/test/sessionSearchIndex.test.ts`
  with 200 sessions × 500 synthetic messages (build + two queries measured together).

## Extension search UI — implemented

- **Host service** — `vscode-extension/src/backend/sessionSearchService.ts` (no `vscode` imports;
  deps injected, unit-tested in `test/unit/sessionSearchService.test.ts`): lazily builds and
  incrementally updates the index at `globalStorage/search-index.json` through the shared
  `src/sessionSearchIndex.ts`, using the extension's `ecosystems`, `statSessionFile()` and
  adapter `getLastActivity()` for fingerprints (same rules as the CLI). Queries run through the
  shared `src/sessionSearch.ts` — no per-host search logic.
- **Message flow** — webviews post `{ command: 'searchSessions', requestId, query }`; the host
  (Usage Analysis handler map + log-viewer handler) answers with
  `{ command: 'searchResults', requestId, response | error }`. `check:contract` covers both
  directions.
- **Log viewer** — search box in the turns header (`webview/logviewer/searchPanel.ts`); results
  render grouped "In this session" / "Other sessions"; a hit in the open session scrolls to and
  highlights the turn, a hit elsewhere posts `openSearchResult` → `showLogViewer(file, turnNumber)`.
- **Usage Analysis sessions tab** — search bar above the sessions table
  (`webview/usage/sessionSearch.ts`); result rows post the existing `openSessionFile` command with
  `{ file, turnNumber }`, deep-linking into the log viewer at the matching turn.
- **Shared rendering** — `webview/shared/searchResults.ts` builds the bar and result rows for both
  views; styles live in `webview/shared/theme.css` (CSS variables only).
- **Empty state / other hosts** — the payloads carry `searchSupported: true` only from the
  extension host; webviews hide the search box when it is absent, so desktop/JetBrains/VS hosts
  that ship these bundles without an index show no dead search UI. Empty index / no matches /
  error are localized empty states (`search.emptyIndex` / `search.noMatches` / `search.error`).
- **Localization** — 13 `search.*` keys in `package.nls.json` + `package.nls.zh-cn.json` +
  `webviewKeys.json` (+ regenerated `webviewStrings.generated.json`), with `l10n.test.ts`
  coverage in both locales. No new webview panel or tab was added, so no
  `views.config.json` registration was needed (and `.github/**` is untouched by this PR);
  `check:contract` and `check:interaction` pass.

## Privacy contract

- The index and all queries are **100% local**. Nothing is added to the upload payload or the
  sharing-server sync (aggregates only, unchanged).
- `search-index.json` contains message text — treat the cache dir as sensitive (same as the
  session files themselves and `cli-cache.json`).
- The CLI's only network call remains `memory-files --server`.
- Deterministic search only: no LLM "ask" over history in this feature (that is the copilot-app
  canvas's job).

## Out of scope

- LLM-answered "ask my history" (deterministic search only here).
- Searching inside file attachments/binaries.
- Remote/shared team search (privacy contract) — possible later, aggregate-only.
- Prefix/fuzzy matching (exact whole-token + quoted phrases only in v1).

## Acceptance criteria (from the issue) — where each lands

- [x] `src/sessionSearchIndex.ts` + tests: incremental indexing, empty/missing data, adapters without turns skipped safely, 5,000-session recency cap (`enforceSessionCap` rewrites postings so dropped sessions cannot alias a renumbered ordinal; `capped` stat)
- [x] `src/sessionSearch.ts` + tests: text + filters → ranked results with snippets; recency + term frequency; no external services
- [x] CLI `query` incl. `--json`, wired like other commands, tests in `cli/src/test/`
- [x] Extension log-viewer/session-list search with localized strings (`search.*` keys + `l10n.test.ts` coverage) and webview contract checks (`check:contract` / `check:interaction` pass); friendly empty state via `searchSupported` for hosts without an index
- [x] Privacy: 100% local; documented in `docs/cli/README.md` and `docs/features/SESSION-SEARCH.md`
- [x] Performance: incremental first build; 100k+ message queries < 1s measured in tests
