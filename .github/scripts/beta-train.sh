#!/usr/bin/env bash
set -euo pipefail

train=0.19.0

check_train() {
  local stable=$1 resolved=$2 active=$3 v
  local semver='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]?)\.(0|[1-9][0-9]?)$'
  for v in "$stable" "$resolved" "$active"; do
    [[ $v =~ $semver ]] || { echo "Invalid beta version input" >&2; return 1; }
  done
  if [[ $resolved != "$active" || $stable == "$active" ]] ||
     ! printf '%s\n' "$stable" "$active" | LC_ALL=C sort -c -t. -k1,1n -k2,2n -k3,3n; then
    echo "Expected active beta $active, got $resolved (stable $stable)" >&2
    return 1
  fi
  printf '%s\n' "$resolved"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  cd "$(dirname "$0")/../.."
  if [[ $GITHUB_REF != refs/heads/main && ! ( ${1:-} == --windows && $GITHUB_REF == "refs/tags/v$train-beta" ) ]]; then
    echo "Unexpected beta ref" >&2
    exit 1
  fi
  if [[ $(git rev-parse HEAD) != "$GITHUB_SHA" ||
        $(git rev-parse refs/remotes/origin/main) != "$GITHUB_SHA" ]]; then
    echo "Expected the current main checkout" >&2
    exit 1
  fi
  stable=$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-*' HEAD)
  resolved=$(sh scripts/version.sh)
  check_train "${stable#v}" "$resolved" "$train"
fi
