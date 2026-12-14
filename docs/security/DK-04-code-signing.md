# DK-04: code signing for the Windows desktop installer

Decision record for check DK-04 in the [security testing plan](../SECURITY-TESTING.md)
(see also the [DK-04 auto-update integrity review](../SECURITY-TESTING.md#dk-04-auto-update-integrity-review)).

**Decision (2026-12): the desktop installer stays unsigned. This is an accepted risk.**

## Constraints

- The maintainer is an individual without a registered business entity, outside the US/Canada.
- The project has a solo maintainer, so any per-release manual review or approval step is
  unworkable.
- Signing must run unattended in CI, inside electron-builder during `pnpm run dist`. Signing
  the installer afterwards changes its bytes after `latest.yml` has recorded their sha512,
  which breaks every auto-update download.

## Options evaluated

| # | Option | Fits the constraints? | Why dismissed |
|---|---|---|---|
| 1 | **Azure Artifact Signing** (formerly Trusted Signing) | No | Built and then closed unmerged in #3112 (OIDC login, electron-builder `win.azureSignOptions`). Public Trust validation for **individuals is US and Canada only**. Elsewhere it needs Organization validation: a legal business entity with a business identifier and an email on the entity's own domain, which the maintainer does not have. The Basic SKU (about $9.99/month) is billed from account creation. |
| 2 | **SignPath Foundation** (free signing for open source, [terms](https://signpath.org/terms)) | No | Every signing request needs **manual approval**, and the terms require named Author, Reviewer and Approver roles, review of non-committer changes, MFA for all members, and treating CI config as reviewed source. That does not fit a solo maintainer with unattended releases. See the [risks list below](#signpath-foundation-other-risks). |
| 3 | **SSL.com individual validation certificate + eSigner** cloud signing | Yes, technically | Validates individuals by ID, keeps the key in a cloud hardware module, and signs unattended in CI (eSigner key adapter / CodeSignTool) under the maintainer's own name. Dismissed **on cost**: roughly a few hundred USD a year for the certificate plus the eSigner subscription, for an unpaid open-source project. These amounts are approximate and unverified. |
| 4 | **Certum Open Source Code Signing** | Partly | Cheap, and Certum validates individuals. But its cloud signing (SimplySign) needs a one-time code from a phone app. Unattended CI only works through an unofficial TOTP-seed workaround, which is fragile. |
| 5 | **OV certificate on a USB hardware token + self-hosted runner** | No | Needs the maintainer's machine online for every release. A self-hosted runner on a public repository is also a security risk of its own. |
| 6 | **Microsoft Store (MSIX)** | Not as a replacement | Free, and Microsoft signs the package. But it is a separate distribution and update channel with per-submission certification by Microsoft, and it does not sign the GitHub installer. It remains an option to add later **alongside** the installer. |
| 7 | **EV certificate** | n/a | Not pursued. Since 2024, EV certificates no longer get immediate SmartScreen reputation, so EV adds nothing over OV here. |

### SignPath Foundation: other risks

- SignPath can pause the project or revoke the certificate without notice, including
  retroactively for binaries already shipped, with no appeal.
- Electron-based bundles fall under extra "modified upstream" conditions.
- Data sent to systems the user did not specify needs a privacy policy shown at install
  time, with an opt-out.
- The project pages must carry SignPath's attribution text and a "Code signing policy"
  section.
- The publisher users see would be "SignPath Foundation", not the maintainer.
- The terms state no governing law and can be tightened without notice.

## What protects updates instead

- **Integrity:** the installer's sha512 in `latest.yml`, fetched over HTTPS from GitHub
  Releases. electron-updater refuses a download that does not match.
- **Provenance:** GitHub build-provenance attestations for the installer, created and
  verified against the published release asset by the `attest` job in
  `desktop-publish.yml` (it passed on `desktop/v0.3.0`). Users can check a download with
  `gh attestation verify <installer> --repo rajbos/ai-engineering-fluency`.
- **Rollback:** no downgrades, and the feed only moves forward. Both are guarded by
  `desktop/src/test/updateIntegrity.test.ts`.

## Residual risk (accepted)

- Windows SmartScreen shows "unknown publisher" on first install.
- Updates are not pinned to an Authenticode publisher. Write access to the repository and
  its releases is the trust root: whoever can replace `latest.yml` and the installer can
  ship an update.

## When to revisit

- The maintainer registers a business entity.
- Azure Artifact Signing opens individual validation in the EU.
- A free option appears that signs fully automatically.

Whichever option is picked then, the **first signed release** must make electron-updater
accept more than one `publisherName` (a list). electron-builder writes `publisherName` into
every installed copy's `app-update.yml`, and the app rejects updates from any other
publisher. Without a list, a later provider change or a certificate revocation strands
installed users on their current version. For the same reason, an unsigned release can
never follow a signed one.
