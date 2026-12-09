# Wrapped

**Command:** `AI Engineering Fluency: Show Wrapped (Your Year in Review)` (`aiEngineeringFluency.showWrapped`)

A year-in-review of how you built with AI, told as a short story of animated slides over a 3D
scene. Everything is computed on this machine from the session logs the extension already
reads. Nothing is uploaded; the summary image leaves the machine only if you save it and share
it yourself.

## Periods

| Period | Covers |
|---|---|
| Year | The calendar year, January 1 to today. In January it is the year that just ended, in full. |
| Last 90 days | 90 calendar dates including today |
| Last 30 days | 30 calendar dates including today |

The view opens on the longest period that has any activity. How far back the year reaches
depends on how long your tools keep their session logs: usage of a session whose file is gone
is still counted (see the retained usage history, issue #2728), but only from the moment the
extension first saw it.

## The slides

A slide is left out when the period has nothing to say for it.

| Slide | Shows |
|---|---|
| Intro | The period |
| The scale of it | Tokens, sessions, prompts, active days, and the token total as novels (120,000 tokens each, about 90,000 words) |
| Every day, one tower | The busiest day, the longest streak of consecutive active days and the busiest weekday. The scene shows one tower per day, seven days to a column. |
| Top models | The five models with the most tokens and their share. The scene shows them as planets sized by share. |
| Top tools | The five most-called tools, total tool calls, and the MCP servers used most |
| Where the work happened | Editors, repositories and file types, with lines added and removed |
| Your rhythm | The hour most sessions start in (local time) and what that makes you: early bird (5-9), daylight builder (9-18), evening shipper (18-22) or night owl. The scene shows a 24-hour ring. |
| Your style | A usage archetype, with the figures behind it |
| Moments | Corrections, longest focused session, biggest session, sub-agent hand-offs, prompt-cache share and estimated spend |
| How you changed | The first month against the latest: tokens per active day, share of prompts in agent modes, tool calls per session. Needs two months with at least three active days each. |
| That's a wrap | A summary card you can save as a PNG, and a one-paragraph text summary to copy |

## Where the numbers come from

- **Tokens, models, editors, repositories, lines of code:** the same per-day aggregation the
  Chart view uses, so a Wrapped total matches the Chart for the same days. A session that spans
  several days counts once; a sub-agent transcript adds its tokens to the total but is not a
  session of its own.
- **Tools, style, moments, rhythm:** each session's usage analysis, attributed to the session's
  last active day. These cover only sessions whose log file is still on disk; the Moments slide
  says how many that is.
- **Estimated spend** uses provider API rates from `src/modelPricing.json`, not your Copilot
  plan. **Longest focused session** is active time (requests and tool runs), not wall-clock
  time, so a session left open overnight does not win.

### Style archetypes

The archetype is the highest-scoring pattern below, or **The Pair Programmer** when none
reaches 0.4. Scores are shares between 0 and 1.

| Archetype | Score |
|---|---|
| The Delegator | 0.8 × share of prompts run with autonomy granted, plus 0.4 × sub-agent calls per session (capped at 1) |
| The Toolsmith | 2 × MCP share of all tool calls, plus custom-agent prompts and skill calls per prompt |
| The Context Curator | Explicit context references (`#file`, `#selection`, `@workspace`, ...) per prompt |
| The Terminal Native | 0.75 × share of prompts in CLI agents |
| The Conversationalist | 0.75 × share of prompts in ask mode |

These describe how you use the tools. They are not a proficiency judgment; the
[Fluency Score](../FLUENCY-LEVELS.md) is the place for that.

## Controls

- Arrow keys, Page Up/Down, Home and End move between slides; so do the arrows at the edges and
  the progress segments at the top.
- Slides advance by themselves every 8 seconds; the pause button stops that.
- **Save image** writes the summary card (1080 × 1350 PNG) to a file you choose. **Copy
  summary** puts a short text version on the clipboard.

## Motion, themes and fallbacks

- With **reduced motion** enabled in the operating system there is no autoplay, no slide
  transition and no moving scene: each slide shows its final state over a still frame.
- The stage is dark in every theme, because the scene and the saved image are designed against
  one backdrop. High-contrast themes drop the colour glows and outline every control.
- Without WebGL (some remote desktops and virtual machines) the slides are shown over a plain
  gradient backdrop.
- The scene stops rendering while the panel is hidden.

## Where it is available

The VS Code extension only. The payload builder (`src/wrappedBuilder.ts`) is shared and
editor-neutral, so the CLI, desktop app and other hosts can adopt the view later.
