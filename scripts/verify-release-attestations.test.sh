#!/usr/bin/env bash
# Scenario tests for verify-release-attestations.sh. A stub `gh` on PATH stands in
# for the GitHub CLI, so the tests need no network, token or real release.
#
# Stub controls (env):
#   STUB_RELEASES   newline-separated tag list `gh release list` returns (newest first)
#   STUB_ASSETS     space-separated file names `gh release download` writes
#   STUB_BAD        a file name whose `gh attestation verify` fails
#   STUB_LOG        file each verify call's --cert-identity-regex is appended to
set -uo pipefail

SCRIPT="$(cd "$(dirname "$0")" && pwd)/verify-release-attestations.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin"

cat > "$WORK/bin/gh" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
  "release list") printf '%s\n' "$STUB_RELEASES" ;;
  "release download")
    shift 2; tag="$1"; dir=""
    while [ $# -gt 0 ]; do [ "$1" = "--dir" ] && dir="$2"; shift; done
    [ "$tag" = "cli/v404" ] && { echo "release not found" >&2; exit 1; }
    for name in $STUB_ASSETS; do echo "bytes of $name" > "$dir/$name"; done ;;
  "attestation verify")
    file="$3"; shift 3
    while [ $# -gt 0 ]; do [ "$1" = "--cert-identity-regex" ] && echo "$2" >> "$STUB_LOG"; shift; done
    [ -n "${STUB_BAD:-}" ] && [ "$(basename "$file")" = "$STUB_BAD" ] && exit 1
    exit 0 ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
STUB
chmod +x "$WORK/bin/gh"

pass=0; failed=0
run() { # name expected_exit [args...]; env set by caller
  local name="$1" want="$2"; shift 2
  : > "$WORK/log"
  STUB_LOG="$WORK/log" PATH="$WORK/bin:$PATH" bash "$SCRIPT" "$@" > "$WORK/out" 2>&1
  local got=$?
  if [ "$got" = "$want" ]; then pass=$((pass + 1)); else
    failed=$((failed + 1)); echo "FAIL: $name (exit $got, want $want)"; cat "$WORK/out"; fi
}
expect_out() { grep -qE "$1" "$WORK/out" || { failed=$((failed + 1)); echo "FAIL: output lacks /$1/"; cat "$WORK/out"; }; }
expect_log() { grep -qE "$1" "$WORK/log" || { failed=$((failed + 1)); echo "FAIL: identity log lacks /$1/"; cat "$WORK/log"; }; }

ALL_TAGS=$'vscode/v2.0.0\nvs/v1.5.0\nvscode/v1.0.0\njetbrains/v0.7.0\ndesktop-latest\ndesktop/v0.3.0\ncli/v0.9.0\nsharing-server/v0.5.0'

export STUB_RELEASES="$ALL_TAGS" STUB_ASSETS="a.vsix" STUB_BAD=""
run "every component verifies" 0
expect_out "All 6 release"
expect_log 'workflows/\(release\)\\.yml@refs/\(heads/main\|tags/vscode/v2\\.0\\.0\)\$'
expect_log 'workflows/\(release\|visualstudio-publish\)\\.yml@refs/\(heads/main\|tags/vs/v1\\.5\\.0\)\$'
expect_log 'workflows/\(sharing-server-publish\)\\.yml'
expect_log '^\^https://github\\.com/rajbos/ai-engineering-fluency/'
grep -q 'vscode/v1\.0\.0' "$WORK/log" && { failed=$((failed + 1)); echo "FAIL: older vscode release checked"; }
grep -q 'desktop-latest' "$WORK/out" && { failed=$((failed + 1)); echo "FAIL: desktop-latest treated as a component release"; }

export STUB_RELEASES="$ALL_TAGS" STUB_ASSETS="good.vsix bad.vsix" STUB_BAD="bad.vsix"
run "a tampered asset fails the run" 1 vscode/v2.0.0
expect_out "bad.vsix does not match"
expect_out "good.vsix verified"

export STUB_RELEASES=$'vscode/v2.0.0\ncli/v0.9.0' STUB_ASSETS="x.vsix" STUB_BAD=""
run "a component with no release fails" 1
expect_out "no published release found for component 'jetbrains'"

export STUB_ASSETS=""
run "a release without the attested asset fails" 1 cli/v0.9.0
expect_out "no asset matching"

export STUB_ASSETS="x.vsix"
run "an unknown tag fails" 1 desktop-latest other/v1
expect_out "desktop-latest is not a release tag"
expect_out "other/v1 is not a release tag"

run "a missing release fails" 1 cli/v404
expect_out "could not download"
run "an explicit known tag verifies" 0 jetbrains/v0.7.0
expect_log 'jetbrains-publish'

echo "verify-release-attestations: $pass passed, $failed failed"
[ "$failed" -eq 0 ]
