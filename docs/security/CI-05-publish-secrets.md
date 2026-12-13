# CI-05: publish token and environment protection review

Check CI-05 from the [security testing plan](../SECURITY-TESTING.md): can a publish token
reach a job that runs code someone other than the maintainer controls?

Reviewed against every workflow in `.github/workflows/` and the repository's secret and
environment **names** (no values) on 2026-12-13. Re-run this review when a workflow gains a
`secrets.*` reference, a publish target, or a new trigger.

## Threat

A long-lived publish token stored as a **repository** secret is readable by every workflow on
every branch of this repository. Anyone who can push a branch (a collaborator, a coding agent
working under a collaborator's credentials, or a compromised account) can add a workflow on
that branch, trigger it with `push` or `workflow_dispatch`, and print or send the token. Fork
pull requests do not receive secrets, and no workflow here uses `pull_request_target` with
secrets (CI-02), so the realistic path is a branch inside this repository, not a fork.

A GitHub **environment** closes that path: an environment secret is only given to a job that
declares `environment: <name>`, and the environment's *deployment branch and tag policy*
refuses jobs from refs outside the allowlist, before any step runs. Required reviewers add a
human approval per run. OIDC (trusted publishing) is better still: there is no stored token to
steal, and the registry checks the repository, workflow file and (optionally) environment of
each run.

## Inventory

| Target | Workflow / job | Credential | Environment | Triggers that reach the publish step |
|---|---|---|---|---|
| VS Code Marketplace | `release.yml` / `publish` | OIDC Trusted Publishing (`vsce publish --oidc`), no stored token | none (the publisher policy is for this workflow with no environment) | `workflow_dispatch` |
| VS Code Marketplace (nightly) | `vscode-nightly-prerelease.yml` / `publish` | OIDC Trusted Publishing | none | `schedule`, `push` to `main` (workflow file only), `workflow_dispatch` |
| Open VSX | `release.yml` / `publish-open-vsx` | `OPEN_VSX_TOKEN` | **`open-vsx`** (added by this review) | `workflow_dispatch` |
| Open VSX (nightly) | `vscode-nightly-prerelease.yml` / `publish-open-vsx` | `OPEN_VSX_TOKEN` | **`open-vsx`** (added by this review) | `schedule`, `push` to `main`, `workflow_dispatch` |
| Visual Studio Marketplace | `release.yml` / `build-visualstudio` | OIDC Trusted Publishing | none | `push` of `vscode/v*` tags, `workflow_dispatch` |
| JetBrains Marketplace | `jetbrains-publish.yml` / `build-and-publish` | `JB_PUBLISH_TOKEN` | **`jetbrains-marketplace`** on publishing runs only (added by this review) | `push` of `jetbrains/v*` tags, `workflow_dispatch` |
| npm (`@rajbos/ai-engineering-fluency` CLI) | `cli-publish.yml` / `publish` | npm trusted publishing (OIDC, `--provenance`), no `NPM_TOKEN` | none | `workflow_dispatch`, tag push |
| npm (sharing-server package) | `sharing-server-publish.yml` / `publish` | npm trusted publishing (OIDC) | none | `workflow_dispatch`, tag push |
| GitHub releases (desktop, JetBrains, VS Code) | `desktop-publish.yml`, `jetbrains-publish.yml`, `release.yml` | `GITHUB_TOKEN` with `contents: write` on the release job only | none | tag push, `workflow_dispatch` |
| GHCR image + Azure (sharing server) | `sharing-server-deploy.yml` / `build`, `deploy` | `GITHUB_TOKEN` (`packages: write`); Azure over OIDC federated login; app secrets | `testing` / `production` (environment secrets) | `push` to `main`, `workflow_dispatch` |
| Azure bootstrap / cleanup | `sharing-server-bootstrap.yml`, `sharing-server-cleanup.yml` | Azure OIDC; app secrets | input-selected / `testing` | `workflow_dispatch`; cleanup also on branch `delete` |

Repository-scoped secrets (names): `OPEN_VSX_TOKEN`, `JB_PUBLISH_TOKEN`, `GH_PAT`.
Environment-scoped: `copilot` (`COPILOT_STORAGE_KEY`), `testing` and `production` (Azure
client/tenant/subscription IDs, `ORG_CHECK_TOKEN`, `SHARING_GITHUB_CLIENT_ID`,
`SHARING_GITHUB_CLIENT_SECRET`, `SHARING_SESSION_SECRET`).

## Findings

1. **No publish step runs on a PR trigger.** Every publish job is gated on `workflow_dispatch`,
   a tag push, `schedule` or a push to `main`. The CI workflows that run on `pull_request`
   reference no publish secret. This is the "tokens exposed to PR-triggered jobs" threat as
   written, and it holds.
2. **Most publishing already holds no token.** The VS Code and Visual Studio Marketplaces and
   both npm packages use OIDC trusted publishing. Nothing to move.
3. **Two long-lived publish tokens were repository-scoped**: `OPEN_VSX_TOKEN` (Open VSX has no
   OIDC publishing) and `JB_PUBLISH_TOKEN` (JetBrains Marketplace has none either). Any
   workflow on any branch could read them. Fixed in the workflows by this review:
   - The Open VSX publish moved out of the Marketplace jobs into its own `publish-open-vsx`
     job, under `environment: open-vsx`, in `release.yml` and `vscode-nightly-prerelease.yml`.
     It verifies the VSIX attestation again before publishing and runs after the Marketplace
     job, as the step did. It is a separate job, not an environment on the Marketplace job,
     because an environment changes the OIDC claims the Marketplace Trusted Publishing policy
     checks.
   - `jetbrains-publish.yml`'s `build-and-publish` job enters `environment:
     jetbrains-marketplace` only when it will publish (tag push, or dispatch with
     `publish_marketplace` and without `dry_run`). Dry runs and build-only dispatches evaluate
     the environment to `''` and keep working from any branch, without the token.
   - Until the maintainer moves the secrets (below), the jobs still read the repository
     secrets, so nothing breaks in between.
4. **`GH_PAT` is repository-scoped** and used by `pr-risk-review.yml`, `repo-health-scan.yml`,
   `skills-eval.yml`, `ui-checks-comment.yml` and `mutation-benchmark.yml`. It is not a publish
   token, so it is outside CI-05, but it has the same exposure. Follow-up: scope it to an
   environment or replace it with a GitHub App token per workflow.
5. **Environment protection is a repository setting**, not something a workflow can enforce. The
   environments only protect their secrets once they have the branch policies below.

## Settings only the maintainer can change

Do these in order; each step is safe on its own.

1. Merge the workflow change. First runs auto-create `open-vsx` and `jetbrains-marketplace` if
   they do not exist yet; create them up front to set the rules before the first run.
2. **`open-vsx`**: Settings → Environments → `open-vsx` → *Deployment branches and tags* →
   *Selected branches and tags* → branch `main`. Optional: required reviewer (blocks the
   unattended nightly until approved, so consider leaving it off and relying on the branch
   policy). Add `OPEN_VSX_TOKEN` as an environment secret.
3. **`jetbrains-marketplace`**: same, with branch `main` and tag `jetbrains/v*`. A required
   reviewer is cheap here (manual releases). Add `JB_PUBLISH_TOKEN` as an environment secret.
4. Delete the repository secrets `OPEN_VSX_TOKEN` and `JB_PUBLISH_TOKEN`
   (Settings → Secrets and variables → Actions). Until then the environments add nothing.
5. **`production`** (sharing server): restrict deployment branches to `main`, and consider a
   required reviewer. Its Azure federated credential trusts the environment, so the branch
   policy is what keeps a branch workflow from deploying. Restrict **`testing`** and
   **`copilot`** to the branches that use them where practical.
6. Optional hardening: pin the npm trusted-publisher entries and the Marketplace Trusted
   Publishing policies to an environment once those jobs run under one; rotate the Open VSX
   and JetBrains tokens after moving them, since both were readable repository-wide.

## How to re-check

```powershell
gh secret list -R rajbos/ai-engineering-fluency
gh api repos/rajbos/ai-engineering-fluency/environments --jq '.environments[] | {name, rules: [.protection_rules[].type], branches: .deployment_branch_policy}'
```

`gh secret list` should show no publish token at repository scope, and every environment that
holds a publish credential should show a `branch_policy` rule. Then grep the workflows for
`secrets\.` and confirm each match outside `GITHUB_TOKEN` sits in a job with `environment:`.
