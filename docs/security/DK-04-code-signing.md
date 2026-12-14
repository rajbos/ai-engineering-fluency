# DK-04: code-signing the Windows desktop installer (Azure Artifact Signing)

Follow-up of the [DK-04 auto-update integrity review](../SECURITY-TESTING.md#dk-04-auto-update-integrity-review).
The workflow side is done: `.github/workflows/desktop-publish.yml` signs the desktop app's
exe, its uninstaller and the NSIS installer **inside electron-builder**, so `latest.yml`
records the sha512 of the signed installer and the attest job attests the signed bytes. It
also sets `publisherName`, which electron-builder writes into the installed app's
`app-update.yml`. From then on electron-updater rejects any update whose Authenticode
publisher does not match.

Nothing is signed until the Azure and GitHub setup below is done. Until then every release
builds **unsigned**, and the run shows a `Unsigned desktop installer` warning.

Facts below were checked against Microsoft Learn on 2026-12-14. Microsoft renamed *Trusted
Signing* to **Artifact Signing**. The old name still appears in tooling: electron-builder
26.18 installs the `TrustedSigning` PowerShell module and calls `Invoke-TrustedSigning`.

## How it works

```text
tag desktop/v* (or a manual run on main)
  -> job `build` runs in environment `desktop-signing`
  -> "Resolve code-signing configuration": all 7 AZURE_SIGNING_* variables set? (none -> unsigned + warning; some -> fail)
  -> azure/login (OIDC, federated credential, no secret) as the dedicated signing identity
  -> pnpm run dist -> desktop/scripts/build-installer.js -> electron-builder -c.win.azureSignOptions.*
       -> Invoke-TrustedSigning signs app exe, uninstaller, installer (SHA256, RFC 3161 timestamp)
       -> latest.yml gets the signed installer's sha512; app-update.yml gets publisherName
  -> "Verify Authenticode signature": Status Valid, publisher matches, timestamped, publisherName present
  -> upload, release, feed, attest (unchanged)
```

## Setup checklist

Do these in order. Steps 3 and 4 are portal-only, and step 3 can take days.

### 1. Register the resource provider

In the Azure subscription that will pay for signing:

```powershell
az provider register --namespace "Microsoft.CodeSigning"
az provider show --namespace "Microsoft.CodeSigning" --query registrationState
```

Wait for `Registered`.

### 2. Create the Artifact Signing account

- Create a resource group, for example `rg-desktop-signing`. Keep it separate from the
  sharing-server resource groups.
- Create an **Artifact Signing account** in it. You need Contributor (or Owner) on the
  resource group.
  - **Region:** pick one of the supported regions. From the Netherlands the obvious choice is
    **West Europe** (endpoint `https://weu.codesigning.azure.net`). North Europe
    (`https://neu.codesigning.azure.net`) also works. The endpoint must match the
    account's region, otherwise signing fails with 403.
  - **SKU:** **Basic** is enough: 5,000 signatures a month and one certificate profile of
    each type. See [Costs](#costs).
- Note the **account name**. It becomes `AZURE_SIGNING_ACCOUNT`.

### 3. Identity validation (Public Trust)

Assign yourself the **Artifact Signing Identity Verifier** role first. Without it the
*New identity validation* button stays disabled. You also need at least Reader on the
subscription. Then open the account, go to *Identity validations*, choose **New identity
validation**, and pick **Public**.

**Eligibility matters here:**

| Type | Who can validate (Public Trust) | What you need |
|---|---|---|
| **Individual developer** | **US and Canada only.** Not available from the Netherlands. | A billing account of type *Individual* whose legal name and sold-to address match your government ID. |
| **Organization** | US, Canada, EU (Netherlands included), UK, Australia, New Zealand, Japan, South Korea, Singapore, Switzerland, Norway, Israel | Legal business entity name, website, business identifier, address, and an individual representative. The **primary email** must be a monitored mailbox of a person (not shared or a distribution list) **on a domain the entity owns**. The secondary email must be different but on the same domain. Verification links expire after 7 days. |

So from the Netherlands this needs a **legal business entity**. Microsoft's docs do not say
whether a sole proprietorship (*eenmanszaak*) with a KvK number counts as one. Confirm that
before committing, for example with Azure support. Validation is portal-only and takes
**1 to 30 business days**.

The certificate's subject comes from the validated identity, for example
`CN=<Legal Name>, O=<Legal Name>, L=<City>, S=<Province>, C=NL`. The app pins this
subject (step 7), so validate under the name you intend to keep.

### 4. Create the certificate profile

Once validation shows *Completed*: in the account, go to *Certificate profiles*, choose
**Create**, then **Public Trust**, and select the identity validation from step 3. Note the
**profile name**. It becomes `AZURE_SIGNING_PROFILE`.

Certificates are issued per signing and are valid for **three days**. The workflow always
timestamps (`http://timestamp.acs.microsoft.com`), so signatures stay valid after the
certificate expires.

### 5. Create the dedicated signing identity

Use a **new** identity for signing only. Do **not** reuse the sharing-server deploy identity
behind the `AZURE_CLIENT_ID` / `AZURE_TENANT_ID` / `AZURE_SUBSCRIPTION_ID` repository
secrets. Either of these works:

- **User-assigned managed identity** (simplest: no Entra app registration rights needed).
  Create it in `rg-desktop-signing`, then add a federated credential under
  *Settings*, *Federated credentials*, *Add*, *GitHub Actions deploying Azure resources*.
- **Entra app registration**. Use *Certificates & secrets*, then *Federated credentials*,
  then *Add credential*. **Do not create a client secret.**

Federated credential values (they must match exactly; a mismatch fails silently at token
exchange):

| Field | Value |
|---|---|
| Issuer | `https://token.actions.githubusercontent.com` |
| Organization / Repository | `rajbos` / `ai-engineering-fluency` |
| Entity | **Environment**: `desktop-signing` |
| Subject (resulting) | `repo:rajbos/ai-engineering-fluency:environment:desktop-signing` |
| Audience | `api://AzureADTokenExchange` |

Note the identity's **client ID**, the **tenant ID** and the **subscription ID**.

### 6. Assign the signing role, scoped to the certificate profile

Grant **Artifact Signing Certificate Profile Signer** to the signing identity, on the
**certificate profile** only (not the account, resource group or subscription):

```powershell
az role assignment create `
  --assignee "<signing identity client id>" `
  --role "Artifact Signing Certificate Profile Signer" `
  --scope "/subscriptions/<sub>/resourceGroups/rg-desktop-signing/providers/Microsoft.CodeSigning/codeSigningAccounts/<account>/certificateProfiles/<profile>"
```

The identity needs no other role.

### 7. Create the GitHub environment `desktop-signing`

In *Settings*, *Environments*, choose *New environment* and name it `desktop-signing`.

- **Deployment branches and tags:** *Selected branches and tags*. Add a **tag** rule
  `desktop/v*` (releases) and a **branch** rule `main` (dry runs, step 8). These match the
  workflow, which requests the environment only for `desktop/v*` tags and `main`. Runs from
  any other ref get no environment and build unsigned.
- **Required reviewers:** optional. Desktop tags are pushed by the maintainer, so a reviewer
  adds a click per release without adding a second person.
- Consider a tag ruleset that limits who may create `desktop/v*` tags, because a tag push
  is what reaches the signing identity.
- **Environment variables** (*Variables*, not *Secrets*; none of them is secret):

| Variable | Value |
|---|---|
| `AZURE_SIGNING_CLIENT_ID` | client ID of the signing identity (step 5) |
| `AZURE_SIGNING_TENANT_ID` | tenant ID |
| `AZURE_SIGNING_SUBSCRIPTION_ID` | subscription ID of the signing account |
| `AZURE_SIGNING_ENDPOINT` | e.g. `https://weu.codesigning.azure.net/` (must match the account's region) |
| `AZURE_SIGNING_ACCOUNT` | Artifact Signing account name (step 2) |
| `AZURE_SIGNING_PROFILE` | certificate profile name (step 4) |
| `AZURE_SIGNING_PUBLISHER` | the certificate subject; see step 8 for how to get it exactly |

Set all seven or none. A partial set fails the run on purpose.

### 8. Dry run (no release)

A manual run never publishes, so it is safe for testing:

1. Set `AZURE_SIGNING_PUBLISHER` to the validated legal name alone (the CN), for example
   `Example B.V.`.
2. In *Actions*, open *Desktop - Build & Publish Windows installer*, choose *Run workflow*,
   and pick branch **main**.
3. Check the run:
   - the summary says *Signed desktop installer*;
   - *Verify Authenticode signature* logs `signed by CN=..., O=..., ...` for the installer
     and for `AI Engineering Fluency.exe`;
   - the attest job passes.
4. Copy the full subject from that log line into `AZURE_SIGNING_PUBLISHER`, for example
   `CN=Example B.V., O=Example B.V., L=Utrecht, S=Utrecht, C=NL`. A full DN is stricter
   than a CN alone: electron-updater then compares every field, so a certificate from
   another CA for an organization with the same name does not pass.
5. Run the dry run again and confirm it passes with the full DN.
6. Optional: download the `desktop-windows-installer` artifact and check it locally:
   ```powershell
   Get-AuthenticodeSignature .\AI-Engineering-Fluency-Setup-X.Y.Z.exe | Format-List Status, SignerCertificate, TimeStamperCertificate
   ```
   or `signtool verify /pa /v <file>`.

Each build uses a handful of signatures (app exe, uninstaller, installer, and any other
executables electron-builder signs).

### 9. First signed release

Tag `desktop/vX.Y.Z` as usual. Installed **unsigned** versions have no `publisherName`, so
they accept the signed update. From that release on, installed apps **require** updates
signed with the same publisher.

## Before changing anything later

- **Never go back to unsigned** after a signed release. Installed signed copies would reject
  every unsigned update and silently stop updating. Removing all variables would do exactly
  that, so don't.
- **The publisher subject is pinned in every installed copy.** If the legal name or address
  on the certificate changes (re-validation, a new entity), first ship a release whose
  `publisherName` lists both the old and the new subject. That needs a small change: the
  build wrapper passes one value today. Only then switch the certificate.
- **The signing identity is the trust root.** Anyone who can run a job in
  `desktop-signing` can sign. Keep the environment's ref rules tight.
- **Supply chain:** during the build, electron-builder installs the `TrustedSigning`
  PowerShell module from the PowerShell Gallery (`-MinimumVersion 0.5.0`, latest at the time
  of writing 0.5.8) and runs it in the job that holds the OIDC token. Microsoft now also
  publishes an `ArtifactSigning` module (0.1.x). When electron-builder moves to it, re-check
  this section.

## Costs

From Microsoft Learn ([change SKU](https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-change-sku)):

| SKU | Price | Included signatures / month | Certificate profiles | Overage |
|---|---|---|---|---|
| **Basic** | $9.99 per account per month | 5,000 | 1 of each type | $0.005 per signature |
| Premium | $99.99 per account per month | 100,000 | 10 of each type | $0.005 per signature |

Billing starts when the account is created and is not pro-rated. Basic covers this project
with a wide margin. The other costs are a resource group and a managed identity, which are
free. Confirm current prices on the
[pricing page](https://azure.microsoft.com/en-us/pricing/details/artifact-signing/).

## Troubleshooting

- **403 when signing:** the endpoint region doesn't match the account, or the role is missing
  or is on the wrong scope (it must be the certificate profile). Role assignments can take a
  few minutes to apply.
- **azure/login fails on the subscription:** the signing identity has a role only on the
  certificate profile. If `az` cannot select the subscription, give the identity **Reader**
  on `rg-desktop-signing`. Do not grant anything broader.
- **`AzureCliCredential` timeout in `Invoke-TrustedSigning`:** re-run the job. If it
  persists, check the runner's `az` version in the azure/login step log.
- **`Unsigned desktop installer` warning on a tag run:** the environment's variables are
  missing, or the tag doesn't match `desktop/v*`.

## Sources

- [What is Artifact Signing?](https://learn.microsoft.com/en-us/azure/artifact-signing/overview)
- [Quickstart: Set up Artifact Signing](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart): resource provider, regions and endpoints, identity validation eligibility and requirements
- [Artifact Signing resources and roles](https://learn.microsoft.com/en-us/azure/artifact-signing/concept-resources-roles)
- [Tutorial: Assign roles in Artifact Signing](https://learn.microsoft.com/en-us/azure/artifact-signing/tutorial-assign-roles)
- [Artifact Signing FAQ](https://learn.microsoft.com/en-us/azure/artifact-signing/faq)
- [Set up signing integrations](https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-signing-integrations): three-day certificates, timestamping, DefaultAzureCredential
- [Change an Artifact Signing account SKU](https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-change-sku): prices and quotas
- [Configure an app to trust an external identity provider](https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation-create-trust) and [Connect from Azure with OpenID Connect](https://learn.microsoft.com/en-us/azure/developer/github/connect-from-azure-openid-connect): federated credential subject, issuer and audience
- electron-builder 26.18 `app-builder-lib/out/codeSign/windowsSignAzureManager.js` (in `desktop/node_modules`): `azureSignOptions` fields, `Install-Module TrustedSigning`, `Invoke-TrustedSigning`, and that `publisherName` must be set explicitly for Azure signing
- electron-updater 6.8 `windowsExecutableCodeSignatureVerifier.js`: how `publisherName` is matched (full DN compares every field; a bare name compares the CN)
