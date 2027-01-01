# Efficiency trends — semantic zoom and scoped filters

The **Efficiency** view's trend charts used to show one thing: twelve weekly
points, for everything you did, everywhere. That is a good default and a poor
only-option — when the retry rate jumps in week 9 you cannot see which days did
it, and you cannot tell whether it was your editor or the terminal agent.

This page describes the scope toolbar that answers those two questions, and the
honesty rules that decide which charts are allowed to carry it.

## The toolbar

Above the scoped charts sits one compact toolbar:

| Control | What it does |
|---|---|
| **Time presets** | 30 days, 12 weeks (default), 6 months, 1 year |
| **Resolution** | Auto, Daily, Weekly, Monthly — only the widths the range can honestly carry are offered |
| **Editor** | Narrows to one editor/agent (VS Code, Claude Code, …) |
| **Model vendor** | *Models tab only.* Narrows which models the A/B pickers offer |
| **Drill chip** | While zoomed into the days behind one week or month: the range and a **Back** action |

Every control is a real `<button>` or `<select>` with a label, so the toolbar is
keyboard reachable; a live region under it announces the resulting scope
("Showing Last 12 weeks, weekly buckets, all editors") after each change.

On **Models** the toolbar is split so each control sits beside what it drives.
The editor and vendor filters stay above the head-to-head and the drift chart,
because they narrow both; the time presets, resolution and drill chip move into
the drift section, because the head-to-head never reads them. In harness mode the
Editor filter is hidden, because that mode picks its own two editors.

The whole scope (preset, resolution, editor, vendor, drill stack) is persisted
through the webview state API, so reopening the panel lands you where you left.
A state blob written before this feature existed simply reads as the defaults.

## Selected-period detail

Trends, Combined, Skills and Models share one drill-down. Clicking a chart point
**selects** that bucket; the labelled **Selected period** `<select>` does the
same for keyboard and screen-reader users (a `<canvas>` point is not in the
accessibility tree). On every tab, the picker and its region sit directly above the
chart they select from (on Models, the drift chart), and a chart click scrolls the
region into view. The region is `role="region"` with `aria-live="polite"` and shows:

- the date range, with an *in progress* marker while the bucket is still filling;
- raw sessions, tokens, turns, lines changed and estimated cost;
- each ratio for the bucket and for the preceding bucket of the same width, with
  the change spelled out in words ("down 40% (better)") — never colour or an arrow alone;
- a reason beside every unavailable ratio (no sessions, no LOC data, too few edit turns).
  Unavailable is `null` and shown as "—", never zero.

On **Skills** it adds invocations, sessions using a skill, the tracked-session
denominator and the share change in points. On **Models** it shows each selected
model's profile for the bucket, hides ratios below the session-equivalent floor, and
keeps the task-mix, mixed-model (session signals split by token share) and
observational caveats. "Show the days in this period" is the explicit way to drill
into days; a click alone no longer rewrites the range. The selection is paired with
its resolution, so a key from one bucket width never selects a different bucket at
another. The payload is built in `src/efficiencyBucketDetail.ts` from the series the
charts already draw, so the detail can never disagree with its point; it carries
codes, and the webview resolves the prose through localization.

Contextual navigation: Month vs Month cards that have a weekly trend (tokens, turns,
active minutes, retry and apply rate) get a **View trend** button that focuses that
chart; Cost Attribution model-mix rows get **View in Models**, which opens the
concrete model's drift chart. Neither filters the card's own population.

The 6-month and 1-year presets cover the issue's 26- and 52-week horizons, so no
separate week-count presets exist.

## Ranges, buckets and partial periods

`resolveEfficiencyRange` snaps each preset's start to the boundary it will be
read at — Monday for the 12-week window, the first of the month for the 6-month
and 1-year windows. Buckets then snap *outward* to their natural boundary, and
only the trailing bucket is clipped, to today:

- Every bucket except the last covers a whole day, week or month.
- The current (partial) period is deliberately kept, not dropped — you want to
  see the week you are in, as long as you know it is partial. The Trends intro
  says so in words; on every scoped chart the drill-down chip and the range
  label carry the exact end date, which is today.
- That sentence is only shown while the range still reaches today
  (`ScopedData.includesToday`, from `efficiencyTodayKey()`). A drilled-into past
  week or month ends before today and has no partial bucket, so claiming one
  would send the reader looking for data that was never missing.

`Auto` resolution follows the span: ≤ 31 days → daily, ≤ 200 days → weekly,
otherwise monthly. An explicit choice the range cannot carry (daily over a year,
monthly over a month) falls back to auto rather than rendering 365 noisy points.

Drilling into a weekly or monthly point pushes that bucket's day range onto a
bounded stack and switches to daily; **Back** pops one level, restoring both
the preceding range *and* the resolution that was selected before that level
was entered, so an explicit Weekly or Monthly choice survives a round trip.
Picking a different preset abandons the drill-down rather than nesting inside
it.

A filter value that no longer exists in the data — an editor that has aged out
of the window, a vendor you no longer use — stays visible in its dropdown
labelled as having no data, rather than letting the control read "All editors"
while the charts are still filtered to the missing value.

## How a bucket's numbers are attributed

Two different attribution rules meet in one chart, and the difference matters:

- **Volume metrics** (tokens, sessions, interactions, lines changed, cost) come
  from the daily aggregates. A session spanning three days contributes to all
  three.
- **Session-derived behaviour** (active minutes, edit turns, retries, applies,
  code blocks, skill invocations) is attributed *entirely to the bucket
  containing the session's last activity day*. These describe a whole session
  and cannot be truthfully split across days — the same convention the
  lines-of-code attribution has always used.

At weekly resolution this is invisible; at daily resolution a long session's
retries all land on its final day. That is the honest option: the alternative
is inventing a per-day split of a number that was never measured per day.

## Lines changed: not measured is not zero

Lines changed come from session logs that record edit tools: Copilot CLI
(`events.jsonl`), VS Code Copilot Chat, Claude Code and Claude Desktop (`Edit`,
`Write`, `MultiEdit`, `NotebookEdit`), Mistral Vibe (`search_replace`,
`write_file`), OpenCode and Kilo (`edit`, `write`). Only successful tool calls
count and only line counts are stored, never the edited text. An adapter that
cannot detect edits leaves the value absent (`null` in the payloads): it is
*not measured*, which is different from a measured 0.

- Daily and bucket `loc` are `null` when no editor in the slice measured lines;
  they are never summed as 0.
- *Cost per 1K lines* and *Lines changed per dollar* use the cost of the editors
  that measured lines only (`locCost`), so numerator and denominator cover the
  same sessions. The cards say which editors are covered ("Based on … only; not
  measured for …") and show "Not measured" when none are.
- `EfficiencyViewData.locScope` lists the measuring and non-measuring editors.

Ratio denominators keep their sample floors regardless of bucket width — a
bucket with fewer than five edit turns reports **no** retry rate, not a noisy
one. Nulls render as gaps, never as zeros.

### The two data windows

The payload carries two different horizons, and the toolbar says so when they
disagree:

| Data | Horizon | Why |
|---|---|---|
| Daily volume aggregates | 365 days | Cheap: five numbers per day, plus the same five per editor |
| Session-derived behaviour | 12 weeks | Requires walking every session file in the window |

Selecting a 6-month or 1-year range therefore shows volume across the whole
range and behavioural gaps before the session window. The toolbar states this
explicitly rather than letting the gaps read as "you had no retries".

## Which charts get filters, and why not the rest

The filter policy is deliberately uneven. A filter that a chart's maths cannot
support is worse than no filter, because it produces a confident wrong number.

| Tab | Filters | Rationale |
|---|---|---|
| **Trends** | Time/resolution, Editor | Editor is meaningful for every workflow ratio. No vendor/model filter: blended ratios confound task mix with the provider-versus-Copilot cost basis |
| **Combined** | Time/resolution, Editor | Lets output validate shorter/cheaper sessions within one environment |
| **Models** | Time/resolution, Model A/B, model vendor, Editor | Vendor narrows the eligible models without silently aggregating unlike ones; editor conditions the comparison on an environment |
| **Skills** | Time/resolution, Editor | Skills are invoked in a particular agent/editor. Model vendor is not a reliable causal dimension here |
| **Cost Attribution** | Time pair only | Its purpose is to explain a *whole population's* model-mix cost change. A mixed-model session appears in several categorical groups at once, which would double-count the volume term |
| **Month vs Month** | Existing adjacent calendar periods | Its detailed metrics are global; a filter could not produce exact duration/retry/apply values |
| **Value** | None (global 30-day context) | PR outcomes are not currently attributable to a session, editor or model |
| **Vendors** | Its own period and vendor pickers | It spans every vendor and surface at once, over the 12-week session window |

## Vendor is not the biller

The Models tab's vendor filter uses `getModelBillingProvider()` — **the model's
own provider**. It is not `getBillingGroup(editor, model)`, which answers a
different question: who charges you. A Claude model used through GitHub Copilot
is an *Anthropic* model on a *GitHub Copilot* bill. Conflating the two would
silently change which models the filter hides, so `getBillingGroup()` stays
reserved for the actual-biller views (the Chart view's billing breakdown).

One case blurs the distinction, and the filter does not pretend otherwise: a
**BYOK custom endpoint** is labelled with the provider group the user
configured for it (e.g. `Mistral (Custom)`), because that endpoint both serves
and bills the call. The filter shows that label verbatim rather than guessing
at the model behind the endpoint.

The **Vendors** tab is the other question, and uses `getBillingGroup()`: it is
an actual-biller view, and says so in its intro. See the next section.

## Vendors tab: what the spend at each vendor went into

One table per vendor, then the same figures per **repo group** and per
**surface** (editor or CLI), each kept together per vendor. Columns: sessions,
estimated cost and its share, lines changed, cost per 1K lines, and the task
mix (the session task categories, by share of sessions). The per-vendor table
adds "Where it went": the repo groups by share of that vendor's cost.

**Repo groups** are the user's own classification of repositories ("work",
"open source", a client). They come from `~/.ai-fluency/repo-groups.json`, the
same file and rules the CLI's `cost-by-repo` command reads
(`{ "groups": [ { "name": "work", "remotePrefix": "github.com/myorg/" } ] }`,
first match wins). A repository no rule matches is its own group; without the
file every repository is, and the tab says how to add one. A file that does not
parse is logged and ignored rather than breaking the view. Repositories are
resolved with the shared workspace grouping, so worktrees and clones of one
repository count once; a session that named no workspace and no remote lands in
`Unknown`.

Attribution, all in `src/vendorOverview.ts`:

- Cost and tokens are exact per vendor. A session that used models billed by two
  vendors adds to both.
- The session itself (its count, lines and task category) goes to the vendor
  that billed most of its tokens, so nothing is counted twice.
- Lines follow the "not measured is not zero" rule above: a row whose surfaces
  record no lines shows **Not measured**, a measured zero shows **No lines
  changed**, and cost per 1K lines divides only the cost of the sessions that
  measured lines.
- A session counts on the day of its last activity.

Pull requests per vendor are not shown yet: the PR counts the Value tab uses are
per repository, not per session.

## Editor scoping and what it excludes

Editor scoping is exact, not estimated:

- Daily volume carries a per-editor slice (`byEditor`) whose parts sum back to
  the day totals; the unfiltered series still reads the day totals verbatim, so
  turning the filter off reproduces the original numbers rather than
  re-deriving them.
- Per-model counters are written per editor from the same sessions, so merging
  every editor row of a day reproduces the unsplit day exactly. The day's
  task-category tokens are apportioned by each editor's share of the day's model
  tokens, so the shares sum back to 1 and the unfiltered task mix is unchanged.
- Sessions whose editor could not be determined are counted in the unfiltered
  totals and **excluded** from every editor scope. The toolbar says so while a
  filter is active, rather than folding them into whichever editor is selected.

## Payload and performance

No filter interaction re-reads a session log. The extension ships compact
numeric aggregates once — up to 365 days of per-day volume (with the per-editor
split), the per-session behavioural counters over the session window, and the
per-(day, editor) model slices — and the webview recomputes every scoped series
from them client-side. The payload carries numbers and skill names only: never
session prompts, file paths or titles. The one exception is `vendorOverview`,
which carries repository and repo-group names (never paths) for the Vendors
tab; like the rest of the payload it is rendered locally and never uploaded.

Chart.js instances are destroyed on every redraw (`destroyCharts()` at the top
of `render()`), so changing scope repeatedly does not leak canvases.

## Where the code lives

| Concern | Location |
|---|---|
| Ranges, resolutions, buckets | `src/efficiencyBuckets.ts` |
| Bucketed series, editor helpers | `src/efficiencyAnalysis.ts` |
| Model and harness comparison, model vendor filter | `src/modelComparison.ts` |
| Scope state, persistence, drill navigation | `vscode-extension/src/webview/efficiency/viewState.ts` |
| Toolbar rendering, chart wiring | `vscode-extension/src/webview/efficiency/main.ts` |
| Per-editor daily aggregation, payload assembly | `vscode-extension/src/extension.ts` |
| Model vendor grouping | `src/chartDataBuilder.ts` (`getModelBillingProvider`) |
| Vendors tab: payload types and view-side rollup | `src/vendorOverview.ts` |
| Vendors tab: per-session folding, repo-group rules file | `src/vendorOverviewBuilder.ts`, `src/vendorOverviewInputs.ts`, `src/repoGroupRulesFile.ts` |
| Vendors tab: markup | `vscode-extension/src/webview/efficiency/vendorsTab.ts` |

`buildEfficiencyTrends`, `buildSkillUsageTrends` and `buildModelWeeklySeries`
are now thin wrappers over the bucketed builders, so the host-computed default
and the webview's filtered recomputation cannot drift apart.

## Limitations

- Behavioural metrics are unavailable before the 12-week session window, so the
  longer presets show volume-only history.
- Daily resolution concentrates each session's behavioural counters on its last
  active day; read daily retry/apply rates as "sessions that finished that day".
- Editor attribution comes from the session file's location, so a session whose
  editor cannot be identified is invisible to editor-scoped views. Those
  sessions are bucketed under the `Unknown` sentinel, which is deliberately not
  offered as a selectable editor — picking it would contradict the exclusion
  the toolbar promises.
- A filtered slice is a smaller sample. The existing sample floors still apply,
  which means narrow scopes legitimately show more "—" than the global view.
