# Wrapped

**Command:** `AI Engineering Fluency: Show Wrapped (Your Year in Review)` (`aiEngineeringFluency.showWrapped`), also the **Wrapped** button in the navigation row of every view

A year-in-review of how you built with AI, told as a short story of animated slides over a 3D
scene. Everything is computed on this machine from the session logs the extension already
reads. Nothing is uploaded unless you publish a link yourself (see [Sharing](#sharing)).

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
| Top models | The five models with the most tokens and their share. The scene shows them as planets sized by share. |
| Top tools | The five most-called tools, total tool calls, and the MCP servers used most |
| Where the work happened | Editors, repositories and file types, with lines added and removed |
| Your rhythm | The hour most sessions start in (local time) and what that makes you: early bird (5-9), daylight builder (9-18), evening shipper (18-22) or night owl. The scene shows a 24-hour ring. |
| Your style | A usage archetype, with the figures behind it |
| Moments | Corrections, longest focused session, biggest session, sub-agent hand-offs, prompt-cache share and estimated spend |
| How you changed | The first month against the latest: tokens per active day, share of prompts in agent modes, tool calls per session. Needs two months with at least three active days each. |
| Fluency over time | Year period only. A radar of the six fluency categories that moves from quarter to quarter, the category that gained the most stages, and the overall stage per quarter. See [Fluency per quarter](#fluency-per-quarter) |
| Month by month | Tokens per month as labelled bars, the biggest month, and the way into **How this was counted**. Needs two months with activity |
| That's a wrap | A summary card you can save as a PNG, the whole story as a video, a one-paragraph text summary to copy, and a link you can publish |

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
| The Terminal Native | 0.75 × share of prompts in CLI agents |
| The Conversationalist | 0.75 × share of prompts in ask mode |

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

## Sharing

Four ways, all from the last slide:

- **Save image** writes the summary card (1080 × 1350 PNG) to a file you choose.
- **Save video** renders the story to a silent 1920 × 1080 MP4 and asks where to save it. It is
  made for sharing, so **repository, skill and MCP server names are left out**; the counts stay,
  and so does the estimated spend. Keep the tab open while it renders, and press the button again
  to cancel.
- **Copy summary** puts a short text version on the clipboard.
- **Share a link** publishes the review to your team server and copies a link anyone can open
  without signing in. The page replays a short version of the story and unfurls with the
  summary card in chat and social apps.

Share a link needs the team server enabled in the settings, a GitHub sign-in, and a server
whose operator has set `WRAPPED_SHARING_ENABLED=true`. Before anything is sent, a dialog lists
what the page will show:

| Published | Never published |
|---|---|
| Period, total tokens, sessions, prompts, active days, longest streak, tokens per week | Your name, GitHub login or avatar |
| Your top three models and top three tools, with their shares | Repositories, editors, file types, MCP servers |
| Style and rhythm (the labels, and the busiest hour) | Estimated spend, corrections, session lengths |
| Fluency stage per category per quarter, and the biggest growth | Anything from other periods |
| The summary card image | |

The summary card is the image you see on the slide, so check it shows what you want public.
The published page plays by itself; viewers can also swipe left and right, use the arrow keys,
or tap the progress bars, and Space pauses it.

### Feedback

**Report an issue or wish** on the last slide asks whether something is wrong or you have a wish, and
opens the matching new-issue form on GitHub. Only the title is filled in: nothing from your review
is included, and nothing is sent until you submit the form.

### How long a shared link lasts

- **A year by default.** A link stays reachable for 365 days after you publish it. The server
  operator can set a different lifetime (see
  [Published Wrapped links](../../sharing-server/README.md#published-wrapped-links)), so ask
  them if you need to know. After that the link answers "Not found", exactly like a link that
  never existed.
- **One link per period.** You have one link per period on each server: one for each calendar
  year, one for the last 90 days and one for the last 30 days. Publishing the same period again
  (for example from another computer) replaces what the page shows, **keeps the same URL**,
  and starts the lifetime again from that day. On the computer you published from, the summary slide shows **Copy link** and **Stop sharing**
  instead of **Share a link**, so there you refresh a link by stopping and sharing again, which
  gives a new URL.
- **After it has expired,** sharing that period again gives a new URL; the old one stays dead.
  The extension does not notice that a link expired, so **Copy link** can still copy it. Press
  **Stop sharing** to clear it, then share again.

### Stop sharing

**Stop sharing** on the summary slide deletes the review from the server straight away: the
page, its summary image and the stored numbers. The link then answers "Not found" and cannot
be brought back; sharing again gives a new URL.

Two things to know:

- **Copies seen in the last few minutes can linger.** The page and image are sent with a
  5-minute cache lifetime so that a link posted in a busy chat loads fast and does not swamp
  the server. That cache only speeds up loading: it never keeps a link alive for more than
  a few minutes past Stop sharing or its expiry. A browser, a company proxy or a
  CDN that fetched the page within the last 5 minutes may keep showing its copy until that
  time runs out. Chat and social apps that already unfurled the link may keep their own
  preview of the summary image for longer; that is outside the server's control.
- **The extension remembers a published link on this machine only.** To stop sharing a review
  you published from another computer, press **Stop sharing** there, or call
  `GET /api/wrapped-shares` and `DELETE /api/wrapped-shares/<id>` on the server with your
  sign-in token (see the [server API](../../sharing-server/README.md#other-endpoints)).

If the operator turns Wrapped sharing off, every link answers "Not found" while it is off
(see [Published Wrapped links](../../sharing-server/README.md#published-wrapped-links)).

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
`src/wrappedFluency.ts`, `src/wrappedShare.ts`) are shared and editor-neutral, so the CLI, desktop app and other hosts can adopt the view later.
