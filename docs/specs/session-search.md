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
| Shared index — `src/sessionSearchIndex.ts` | **Landed** (this PR): incremental on-disk inverted index, content extraction, persistence |
| Query API — `src/sessionSearch.ts` | **Landed**: text + filters → ranked hits with snippets; unit tests incl. 100k-message perf |
| CLI `query` command (+ `--json`) | **Landed**: `cli/src/commands/query.ts`, wired in `program.ts`, tests in `cli/src/test/query.test.ts` |
| Extension search UI (log viewer search box / session-list search) | **Designed below, not implemented** — next PR |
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

- One JSON file (`~/.copilot-token-tracker/search-index.json` for the CLI), written atomically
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

## Extension search UI — designed next (not in this PR)

Goal: a search box in the **Session Log Viewer** and/or a lightweight **Search** section in the
session list, running the same shared `searchIndex()` and deep-linking into the session viewer at
the matching turn.

1. **Index build in the extension host**: reuse the same shared modules with the extension's
   `this.ecosystems` adapters; store the index under `globalStorage` (not the CLI's cache dir) with
   the same atomic-write/versioning. Build lazily on first search, incrementally on the existing
   5-minute refresh (fingerprints come from `statSessionFile()` + `getLastActivity()`).
2. **Log viewer search box**: a filter input above the turn list that runs `searchIndex()` scoped
   to the open session (or across all sessions, with a scope toggle); matches highlight in the
   rendered turn text and clicking a cross-session result opens that session at `turnNumber`.
3. **Session-list search**: a "Search" tab/section listing result rows (session title, editor,
   repo, snippet, score) that deep-link into the viewer.
4. **Empty state**: when the index is absent/empty, show a friendly "search your history" empty
   state with a "Build index" action — never a blank/broken view (JetBrains/VS/desktop/copilot-app
   render the same payloads and must not show an empty search UI).

### Extension checklist when implemented

- New webview strings → `package.nls.json` + `package.nls.zh-cn.json` + `l10n.test.ts` coverage.
- New view/tab → `.github/skills/visual-view-diff/views.config.json` entry, and
  `pnpm run check:contract` + `check:interaction` (+ `visual:diff`) must pass.
- No per-host search logic: the webview sends `{ type: 'searchSessions', query }`, the extension
  host calls the shared `searchIndex()` and posts back hits.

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

- [x] `src/sessionSearchIndex.ts` + tests: incremental indexing, empty/missing data, adapters without turns skipped safely
- [x] `src/sessionSearch.ts` + tests: text + filters → ranked results with snippets; recency + term frequency; no external services
- [x] CLI `query` incl. `--json`, wired like other commands, tests in `cli/src/test/`
- [ ] Extension log-viewer/session-list search with localized strings and webview contract checks — **designed above, next PR**
- [x] Privacy: 100% local; documented in `docs/cli/README.md` and `docs/features/SESSION-SEARCH.md`
- [x] Performance: incremental first build; 100k+ message queries < 1s measured in tests
