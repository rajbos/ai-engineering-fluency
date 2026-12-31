# Marking an insight Done has no visible result: known, not implemented

> **Status:** Known, not implemented · **Decided/added:** 2026-12-31 · **Context:** product owner review of 2026-12-31

## The gap

In Usage Analysis → Coaching → Insights, **Done** makes an insight disappear for good, even if the
pattern behind it continues.

- `resolveStatus` in `src/insightsEngine.ts` treats `done` as a final state, just like `dismissed`.
- Both insight lists in `vscode-extension/src/webview/usage/main.ts` (`buildInsightsTabPanelHtml` and
  `refreshInsightsPanel`) leave out `done` insights. The "✓ Done" label that `buildInsightCardHtml` can
  draw therefore never appears.
- To the user, Done and Dismiss do the same thing. The only general way back is the **Reset Insights
  Dismissals** command, which resets every insight.

So the product gives advice, but never shows whether following it changed anything.

## Decision

**Leave it as it is for now.** No user has asked for this, and we don't know how often people click
Done.

## If it is picked up

1. **Show Done insights** in a collapsed "Done" list, so the button has a visible result. This needs no
   new stored field: `lastSurfacedAt` is already set when Done is clicked.
2. **Optional pilot** on 3 to 5 clearly measurable insights, showing "no longer seen", "still seen" or
   "not enough data" inside that list.

Points to respect in step 2:

- Wait at least 30 days before judging. Many insight conditions look at the last 30 days, so an earlier
  check mostly measures the time before the change.
- Don't call an insight "resolved" because its condition cleared. It can also clear because the user was
  on holiday; that case is "not enough data".
- Don't reopen insights automatically. That turns advice into nagging.
- The desktop app drops insight state fields it does not know (`desktop/src/hostState.ts`), so a new
  field has to be added there too.

The simpler alternative is to remove Done and keep only Dismiss and Snooze.

## Revisit when

- a user asks what Done does, or asks for a Done insight back, **or**
- the Insights tab is being reworked anyway.
