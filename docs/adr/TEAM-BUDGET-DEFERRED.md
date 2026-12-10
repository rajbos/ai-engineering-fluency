# Team budget on the sharing server is deferred — GitHub already owns the ceiling

> **Status:** Superseded — the deferral below was reversed on `vibe/team-budget-digest`: an **advisory** team budget is now implemented (spec §3), because the weekly digest webhook (spec §4, one of this ADR's own revisit triggers) landed together with it and teams want budget proximity in the digest. The enforcement argument still stands: GitHub's native Copilot spend budgets remain the only enforced ceiling; the server budget is observability, never a cap. · **Decided/added:** 2026-11-30 · **Superseded:** 2026-12-09 · **Context:** issue #2804, spec `docs/specs/budgets-alerts.md` §3, local slice shipped in PR #2839

## Context

Issue #2804 proposed a **team budget** on the self-hosted sharing server: an admin sets a
monthly team cap (tokens or USD), the dashboard shows team spend vs the cap, and admins
get a per-member "who is near the cap" view (admin-only, per the data-separation contract
in `sharing-server/AGENTS.md`). The local per-user half of the issue shipped in PR #2839
(`src/budgets.ts`, CLI `budget` command, extension `budget.*` settings + status bar).

## Decision

**Do not build a team budget/quota ceiling into the sharing server at this time.**

GitHub already provides spend budgets and usage limits for GitHub Copilot natively
(org- and account-level budgets in GitHub's Copilot settings), and that is the
authoritative ceiling for Copilot spend — it is where enforcement and billing actually
happen. A second, self-hosted ceiling would duplicate that concept, could disagree with
GitHub's numbers (different pricing snapshots, different aggregation windows), and would
give admins two places to look that say different things. The sharing server stays a
**read-only observability surface**: it shows what the team spent, not a cap of its own.

## What this means concretely

- No `team_budgets` table, no `PUT /api/team/budget`, no admin per-member proximity route,
  no dashboard budget card on the sharing server. §3 of
  `docs/specs/budgets-alerts.md` is parked as design-only, marked deferred by this ADR.
  *(Superseded 2026-12-09: all four now exist as an advisory-only feature on
  `vibe/team-budget-digest` — the server shows spend vs budget but never enforces it.)*
- The team dashboard keeps showing team spend aggregates (already in the team projection);
  admins who need a ceiling configure it in GitHub, where it is enforced.
- Local per-user budgets and burn-rate alerts (PR #2839) are unaffected — they are
  personal early-warning, complementing GitHub's enforced budget rather than duplicating it.
- The weekly digest webhook (spec §4), if implemented later, can *reference* GitHub's
  budget state (or the local budget) but should not introduce a server-side cap.

## Consequences

- Positive: no schema migration, no new admin routes, no risk of the server's ceiling
  disagreeing with GitHub's enforced one; the data-separation contract is untouched.
- Negative: orgs whose AI spend is **not** billed through GitHub (BYOK keys, direct
  provider APIs) have no ceiling anywhere in this suite — the server shows their spend
  but cannot cap it. That is accepted for now.
- The cost figures the server shows remain estimates from `src/modelPricing.json` and are
  labeled as such, same as the local views.

## Revisit when

- GitHub's native budgets don't cover the org's setup (non-Copilot providers billed
  outside GitHub become a large share of spend), **or**
- a concrete team asks for a server-side cap and accepts it as advisory-only (never
  enforcement), **or**
- the weekly digest webhook lands and teams want the digest to include budget proximity.

Until then, the design in `docs/specs/budgets-alerts.md` §3 remains the reference if this
is ever picked up.
