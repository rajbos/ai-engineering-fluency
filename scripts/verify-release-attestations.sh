#!/usr/bin/env bash
# DS-01: re-verify the build-provenance attestations of published GitHub release assets.
#
# The publish workflows already attest each file and verify the release asset in the
# same run. This script repeats that check later, on a schedule, against what the
# release serves now: a release asset that was replaced or re-uploaded after publishing
# (release assets are mutable) no longer matches its attestation and fails here.
#
# For each component it downloads the attested assets of the newest non-prerelease
# release into a fresh empty temp directory (files are only hashed, never executed)
# and runs `gh attestation verify`, pinned to:
#   - this repository,
#   - the component's own publish workflow file,
#   - the release's own tag or refs/heads/main as the signing ref,
#   - GitHub-hosted runners and the SLSA v1 provenance predicate.
#
# Usage:  scripts/verify-release-attestations.sh [tag ...]
#   With no tags: the newest release of every component below.
#   With tags:    exactly those releases (each must belong to a known component).
# Env:    GH_REPO  owner/repo (default rajbos/ai-engineering-fluency)
#         GH_TOKEN token for gh (read-only: contents + attestations)
# Exit:   0 when every checked asset verifies, 1 otherwise.
set -euo pipefail

REPO="${GH_REPO:-rajbos/ai-engineering-fluency}"

# component tag prefix | asset glob | signer workflow file(s) (regex alternation)
COMPONENTS=(
  "vscode|*.vsix|release"
  "vs|*.vsix|release|visualstudio-publish"
  "jetbrains|*.zip|jetbrains-publish"
  "desktop|*.exe|desktop-publish"
  "cli|*.tgz|cli-publish"
  "sharing-server|*.tgz|sharing-server-publish"
)

failures=0
fail() {
  echo "::error::$*"
  failures=$((failures + 1))
}

# Print "glob|workflows" for a tag prefix, or nothing for an unknown prefix.
component_for() {
  local prefix="$1" entry
  for entry in "${COMPONENTS[@]}"; do
    if [ "${entry%%|*}" = "$prefix" ]; then
      echo "${entry#*|}"
      return 0
    fi
  done
}

regex_escape() {
  sed -e 's/[][\.^$*+?(){}|]/\\&/g' <<< "$1"
}

verify_release() {
  local tag="$1" prefix spec glob workflows dir identity checked=0 file
  prefix="${tag%/*}"
  spec="$(component_for "$prefix")"
  if [ "$tag" = "$prefix" ] || [ -z "$spec" ]; then
    fail "$tag is not a release tag of a known component"
    return
  fi
  glob="${spec%%|*}"
  workflows="${spec#*|}"

  local repo_re tag_re
  repo_re="$(regex_escape "$REPO")"
  tag_re="$(regex_escape "$tag")"
  identity="^https://github\\.com/${repo_re}/\\.github/workflows/(${workflows})\\.yml@refs/(heads/main|tags/${tag_re})\$"

  dir="$(mktemp -d)"
  echo "== $tag: assets matching $glob, signer $identity"
  if ! gh release download "$tag" --repo "$REPO" --pattern "$glob" --dir "$dir"; then
    fail "$tag: could not download any asset matching $glob"
    rm -rf "$dir"
    return
  fi
  shopt -s nullglob
  for file in "$dir"/*; do
    echo "sha256 $(sha256sum "$file" | cut -d' ' -f1)  $(basename "$file")"
    if gh attestation verify "$file" \
      --repo "$REPO" \
      --cert-identity-regex "$identity" \
      --deny-self-hosted-runners \
      --predicate-type https://slsa.dev/provenance/v1 > /dev/null; then
      echo "✅ $tag: $(basename "$file") verified"
    else
      fail "$tag: $(basename "$file") does not match a valid attestation from its publish workflow"
    fi
    checked=$((checked + 1))
  done
  shopt -u nullglob
  [ "$checked" -gt 0 ] || fail "$tag: no asset matching $glob"
  rm -rf "$dir"
}

tags=("$@")
if [ ${#tags[@]} -eq 0 ]; then
  releases="$(gh release list --repo "$REPO" --exclude-drafts --exclude-pre-releases \
    --limit 200 --json tagName --jq '.[].tagName')"
  for entry in "${COMPONENTS[@]}"; do
    prefix="${entry%%|*}"
    latest="$(grep -m1 -E "^$(regex_escape "$prefix")/" <<< "$releases" || true)"
    if [ -z "$latest" ]; then
      fail "no published release found for component '$prefix'"
      continue
    fi
    tags+=("$latest")
  done
fi

for tag in "${tags[@]}"; do
  verify_release "$tag"
done

if [ "$failures" -gt 0 ]; then
  echo "❌ $failures attestation check(s) failed"
  exit 1
fi
echo "✅ All ${#tags[@]} release(s) verified against their publish workflows"
