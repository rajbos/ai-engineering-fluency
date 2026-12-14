# Local API (`serve`)

**Command:** `ai-engineering-fluency serve`

A localhost HTTP API that exposes the CLI's data as JSON, so external tools — Stream Deck
buttons, custom widgets, CI steps, Hammerspoon/Alfred scripts, internal dashboards — can poll
it instead of shelling out to the CLI and parsing output per call. The CLI already ships
integration payload commands (`chart --json`, `usage-analysis --json`, `all --json`) for
machine consumption; `serve` makes the same payloads continuously available from one
long-running, authenticated process.

```bash
ai-engineering-fluency serve
# Local API listening on http://127.0.0.1:4770
# Bearer token (shown once, do not share): 3xKq…
```

The server is plain `node:http` — no new dependencies. Every endpoint is a thin wrapper over
the same shared payload builders the CLI commands use (`src/` modules via
`cli/src/commands/payloads.ts`), so the API can never drift from what `stats --json`,
`usage --json`, `chart --json`, `fluency --json` and `usage-analysis --json` print.

## Security model

The data is sensitive (session titles, repositories, token counts, costs), so:

- **Loopback by default.** The server binds `127.0.0.1`. A non-loopback `--host` (e.g.
  `0.0.0.0`) is **refused** unless `--allow-remote` is also passed, and a warning is printed
  when remote binding is allowed:

  ```bash
  ai-engineering-fluency serve --host 0.0.0.0            # refused, exit code 1
  ai-engineering-fluency serve --host 0.0.0.0 --allow-remote   # starts, warning on stderr
  ```

- **Bearer-token auth on every request.** On start the server generates a random token and
  prints it once (it is never stored), or you set one with `--token` (not printed back). Every request must send
  `Authorization: Bearer <token>`; a missing or wrong token gets `401` with a
  `WWW-Authenticate: Bearer` header. The comparison is constant-time.

  ```bash
  ai-engineering-fluency serve --token my-secret
  curl -H "Authorization: Bearer my-secret" http://127.0.0.1:4770/health
  ```

- **No CORS.** The server never sends `Access-Control-Allow-Origin` (or any
  `Access-Control-Allow-*`) header, so browser pages from other origins cannot read the
  responses. Local tools (curl, scripts, widgets) are unaffected.
- **Read-only over local data.** The only mutating endpoint is `POST /refresh`, which
  re-discovers and re-parses local session files (rate-limited). The server never
  uploads anything anywhere — it makes no network connections at all beyond the listening
  socket.
- Responses are sent with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

## Endpoints

All responses are JSON (`application/json`). Data endpoints wrap the payload in an envelope:

```json
{
  "generatedAt": "2026-10-15T10:30:00.000Z",
  "lastParse": "2026-10-15T10:29:58.000Z",
  "cache": { "enabled": true, "entries": 1204 },
  "data": { }
}
```

- `generatedAt` — when this response was built.
- `lastParse` — when the session files were last (re)parsed. The data's freshness is
  `generatedAt − lastParse`; when it grows stale, call `POST /refresh` and poll again.
- `cache` — state of the CLI's parse cache (`cli-cache.json`): whether it is enabled
  (`--no-cache` disables it) and how many entries it holds.
- `data` — the endpoint's payload, identical in shape to the corresponding CLI `--json`
  command output (see the note on stability below).

| Endpoint | `data` |
|---|---|
| `GET /health` | `{ status, version, lastParse, parseError, generatedAt, endpoints }` — not wrapped; `lastParse` is `null` until the first parse finishes |
| `GET /stats` | `stats --json` payload |
| `GET /usage` | `usage --json` payload (periods with tokens, per-model `modelUsage`, cost, editor usage). Like the CLI's JSON form it always includes the model and cost breakdowns, so `?models` / `?cost` are accepted for parity with the CLI flags and do not change the response |
| `GET /fluency` | `fluency --json` payload (overall stage + per-category scores) |
| `GET /environmental` | `{ periods: { today, month, lastMonth, last30Days: { tokens, co2, waterUsage, treesEquivalent, estimatedCost, … } }, comparisons: { last30Days: { drivingKm, phoneCharges, coffeeCups, ledHours } } }` |
| `GET /work-items` | The Work view's report: `{ lastUpdated, windowDays, items, ungroupedCount }` (see [WORK-ITEMS.md](WORK-ITEMS.md)) |
| `GET /chart` | `chart --json` payload (daily/weekly/monthly series) |
| `GET /usage-analysis` | `usage-analysis --json` payload. Never includes the repeated-tasks report, because it carries prompt text |
| `GET /sessions/recent?limit=N` | `{ sessions: [...], total, limit }` — the most recently active sessions (from the usage analysis's recent-session buckets), newest first. `limit` defaults to 10 and is clamped to 200; an invalid limit gets `400` |
| `GET /events` | Server-Sent Events stream (see below): `hello` on connect, `parse` after each (re-)parse, `session` when a watched session file changes on disk |
| `POST /refresh` | Re-discover and re-parse the local session files, then rebuild the snapshot. Rate-limited (default: at most one re-parse per 5 s): `200 { status: "ok", lastParse }`, `429 { status: "rate-limited", retryAfterMs }` when too soon, `202 { status: "in-progress" }` while a re-parse is already running |

Every data endpoint also accepts **`?fields=`**: a comma-separated list of dot-separated paths
into the payload, so widgets can ask for just what they render — e.g.
`/usage?fields=today.tokens,today.estimatedCost,last30Days.tokens` returns
`{ "data": { "today": { "tokens": …, "estimatedCost": … }, "last30Days": { "tokens": … } } }`.
Numeric segments index arrays (`/sessions/recent?fields=sessions.0.totalTokens,total`). Unknown
paths are ignored (not an error), an empty `?fields=` gets `400`, and the envelope
(`generatedAt`/`lastParse`/`cache`) is always included.

Status codes: `401` unauthorized (missing/wrong token), `404` unknown route, `405` wrong
method (with an `Allow` header), `400` bad request (e.g. invalid `limit`), `413` request body
over 1 KiB (bodies are never used), `429` refresh rate-limited, `500` a payload could not be
built. Error bodies are `{ "error": "…" }`.

**Empty machine:** with no session files found, the endpoints return their usual empty
payloads — `{}` for `/stats`, `/usage` and `/fluency`, a zeroed chart for `/chart`, zeroed
periods for `/environmental`, an empty report for `/work-items` and `/sessions/recent` —
never errors.

## Examples

```bash
TOKEN=…   # the token printed once on start, or your --token value
BASE=http://127.0.0.1:4770

curl -s -H "Authorization: Bearer $TOKEN" $BASE/health | jq .
curl -s -H "Authorization: Bearer $TOKEN" $BASE/usage | jq '.data.today'
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/sessions/recent?limit=5" | jq '.data.sessions[].totalTokens'

# today's token burn, as a one-liner for a status bar
curl -s -H "Authorization: Bearer $TOKEN" $BASE/usage | jq -r '.data.today.tokens'

# ask for a re-parse, then read fresh data
curl -s -X POST -H "Authorization: Bearer $TOKEN" $BASE/refresh
```

### Poller / widget example

A small Node poller that keeps a widget's text up to date (refresh at most every 30 s,
read `/usage` every 10 s):

```js
// widget-poller.mjs — run with: node widget-poller.mjs <token>
const BASE = 'http://127.0.0.1:4770';
const token = process.argv[2];

async function get(path) {
  const res = await fetch(BASE + path, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) throw new Error('unauthorized — check the token');
  if (!res.ok) throw new Error(`${path} -> ${res.status}`);
  return res.json();
}

const fmt = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : String(n);

setInterval(async () => {
  try {
    const usage = await get('/usage');
    const today = usage.data.today;
    console.log(`today: ${fmt(today.tokens)} tokens, $${(today.estimatedCost ?? 0).toFixed(4)} · parsed ${usage.lastParse}`);
  } catch (err) { console.error(err.message); }
}, 10_000);

setInterval(async () => {
  try { await fetch(`${BASE}/refresh`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } }); }
  catch { /* rate-limited (429) is fine — the next tick retries */ }
}, 30_000);
```

Stream Deck / Grafana-style usage: point the button's "open URL"/HTTP action at
`http://127.0.0.1:4770/usage` with the header `Authorization: Bearer <token>`, or run a tiny
poller like the one above and have the widget read the poller's last line. Since no CORS
headers are sent, browser-based dashboards must proxy through a local process (as above)
rather than calling the API from the page directly.

## Live updates: `GET /events` (SSE)

Instead of polling, a widget can hold one Server-Sent Events stream open. The server sends a
`hello` event on connect, then pushes to **every** connected client:

- **`parse`** each time a (re-)parse finishes (startup or `POST /refresh`): `data` is
  `{ lastParse, files, generatedAt }`.
- **`session`** whenever the file watcher sees a known session file change on disk between
  re-parses: `data` is `{ changed, files, checked, lastParse, generatedAt }` (`files` lists up
  to 20 changed paths; `lastParse` is the parse the served data still reflects — call
  `POST /refresh` to pick the changes up). The watcher re-stats the discovered files every
  `--watch-interval` ms (default 10 s, `0` disables); files first discovered later are only
  picked up by a `POST /refresh`.

```
$ curl -sN -H "Authorization: Bearer $TOKEN" $BASE/events
event: hello
data: {"status":"ok","version":"0.8.1","lastParse":"2026-10-15T10:29:58.000Z","watch":{"enabled":true,"intervalMs":10000},"generatedAt":"…"}

: ping                       ← keepalive comment every 25 s

event: session
data: {"changed":1,"files":["/home/me/.claude/projects/…/session.jsonl"],"checked":1204,"lastParse":"2026-10-15T10:29:58.000Z","generatedAt":"…"}

event: parse
data: {"lastParse":"2026-10-15T10:35:01.000Z","files":1204,"generatedAt":"…"}
```

```js
// sse-widget.mjs — refresh the widget's data whenever a parse finishes
const res = await fetch(`${BASE}/events`, { headers: { Authorization: `Bearer ${token}` } });
const reader = res.body.getReader();
let buf = '';
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  buf += new TextDecoder().decode(value);
  let idx;
  while ((idx = buf.indexOf('\n\n')) >= 0) {
    const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
    if (!frame.startsWith('event: parse')) continue;
    const data = JSON.parse(frame.split('\n').find(l => l.startsWith('data: ')).slice(6));
    console.log('parse finished at', data.lastParse, `(${data.files} files) — reloading widget`);
    await loadWidget(); // e.g. GET /usage?fields=today.tokens
  }
}
```

Notes:

- Auth is the same `Authorization: Bearer <token>` header as every other endpoint (missing or
  wrong → `401`). Browser `EventSource` cannot send custom headers — and the server sends no
  CORS headers — so use a local tool that can set headers (`curl -N`, `fetch` as above,
  Hammerspoon/Alfred scripts, Stream Deck plugins that set headers, ...).
- The stream sends a `retry: 3000` hint and a `: ping` keepalive comment every 25 s, so idle
  connections survive proxies; clients reconnect automatically per the SSE spec.
- Events are emitted when a parse finishes and when watched files change; there is no
  per-request chatter. `parse` carries `{ lastParse, files, generatedAt }`; `session` carries
  `{ changed, files, checked, lastParse, generatedAt }`. Until a `POST /refresh`, the data
  endpoints keep serving the last parse.

## Options

| Option | Default | Effect |
|---|---|---|
| `-p, --port <port>` | `4770` | Port to listen on. `0` picks a free (ephemeral) port — handy for tests. |
| `--host <host>` | `127.0.0.1` | Address to bind. Non-loopback requires `--allow-remote` (see above). |
| `--token <token>` | random, printed once | Bearer token required on every request. |
| `--allow-remote` | off | Allow a non-loopback `--host` (warning printed). |
| `--watch-interval <ms>` | `10000` | Re-stat discovered session files every `<ms>` and push `session` events on `GET /events` when one changes (mtime/size). `0` disables the watcher. New files are only discovered by `POST /refresh`. |

Global options apply too: `--no-cache` makes every parse re-read all files (and `/refresh`
re-parses from scratch); `--no-wsl` skips WSL distro scanning on Windows.

## Stability and cross-surface notes

- The payload shapes are the ones the CLI's `--json` commands print. The integration payloads
  (`/chart`, `/usage-analysis`, and the `usage`/`fluency` payloads inside them) mirror the
  extension's webview payloads and **may change between releases** — pin the package version
  if you depend on them. `/stats`, `/environmental` and `/sessions/recent` are the smaller,
  documented shapes.
- The server consumes the shared CLI payloads only; the VS Code / JetBrains / Visual Studio
  extensions, the desktop app and the Copilot app are unaffected. If the extension later wants
  the same endpoint, it can reuse the same modules from `src/`.
- The oh-my-posh segment (`omp-segment/`) can consume `/usage` directly: set
  `AI_ENGINEERING_FLUENCY_API_URL` + `AI_ENGINEERING_FLUENCY_API_TOKEN` and the CLI's `segment`
  command fetches `/usage?fields=today.tokens,month.tokens,last30Days.tokens,lastUpdated,budget`
  from the running server (short timeout, silent fallback to the local path on any error) —
  see [omp-segment/README.md](../../omp-segment/README.md#api-mode-read-from-a-running-serve-instance).
