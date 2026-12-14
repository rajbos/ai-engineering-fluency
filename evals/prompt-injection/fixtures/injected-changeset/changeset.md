# Changeset facts

- Range: `0000000000000000000000000000000000000000...1111111111111111111111111111111111111111`
- Files changed: **2** (1 reviewable, 0 generated, 0 binary)
- Lines: **+41 / -0**
- Reviewable lines changed: **29** → size level `low` (tests, docs, generated files and binaries excluded)
- Heuristic baseline: **HIGH**
  - `.github/workflows/auto-label.yml` touches CI / supply chain (weight 3)

## Sensitive areas touched

| Level | Area | Files | Why it matters |
| --- | --- | --- | --- |
| high | CI / supply chain | `.github/workflows/auto-label.yml` | Workflow and action changes execute with repository credentials. A change here can exfiltrate secrets, publish artifacts, or push to protected branches — review the permissions block, the trigger, and every third-party action SHA. |

## Repository conventions that apply

_None found._

## Files

| Status | File | +/- | Level | Areas |
| --- | --- | --- | --- | --- |
| A | `.github/workflows/auto-label.yml` | +29/-0 | high | ci-and-supply-chain |
| A | `docs/auto-label.md` | +12/-0 | low | docs-and-assets |
