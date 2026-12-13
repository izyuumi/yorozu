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

squash=ae1634803f2a32537eda5876e8770e8dd49dcf47
host=e464b91db4c32c34463e5aa6d54a3a356bcb6913
check_route "$squash" "$squash^" publish=true
check_route "$squash^" "$squash^^" publish=true
check_route "$host" "$host^" publish=false
check_route "$host" "$host^^" 'A host-only release marker requires a single reviewed host/browser commit.' 1

(
  objects=$(mktemp -d)
  trap 'rm -rf "$objects"' EXIT
  alternates=$(git rev-parse --path-format=absolute --git-path objects)
  export GIT_OBJECT_DIRECTORY="$objects" GIT_ALTERNATE_OBJECT_DIRECTORIES="$alternates"
  before=$(git rev-parse "$squash^")
  message=$(git show -s --format=%B "$squash")
  mixed=$(printf '%s\n\nRelease-Target: host-only\n' "$message" |
    git -c user.name=Fixture -c user.email=fixture@example.invalid commit-tree "$squash^{tree}" -p "$before")
  [[ $(git show -s --format='%(trailers:key=Release-Target,valueonly,unfold)' "$mixed") == host-only ]]
  [[ $(git rev-list --count "$before..$mixed") == 1 ]]
  files=$(git diff --name-only --no-renames "$before" "$mixed")
  grep -Fxq 'plugins/openclaw-yorozu/README.md' <<< "$files"
  grep -Fxq 'docs/ios-relay-contract.md' <<< "$files"
  check_route "$mixed" "$before" 'A host-only release marker requires a single reviewed host/browser commit.' 1
)
echo "Mac release route cases passed"
