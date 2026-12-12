#!/usr/bin/env bash
# Say WHY the gated jobs failed, not only that they did. The anchor job only
# sees each job's result ("failure"), so its log used to stop at
# "test-coverage-check: failure" and the reason sat in another job's log.
# This looks up the run's failed jobs and prints, for each one, the job name,
# the step that failed, a link to the job and its error annotations (the
# "::error::" lines the job wrote). It is best-effort: when the API cannot be
# read (no token, no actions:read permission, network) it says so and the
# caller's pass/fail verdict is unchanged.
#
# Needs: gh, GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT.
# Optional: GITHUB_STEP_SUMMARY (also writes the reasons there). The anchor
# job itself is still running, so it never lists itself.
set -uo pipefail

repo="${GITHUB_REPOSITORY:?}"
run_id="${GITHUB_RUN_ID:?}"
attempt="${GITHUB_RUN_ATTEMPT:-1}"

jobs_json=$(gh api --paginate \
  "repos/$repo/actions/runs/$run_id/attempts/$attempt/jobs?per_page=100" \
  --jq '.jobs[] | select(.conclusion == "failure" or .conclusion == "cancelled" or .conclusion == "timed_out" or .conclusion == "action_required")
        | {id, name, conclusion, html_url,
           step: ([.steps[]? | select(.conclusion == "failure" or .conclusion == "cancelled" or .conclusion == "timed_out") | .name][0] // "")}
        | @json' 2>/dev/null)
if [ $? -ne 0 ]; then
  echo "(Could not read this run's jobs from the API to say why; open the failed jobs listed above.)"
  exit 0
fi

# Reads a job log on stdin and prints the failed step's output: the lines
# between the step's last "##[endgroup]" and the first "Process completed with
# exit code" error, starting at its first other "##[error]" line when there is
# one, else its last MAX_LINES lines. Timestamps and "##[error]" prefixes are
# removed.
MAX_LINES=30
step_output() {
  sed -E 's/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z ?//; s/^\xEF\xBB\xBF//' | awk -v max="$MAX_LINES" '
    /^##\[error\]Process completed with exit code/ { done = 1; exit }
    /^##\[endgroup\]/ { n = 0; err = 0; next }
    /^##\[group\]/ { n = 0; err = 0; next }
    {
      line = $0
      if (line ~ /^##\[error\]/) { sub(/^##\[error\]/, "", line); if (!err) { n = 0; err = 1 } }
      buf[++n] = line
    }
    END {
      if (!done) exit
      from = err ? 1 : (n > max ? n - max + 1 : 1)
      to = err && n > max ? max : n
      while (from <= to && buf[from] ~ /^[[:space:]]*$/) from++
      while (to >= from && buf[to] ~ /^[[:space:]]*$/) to--
      for (i = from; i <= to; i++) print buf[i]
    }'
}

# Workflow-command escaping (as in @actions/core): data escapes % CR LF,
# properties also : and ,.
escape_data() {
  local s="${1//%/%25}"
  s="${s//$'\r'/%0D}"
  printf '%s' "${s//$'\n'/%0A}"
}
escape_property() {
  local s
  s=$(escape_data "$1")
  s="${s//:/%3A}"
  printf '%s' "${s//,/%2C}"
}

summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
printed=0
while IFS= read -r job; do
  [ -z "$job" ] && continue
  name=$(jq -r '.name' <<< "$job")
  id=$(jq -r '.id' <<< "$job")
  conclusion=$(jq -r '.conclusion' <<< "$job")
  url=$(jq -r '.html_url' <<< "$job")
  step=$(jq -r '.step' <<< "$job")

  if [ "$printed" -eq 0 ]; then
    echo
    echo "Why it failed:"
    { echo "### Why CI failed"; echo; } >> "$summary"
  fi
  printed=1

  where="$name"
  [ -n "$step" ] && where="$name → step \"$step\""
  echo
  echo "✗ $where ($conclusion)"
  echo "  $url"
  { echo "#### ✗ [$name]($url)"; [ -n "$step" ] && echo "Failed step: **$step**"; echo; } >> "$summary"

  # What the failed step printed: from its first error line (or its last
  # lines, when it wrote none) up to the "Process completed" line every failed
  # step ends with. Falls back to the job's error annotations.
  details=$(gh api "repos/$repo/actions/jobs/$id/logs" 2>/dev/null | step_output)
  if [ -z "$details" ]; then
    details=$(gh api "repos/$repo/check-runs/$id/annotations?per_page=50" \
      --jq '.[] | select(.annotation_level == "failure") | .message
            | select(test("^Process completed with exit code [0-9]+\\.?$") | not)' 2>/dev/null) || details=""
  fi
  if [ -z "$details" ]; then
    echo "  (no error output found; see the step log at the link above)"
    continue
  fi
  sed 's/^/  | /' <<< "$details"
  # Repeat the first line as an annotation, so it shows on the PR's checks
  # page and the run summary without opening any log.
  # The text comes from job logs, so escape it as workflow-command data: it
  # can then only ever be this annotation's message, never a command.
  echo "::error title=$(escape_property "$name failed")::$(escape_data "$(head -n1 <<< "$details")")"
  # A fence longer than any backtick run in the text, so log lines cannot
  # close it and turn into summary markdown.
  fence='```'
  while grep -qF -- "$fence" <<< "$details"; do fence="$fence\`"; done
  { echo "$fence"; echo "$details"; echo "$fence"; } >> "$summary"
done <<< "$jobs_json"

if [ "$printed" -eq 0 ]; then
  echo "(No failed job found in this run attempt to explain.)"
fi
exit 0
