---
name: validate-app-db-schema
description: Validate that ~/.copilot/data.db has the required schema for session hierarchy (workspace_parent_links, workspaces, sessions tables and columns). Runs an actual today's-data query so schema regressions are caught early. Use when data.db schema changes may have broken hierarchy enrichment, or on a periodic schedule to detect breaking changes.
---

# Validate App DB Schema Skill

Validates that the Copilot app's `~/.copilot/data.db` still exposes the tables and columns that the extension's **session hierarchy** feature depends on.

## Background

The session hierarchy feature reads parent/child workspace relationships from `data.db` — a private Copilot app database that is **not part of any public API**. Its schema can change without notice when the app is updated.

This skill:
1. Checks that the required tables and columns exist
2. Runs an actual data query (today's parent/child links) to confirm reads work end-to-end
3. Reports a clear PASS / FAIL with details so CI or a periodic workflow can surface regressions early

## What We Depend On

| Table | Required columns |
|---|---|
| `workspace_parent_links` | `child_workspace_id`, `parent_workspace_id`, `creator_session_id`, `created_at` |
| `workspaces` | `id`, `session_id`, `name`, `updated_at` |
| `sessions` | `id`, `title`, `created_at`, `updated_at`; optional: `total_nano_aiu`, `total_agent_merge_nano_aiu` (Agent Merge cost, already inside `total_nano_aiu`; read as a breakdown only, never added; not a required column) |
| `persistent_projects` | `session_id` (a Copilot app Project's coordinator session) |
| `persistent_project_assignments` | `coordinator_session_id`, `child_session_id`, `child_workspace_id` |
| `persistent_project_results`, `persistent_project_subscriptions` | `coordinator_session_id`; `owner_session_id`, `enabled` (project hand-offs and watches, optional) |
| `session_automations` | `session_id`, `owner_session_id`, `name`, `prompt`, `interval`, `every_minutes`, `schedule_hour`, `schedule_minute`, `cron_expression`, `last_run_at`, `next_run_at`, `paused_at` (optional) |
| `session_automation_runs` | `automation_id`, `run_json` (latest run's `status`, `startedAt`, `result`; optional) |

The join that the extension uses (simplified):
```sql
SELECT cw.session_id, cw.name, pw.session_id, pw.name
FROM workspace_parent_links l
JOIN workspaces cw ON cw.id = l.child_workspace_id
JOIN workspaces pw ON pw.id = l.parent_workspace_id
WHERE cw.session_id IN (...)
   OR pw.session_id IN (...)
```

Copilot app Projects are read separately (older data.db files lack these tables), linking a
coordinator session to the sessions it assigned work to:
```sql
SELECT COALESCE(a.child_session_id, cw.session_id), COALESCE(cw.name, cs.title),
       a.coordinator_session_id, ps.title
FROM persistent_project_assignments a
JOIN persistent_projects pp ON pp.session_id = a.coordinator_session_id
LEFT JOIN workspaces cw ON cw.id = a.child_workspace_id
LEFT JOIN sessions cs ON cs.id = COALESCE(a.child_session_id, cw.session_id)
LEFT JOIN sessions ps ON ps.id = a.coordinator_session_id
```

## Usage

```bash
# Basic validation — exits 0 on pass, 1 on fail
node .github/skills/validate-app-db-schema/validate-schema.js

# Output as JSON (for automated processing)
node .github/skills/validate-app-db-schema/validate-schema.js --json

# Show help
node .github/skills/validate-app-db-schema/validate-schema.js --help
```

## Integration

Add to a periodic GitHub Actions workflow or run manually after a Copilot app update. Example:

```yaml
- name: Validate data.db schema
  run: node .github/skills/validate-app-db-schema/validate-schema.js --json
```

## Implementation Details

The script reads `data.db` using `sql.js` (pure WASM — no native SQLite binaries required).
It performs three checks:

1. **File exists**: `~/.copilot/data.db` is present
2. **Schema check**: `PRAGMA table_info(table_name)` confirms all required columns exist
3. **Live query**: Runs the actual JOIN query used by the extension against the last 24h of data

## Related Code

- `vscode-extension/src/copilotAppData.ts` — the module that reads data.db at runtime
- `src/types.ts` — `SessionHierarchyNode`, `SessionRelationRef`, `SessionFileDetails`
- `vscode-extension/src/extension.ts` — `enrichSessionHierarchy()` method
