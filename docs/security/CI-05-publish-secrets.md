# CI-05: publish token and environment protection review

Check CI-05 from the [security testing plan](../SECURITY-TESTING.md): can a publish token
reach a job that runs code someone other than the maintainer controls?

Reviewed against every workflow in `.github/workflows/` and the repository's secret and
environment **names** (no values) on 2026-12-13, and again on 2026-12-27 after the maintainer
settings were applied. Re-run this review when a workflow gains a `secrets.*` reference, a
publish target, or a new trigger; `check-secret-scope.mjs` (below) fails the PR for the first.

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
| Open VSX | `release.yml` / `publish-open-vsx` | OIDC Trusted Publishing (`ovsx publish --trusted-publishing`), no stored token | **`open-vsx`**, pinned by the trusted publisher (added by this review) | `workflow_dispatch` |
| Open VSX (nightly) | not published; see finding 4 | — | — | — |
| Visual Studio Marketplace | `release.yml` / `build-visualstudio`; `visualstudio-publish.yml` / `publish` | OIDC Trusted Publishing | none | `workflow_dispatch` (tag pushes build and release, but skip the publish step) |
| JetBrains Marketplace | `jetbrains-publish.yml` / `build-and-publish` | `JB_PUBLISH_TOKEN` | **`jetbrains-marketplace`** on publishing runs only (added by this review) | `push` of `jetbrains/v*` tags, `workflow_dispatch` |
| npm (`@rajbos/ai-engineering-fluency` CLI) | `cli-publish.yml` / `publish` | npm trusted publishing (OIDC, `--provenance`), no `NPM_TOKEN` | none | `workflow_dispatch`, tag push |
| npm (sharing-server package) | `sharing-server-publish.yml` / `publish` | npm trusted publishing (OIDC) | none | `workflow_dispatch`, tag push |
| GitHub releases and release tags (all components; the nightly only pushes a tag) | `desktop-publish.yml`, `jetbrains-publish.yml`, `release.yml`, `visualstudio-publish.yml`, `cli-publish.yml`, `sharing-server-publish.yml`, `vscode-nightly-prerelease.yml` | `GITHUB_TOKEN` with `contents: write` on the jobs that need it | none | tag push, `workflow_dispatch`; nightly also `schedule` |
| GHCR image + Azure (sharing server) | `sharing-server-deploy.yml` / `build`, `deploy` | `GITHUB_TOKEN` (`packages: write`); Azure over OIDC federated login; app secrets | `testing` / `production` (environment secrets) | `push` to any branch that changes the server (`main` goes to `production`, other branches to `testing`; only `main` moves the image's `latest` tag), `workflow_dispatch` |
| Azure plan review (sharing server, publishes nothing) | `sharing-server-test-plan.yml` / `plan` | Azure OIDC, separate planning identity | `testing-plan` | `workflow_dispatch` from `main`; the `pull_request` trigger only reaches the credential-free `test` job |
| Azure bootstrap / cleanup | `sharing-server-bootstrap.yml`, `sharing-server-cleanup.yml` | Azure OIDC; app secrets | input-selected / `testing` | `workflow_dispatch`; cleanup also on branch `delete` |

### Live settings, verified 2026-12-27

`GH_PAT` is the only repository-scoped secret left: `OPEN_VSX_TOKEN` and `JB_PUBLISH_TOKEN` are
gone from repository scope.

| Environment | Secrets (names) | Allowed refs | Required reviewer |
|---|---|---|---|
| `open-vsx` | none (OIDC) | branch `main` | no |
| `jetbrains-marketplace` | `JB_PUBLISH_TOKEN` | branch `main`, tag `jetbrains/v*` | no |
| `production` | Azure client/tenant/subscription IDs, `ORG_CHECK_TOKEN`, `SHARING_GITHUB_CLIENT_ID`, `SHARING_GITHUB_CLIENT_SECRET`, `SHARING_SESSION_SECRET` | branch `main` | no |
| `testing-plan` | Azure client/tenant/subscription IDs | branch `main` | no |
| `testing` | same names as `production` | any (branch deployments use it by design) | no |
| `copilot` | `COPILOT_STORAGE_KEY` | any (the coding agent and PR runs use it) | no |

Open VSX trusted publishing has worked twice under `open-vsx`: v0.22.2 (2026-12-15) and v0.22.3
(2026-12-18), both dispatched from `main`. The JetBrains plugin has not been released since its
token moved, so that path is not yet proven by a run.

## Findings

1. **No publish step runs on a PR trigger.** Every publish job is gated on `workflow_dispatch`,
   a tag push, `schedule` or a push to `main`. The CI workflows that run on `pull_request`
   reference no publish secret. This is the "tokens exposed to PR-triggered jobs" threat as
   written, and it holds.
2. **Most publishing already holds no token.** The VS Code and Visual Studio Marketplaces and
   both npm packages use OIDC trusted publishing. Nothing to move.
3. **Two long-lived publish tokens were repository-scoped**: `OPEN_VSX_TOKEN` and
   `JB_PUBLISH_TOKEN`. Any workflow on any branch could read them. Fixed by this review, and
   neither is repository-scoped any more:
   - **Open VSX now uses Trusted Publishing (OIDC)**, supported by the pinned `ovsx` 1.4.0
     (`ovsx publish --trusted-publishing`). The publish moved out of the Marketplace jobs into
     its own `publish-open-vsx` job, with `id-token: write`, under `environment: open-vsx`, in
     `release.yml`. It verifies the VSIX attestation again
     before publishing and runs after the Marketplace job, as the step did. An Open VSX
     trusted publisher is bound to a workflow file, not a branch, so pinning it to the
     `open-vsx` environment is what lets the environment's branch policy decide which refs
     can publish. It is a separate job, not an environment on the Marketplace job, because an
     environment changes the OIDC claims the Marketplace Trusted Publishing policy checks.
   - JetBrains Marketplace has no OIDC publishing, so `JB_PUBLISH_TOKEN` stays a token:
     `jetbrains-publish.yml`'s `build-and-publish` job enters `environment:
     jetbrains-marketplace` only when it will publish (tag push, or dispatch with
     `publish_marketplace` and without `dry_run`). Dry runs and build-only dispatches evaluate
     the environment to `''` and keep working from any branch, without the token.
4. **Decision: nightly pre-releases no longer go to Open VSX.** Open VSX allows "one trusted
   publisher at a time" per extension, and a registration names a single workflow file,
   matched against the `workflow_ref` OIDC claim
   ([Open VSX wiki](https://github.com/eclipse-openvsx/openvsx/wiki/Trusted-Publishing)).
   The registration is for `release.yml`, so `vscode-nightly-prerelease.yml` cannot get a
   publishing token. A reusable workflow does not help: `workflow_ref` names the workflow
   that was started, not the one it calls. Rather than keep `OPEN_VSX_TOKEN` alive for
   nightlies alone, the nightly now publishes to the VS Code Marketplace only, and Open VSX
   gets stable releases from `release.yml`. To bring nightlies back without a token, add one
   `workflow_dispatch` workflow that only publishes to Open VSX (it downloads the attested
   VSIX from the calling run, verifies it, and publishes under `open-vsx`), have
   `release.yml` and the nightly start it with `gh workflow run`, and move the registration
   to that file.
5. **`GH_PAT` is repository-scoped** and used by `pr-risk-review.yml`, `repo-health-scan.yml`,
   `skills-eval.yml`, `ui-checks-comment.yml` and `mutation-benchmark.yml`. It is not a publish
   token, so it is outside CI-05, but it has the same exposure. Follow-up: scope it to an
   environment or replace it with a GitHub App token per workflow.
6. **Environment protection is a repository setting**, not something a workflow can enforce. The
   environments that hold a publish credential have their branch policies (table above).
7. **Publish runs restored shared dependency caches.** `setup-node` and `setup-gradle` cached the
   package stores in the publish workflows, so a poisoned entry could have reached a release
   build. Fixed on 2026-12-27: caching is off in every publish workflow, including the nightly,
   and the `cache-poisoning` baseline is gone from `.github/zizmor.yml`, so zizmor now fails a
   PR that turns it back on in a workflow triggered by a tag or release.

## Regression guard

`.github/workflows/scripts/check-secret-scope.mjs` runs in `privileged-triggers.yml` on every PR
that touches a workflow. It fails when a job reads a secret other than `GITHUB_TOKEN` without an
`environment:` (`GH_PAT` is a listed exception, per file), when secrets are passed wholesale,
and when a workflow that runs on pull requests has a job with an environment secret or
`id-token: write` and no reviewed reason. It cannot see repository settings; use the commands
under [How to re-check](#how-to-re-check) for those.

## Settings only the maintainer can change

Applied, confirmed on 2026-12-27: the Open VSX trusted publisher for `release.yml`, the
`open-vsx` and `jetbrains-marketplace` environments with their branch and tag policies,
`JB_PUBLISH_TOKEN` as an environment secret, both publish tokens deleted from repository scope,
and `production` restricted to `main`.

Still open:

1. **Required reviewer on `jetbrains-marketplace`** (Settings → Environments →
   `jetbrains-marketplace` → *Required reviewers* → add yourself, and leave *Prevent
   self-review* off). It holds the only stored publish token, and releases are manual, so the
   extra approval is cheap. Consider the same for `open-vsx` and `production`.
2. **Confirm what the API cannot show:**
   - the trusted publisher at <https://open-vsx.org/user-settings/trusted-publishers> has
     environment name `open-vsx` (without it, any branch that runs `release.yml` can publish);
   - the old Open VSX token is revoked at <https://open-vsx.org/user-settings/tokens>;
   - the JetBrains token was replaced by a new one when it moved, and the old one revoked at
     <https://plugins.jetbrains.com/author/me/tokens>, since it was readable repository-wide.
3. **`GH_PAT`** (finding 5): move it to an environment, or replace it with a GitHub App token
   per workflow. Not a publish token, so it does not block CI-05.
4. Optional hardening: pin the npm trusted-publisher entries and the Marketplace Trusted
   Publishing policies to an environment. This needs a workflow change (`environment:` on those
   jobs) and the registry setting together; doing only one of them can break publishing.

## How to re-check

```powershell
gh secret list -R rajbos/ai-engineering-fluency
gh api repos/rajbos/ai-engineering-fluency/environments --jq '.environments[] | {name, rules: [.protection_rules[].type], branches: .deployment_branch_policy}'
```

`gh secret list` should show no publish token at repository scope, and every environment that
holds a publish credential should show a `branch_policy` rule. List the allowed refs with
`gh api repos/rajbos/ai-engineering-fluency/environments/<name>/deployment-branch-policies`.
The workflow side is checked by `node .github/workflows/scripts/check-secret-scope.mjs`.
