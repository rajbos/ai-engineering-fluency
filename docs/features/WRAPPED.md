# Wrapped

**Command:** `AI Engineering Fluency: Show Wrapped (Your Year in Review)` (`aiEngineeringFluency.showWrapped`), also the **Wrapped** button in the navigation row of every view in December and January. The command works all year.

A year-in-review of how you built with AI, told as a short story of animated slides over a 3D
scene. Everything is computed on this machine from the session logs the extension already
reads, and nothing is uploaded. You share it as an image, video or PDF (see [Sharing](#sharing)).

## Periods

| Period | Covers |
|---|---|
| Year | In December, the running calendar year up to today. From January 1 through November 30, the year that ended last, in full: all of 2026 until December 1, 2027. |
| Last 90 days | 90 calendar dates including today |
| Last 30 days | 30 calendar dates including today |

The view opens on the longest period that has any activity. How far back the year reaches
depends on how long your tools keep their session logs: usage of a session whose file is gone
is still counted (see the retained usage history, issue #2728), but only from the moment the
extension first saw it.

## The first time it opens

Wrapped analyses every session file that was active in the period, not only the ones other views
already looked at (the Chart and Usage views read about the last two months). Sessions it has not
analysed before are parsed on the spot and remembered, so the first open of a year of history can
take a few minutes and shows how far it is ("Analyzing your sessions: 1,200 of 7,000"). Later
opens, and the Refresh button, only look at what changed. Closing the panel stops the analysis;
what was done is kept.

The session count is sessions, not files: a sub-agent transcript adds its tokens to its parent's
session and is not counted again, so a folder of 7,000 log files shows fewer sessions.

## The slides

A slide is left out when the period has nothing to say for it.

| Slide | Shows |
|---|---|
| Intro | The period |
| The scale of it | Tokens, sessions, prompts, active days, and the token total as novels (120,000 tokens each, about 90,000 words) |
| Every day, one tower | The busiest day, the longest streak of consecutive active days and the busiest weekday. The scene shows one tower per day, seven days to a column. |
| Top model families | The five model families with the most tokens and their share, versions dropped (`claude-opus-4.5` and `claude-opus-4.6` both count as Claude Opus). Below them, what stood out: **On the rise**, the family whose share grew most in the closing stretch (the last 90 days of the year, 30 of the 90-day period, 10 of the 30-day one; at least 5% of that stretch and 5 points up), and **Side quest**, a family under 5% of the period used on at most 14 days, with its sessions and days. The scene shows the families as planets sized by share. |
| Top tools | The five most-called tools, total tool calls, and the MCP servers used most |
| Where the work happened | Editors, repositories and file types, with lines added and removed |
| Your rhythm | The hour most sessions start in (local time) and what that makes you: early bird (5-9), daylight builder (9-18), evening shipper (18-22) or night owl. The scene shows a 24-hour ring. |
| Your style | A usage archetype, with the figures behind it |
| Moments | Corrections, longest focused session, biggest session, sub-agent hand-offs, prompt-cache share and estimated spend |
| How you changed | The first month against the latest: tokens per active day, share of prompts in agent modes, tool calls per session. Needs two months with at least three active days each. |
| Fluency over time | Year period only. A radar of the six fluency categories that moves from quarter to quarter, the category that gained the most stages, and the overall stage per quarter. See [Fluency per quarter](#fluency-per-quarter) |
| Month by month | Tokens per month as labelled bars, the biggest month, and the way into **How this was counted**. Needs two months with activity |
| What to do differently | Up to three slides, one per thing the period suggests changing: what happened, the figures behind it, one thing to try, and (when the last 30 days show it too) a button that opens the dashboard where you can look into it. See [What to do differently](#what-to-do-differently) |
| That's a wrap | A summary card you can save as a PNG, the whole story as a video, and a one-paragraph text summary to copy |

## Checking the numbers

**How this was counted** (on the month slide and the last slide) opens a panel that makes the totals
checkable:

- **Month by month:** tokens, sessions and active days per month of the period on screen. They are
  counted day by day the same way as the Chart view, so each month should match the Chart's Month
  view. **Open in Chart, by month** opens the Chart on Month and All time to compare (an open Chart
  is reopened on those toggles).
- **Session files per editor:** files found, analysed, last written before the period (not opened:
  they cannot hold activity in it), too large for the parser (skipped by every view), unreadable,
  and the date of the oldest log on disk. An editor whose oldest log is recent has deleted older
  ones, which is the usual reason a month looks smaller than remembered.
- **Logs that are gone:** sessions and tokens kept from files the extension saw before they were
  deleted.

The Details view's **Projected Year** is not a total: it scales the last 30 days up to a full year,
so it will not match these numbers.

## Leaving and coming back

Switching to another tab and back, or closing Wrapped and reopening it within 30 minutes, continues
on the slide you were on, paused, with the review already built. **Refresh** rebuilds it.

## Where the numbers come from

- **Tokens, models, editors, repositories, lines of code:** the same per-day aggregation the
  Chart view uses, so a Wrapped total matches the Chart for the same days. A session that spans
  several days counts once; a sub-agent transcript adds its tokens to the total but is not a
  session of its own.
- **Tools, style, moments, rhythm:** each session's usage analysis, attributed to the session's
  last active day. These cover only sessions whose log file is still on disk; the Moments slide
  says how many that is.
- **Estimated spend** uses provider API rates from `src/modelPricing.json`, not your Copilot
  plan. Prompt-cache reads are billed at about a tenth of the normal input rate, so a cache-heavy
  year costs far less than its token count suggests. A model with no price entry counts as free;
  when it is 1% or more of your tokens the slide says how much. **Longest focused session** is active time (requests and tool runs), not wall-clock
  time, so a session left open overnight does not win.

### Style archetypes

The archetype is the highest-scoring pattern below, or **The Pair Programmer** when none
reaches 0.4. Scores are shares between 0 and 1.

| Archetype | Score |
|---|---|
| The Delegator | 0.8 × share of prompts run with autonomy granted, plus 0.4 × sub-agent calls per session (capped at 1) |
| The Toolsmith | 2 × MCP share of all tool calls, plus custom-agent prompts and skill calls per prompt |
| The Context Curator | Explicit context references (`#file`, `#selection`, `@workspace`, ...) per prompt |
| The Terminal Native | 0.75 × share of prompts in CLI agents run in a terminal |
| The Conversationalist | 0.75 × share of prompts in ask mode |

**Prompts in agent modes**, on this slide and on How you changed, are prompts in agent, plan or
custom-agent mode, in a CLI agent in a terminal, and in the agents that run outside one: the
Copilot app, Claude Desktop and Claude Code inside an IDE. Shares are over those plus the
ask-mode prompts. The last three are not terminal prompts, so they lower the score for The
Conversationalist without adding to The Terminal Native.

These describe how you use the tools. They are not a proficiency judgment; the
[Fluency Score](../FLUENCY-LEVELS.md) is the place for that.

### Fluency per quarter

The [Fluency Score](../FLUENCY-LEVELS.md) is calibrated for 30 days of activity, so a quarter is
not scored over its 90 days (count thresholds would be three times easier to reach). Each
quarter shows the score as it stood at its end: the same scoring over the 30 days up to the
quarter's last day, or up to today for the quarter still running.

- A quarter needs at least 5 analysed sessions in that window, otherwise it is left out. With
  one scored quarter the slide shows that stage; the growth story needs two.
- **Biggest growth** is the category that gained the most stages between the first and the
  latest scored quarter. On a tie the first category in the list wins. When no category gained
  a stage the slide says so.
- Two inputs of the live Fluency Score view describe today and cannot be known for the past:
  the scan of customization files in your repositories, and your Copilot plan's MCP setting.
  Neither is used here, for any quarter, so the quarters stay comparable. The latest quarter
  can therefore differ from the Fluency Score view, mostly in Customization and Context
  engineering.
- Only sessions whose log is still on disk can be scored, so early quarters disappear once a
  tool has cleaned up its old logs.

### What to do differently

The closing slides name the few things your sessions suggest doing differently. Each one is a
pattern the session logs record as it happened, not a judgment of your work. A takeaway needs a
minimum of evidence before it applies, the three strongest are shown, and a period where nothing
stands out gets none. The same rules are used for the year, the last 90 days and the last 30
days. Like the tool, style and moment figures, a takeaway reads whole sessions, each attributed
to the period of its last active day, and only sessions whose log file is still on disk: a
session whose log is gone cannot show a pattern, so it is not among the sessions a share is
taken of either.

| Takeaway | Applies when | The button opens |
|---|---|---|
| Sessions that went cold | The prompt cache expired at least 5 times between two requests of a session, re-sending at least 1M tokens. The logs record the gap, not its reason: a break of yours, or a tool or sub-agent that ran longer than the cache lasts. The slide shows what writing those tokens again cost over reading them from the cache, at API list prices. A turn that wrote to both the five-minute and the one-hour cache is priced by its split; where a log does not record the split, the cheaper rate is used, so the figure never overstates. Recorded by Claude Code and Claude Desktop | Efficiency › Prompt Cache |
| Corrections you keep giving | You corrected the AI at least 5 times. A repository is named when 30% or more of the corrections happened in it | Usage Analysis › Corrections |
| Requests you keep typing | At least 6 sessions opened with a request you made three times or more in the period. A request counts as coming back on a rhythm by the days its sessions started, not the days they were last picked up. Runs of a Claude Code scheduled task or a GitHub Copilot automation are left out: those are already automated | Usage Analysis › Skill Suggestions |
| Edits that took a second pass | At least 30 turns in which the AI edited a file, of which 25% or more went back to a file it had just changed (a retry or a self-correction). Two model families are compared when each has 50 edit turns and 5% of all of them, and their one-shot rates are 15 points or more apart | Usage Analysis › Local Model Leaderboard |
| A tool that keeps failing | A tool with at least 30 recorded outcomes failed 15% of the time or more; of those, the one with the most failed calls. Recorded by Copilot CLI, JetBrains and Claude Code | Usage Analysis › Tool execution reliability |
| Mostly asking, rarely delegating | At least 30 prompts with a recorded mode, under 15% of them in an agent mode (agent, plan, custom agent, or a CLI or desktop agent). Ask prompts count only where the editor records the mode per request (VS Code, JetBrains and Eclipse): Visual Studio, Continue and Claude Desktop Cowork log every prompt as ask for want of a mode, which says nothing about how you worked | Usage Analysis › Interaction Modes |

The order is by a score from 0 to 1: a fixed weight per takeaway (in the order of the table, 1.0,
0.9, 0.8, 0.7, 0.6 and, for ask mode, 0.75) times how far the period is past the point where the
pattern matters most (5% of what the same sessions cost for the cache, 15% of sessions for
corrections, 20% of sessions for repeated requests, half of the edit turns, 40% of a tool's calls).

The takeaways are worked out after the rest of the review, in slices of a few milliseconds, so
clustering a year of prompts does not hold up VS Code while it runs.

The dashboards show your recent sessions (mostly the last 30 days), so their numbers are not
the period's numbers: they are where you act on the pattern, not where you check the slide.
Some of them hide the tab or section when they have nothing to show. A slide therefore has its
button only when the last 30 days show the same pattern; otherwise it says that the dashboard
has nothing like it to show.

These slides are for you. They are **left out of the saved image, the video and the copied
summary**, also because a takeaway can name a repository or a tool.

## Sharing

Four ways, all from the last slide:

- **Save image** writes the summary card (1080 × 1350 PNG) to a file you choose.
- **Save video** renders the story to a silent 1920 × 1080 MP4 and asks where to save it. It is
  made for sharing, so **repository, skill and MCP server names are left out**, and so are the
  "What to do differently" slides; the counts stay, and so does the estimated spend. Just before the closing summary card, a short shot shows the
  extension's logo and where to get your own (github.com/rajbos/ai-engineering-fluency). Keep
  the tab open while it renders, and press the button again to cancel.
- **Save PDF** writes the same story as the video to a PDF: one widescreen page per slide, with the
  logo page and the summary card at the end, and the same names and slides left out. LinkedIn shows
  a PDF added to a post as a document as pages to swipe through. The pages are pictures, so their
  text cannot be selected.
- **Copy summary** puts a short text version on the clipboard.

The summary card is the image you see on the slide, so check it shows what you want to share.

### Feedback

**Report an issue or wish** on the last slide asks whether something is wrong or you have a wish, and
opens the matching new-issue form on GitHub. Only the title is filled in: nothing from your review
is included, and nothing is sent until you submit the form.

## Controls

- Arrow keys, Page Up/Down, Home, End and the keyboard's media next/previous keys move between
  slides; so do the arrows at the edges and the progress segments at the top. On a touch screen,
  swipe left for the next slide and right for the previous one.
- Space (or the media play/pause key) pauses and resumes autoplay.
- Slides advance by themselves; denser slides stay up longer (8 seconds for a simple one, up to
  18 for the grid of figures). The pause button, or Space, stops that. The last slide's segment fills
  too, then the story stops; play starts it again from the intro.

## Motion, themes and fallbacks

- With **reduced motion** enabled in the operating system there is no autoplay, no slide
  transition and no moving scene: each slide shows its final state over a still frame.
- The stage is dark in every theme, because the scene and the saved image are designed against
  one backdrop. High-contrast themes drop the colour glows and outline every control.
- Without WebGL (some remote desktops and virtual machines) the slides are shown over a plain
  gradient backdrop.
- The scene stops rendering while the panel is hidden.

## Where it is available

The VS Code extension only. The payload builders (`src/wrappedBuilder.ts`,
`src/wrappedFluency.ts`, `src/wrappedTakeaways.ts`) are shared and editor-neutral, so the CLI, desktop app and other hosts can adopt the view later.
