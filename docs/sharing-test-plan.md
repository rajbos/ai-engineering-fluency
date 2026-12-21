# Review the stable test server without deploying

`Review Stable Test Server Plan` is a manual, main-only **plan-only** workflow.
Pull requests run only its credential-free helper tests, never the planning job.
It never applies Terraform, reconciles hostnames or certificates, builds or
pushes images, acquires a state lease, or uploads artifacts. Production and
temporary branch deployments are not targets. Existing deploy and cleanup
workflows remain unchanged; do not dispatch them to review a plan.

The `testing-plan` GitHub environment restricts execution to `main` without
manual environment approvals. Its dedicated OIDC identity must not reuse the
`testing` Contributor identity. It reads the stable test resources and the
`sharing-server/test.tfstate` blob using Azure AD backend authentication.
Terraform also needs the stable test storage account's key and the container
app's secrets to refresh its existing resources. **This is not a secret-free
or capability-isolated read-only boundary:** the state contains credentials
that can write test data. Access to this secret-bearing state was explicitly
accepted for trusted main-only planning. Do not grant production or branch
state access, storage data-write roles, or Contributor.

The environment needs `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and
`AZURE_SUBSCRIPTION_ID` secrets. No application secrets need copying from
another GitHub environment: the workflow privately reconstructs existing
Terraform inputs from stable-test state. Missing or unexpected resources stop
inspection rather than supplying replacement defaults. Current app, domain,
backend and storage names are deliberately fixed; migration needs review.

After the PR is reviewed and merged, manually dispatch the workflow on `main`
with a digest-pinned image and its full source commit SHA. The image must have
an attestation from this repository's existing deployment workflow on `main`,
and its source must be an ancestor of current main. The workflow refuses a
stale workflow revision. Merging this workflow does not deploy or build an image.

Only fixed resource addresses and action names are published in the run
summary. Raw plans, state, variable files and command logs stay in private
ephemeral runner files and are removed on step exit. Failure diagnostics do not
print their contents. Creation, deletion, replacement, incomplete plans, or
hostname/certificate helper changes stop the run, whether Terraform plans them or
detects them as drift. The run also stops when the live hostname binding differs,
when a main deployment is running or queued, or when the state changes while
planning. A passing plan is still
**not approval to deploy**; there is no saved-plan artifact or apply job.

## Provider versions

The planning job runs Terraform from a private copy of `sharing-server/infra`
with `.github/workflows/scripts/sharing-test-plan.terraform.lock.hcl` and
`-lockfile=readonly`. The lockfile lives outside `sharing-server/` so changing it
does not trigger a deployment; the deploy workflow does not use it. If a deploy
writes state with a newer provider, planning can fail until the lockfile is
updated. To update it, copy `providers.tf` to an empty directory, run
`terraform providers lock -platform=linux_amd64 -platform=windows_amd64` there,
and review the resulting `.terraform.lock.hcl` before copying it back.

Validate locally without Azure or secrets:

```powershell
python -m unittest discover -s .github\workflows\scripts -p test_review_sharing_test_plan.py
actionlint .github\workflows\sharing-server-test-plan.yml
```

Changes to `.github/` require maintainer review and the
`agent-config-approved` label. Do not use this workflow to bypass that check.
