#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
workflow=.github/workflows/release-mac.yml
route=$(ruby -ryaml -e 'puts YAML.load_file(ARGV[0]).fetch("jobs").fetch("route").fetch("steps").find { |s| s["id"] == "route" }.fetch("run")' "$workflow")
export GITHUB_OUTPUT
GITHUB_OUTPUT=$(mktemp)
trap 'rm -f "$GITHUB_OUTPUT"' EXIT

check_route() {
  local sha=$1 before=$2 expected=$3 result status=0
  git cat-file -e "$sha^{commit}"
  : > "$GITHUB_OUTPUT"
  result=$(BEFORE="$before" GITHUB_SHA="$sha" GITHUB_EVENT_NAME=push bash -e -o pipefail -c "$route" 2>&1) || status=$?
  if [[ $status == 0 ]]; then
    result=$(cat "$GITHUB_OUTPUT")
  fi
  if [[ $status != "${4:-0}" || "$result" != "$expected" ]]; then
    echo "FAIL $before..$sha: expected '$expected' (exit ${4:-0}), got '$result' (exit $status)" >&2
    exit 1
  fi
}

# Full history in release-guards supplies the exact public squash messages.
squash=ae1634803f2a32537eda5876e8770e8dd49dcf47 # #866, inherited marker between bullets
host=e464b91db4c32c34463e5aa6d54a3a356bcb6913   # #925, final trailer and plugin-only diff
check_route "$squash" "$squash^" publish=true
check_route "$squash^" "$squash^^" publish=true  # #941, no marker
check_route "$host" "$host^" publish=false
check_route "$host" "$host^^" 'A host-only release marker requires a single reviewed host/browser commit.' 1
echo "Mac release route cases passed"
