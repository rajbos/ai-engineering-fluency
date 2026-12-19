# Cross-Session Search — `query`

Your agent history as a searchable personal knowledge base: `ai-engineering-fluency query "…"`
searches the **message text of every session** your tools left on disk — across editors, repos and
weeks — and prints the matching sessions newest first, with snippets.

```bash
ai-engineering-fluency query "migration"
ai-engineering-fluency query "auth.py" --editor claudecode --since 30d
ai-engineering-fluency query '"database migration"' --role user --json
```

Full command reference: [docs/cli/README.md](../cli/README.md#query--cross-session-search).
Design spec and the planned in-editor search UI: [docs/specs/session-search.md](../specs/session-search.md).

## How it works

1. **Index**: on the first `query` run, the CLI builds a local inverted index
   (`~/.ai-engineering-fluency/search-index.json`) over each session's messages — session file,
   editor, workspace/repo, timestamp, role, text, model. Only new or changed session files are
   re-indexed on later runs (fingerprinted on modification time and size, or on the session's own
   last-activity time for database-backed editors like OpenCode), so the build is incremental and
   fast after the first pass.
2. **Query**: bare words match whole tokens (any of them); `"quoted phrases"` match verbatim.
   Ranking combines term frequency, term rarity across your history, phrase bonuses and recency.
   Filters: `--editor`, `--repo`, `--since` (`24h`/`30d`/`4w`/ISO date), `--role user|assistant`,
   `--limit`. `--json` prints the same results as JSON for scripting.

To keep the index file bounded, only the **5,000 most recently active sessions** are indexed and
searchable; older sessions drop out automatically as new activity arrives.

## Privacy

- The index and every query are **100% local**. The index is never uploaded and is not part of any
  sharing-server payload — the sync contract (aggregates only) is unchanged.
- The index file contains your session message text, so the cache folder is as sensitive as the
  session logs themselves. Delete both `~/.ai-engineering-fluency/` and the pre-rename `~/.copilot-token-tracker/` (if present) to remove all local caches; deleting only the new folder copies the old caches back on the next run;
  `query --reindex` rebuilds the index from scratch, and `--no-cache` runs without reading or
  writing it.
