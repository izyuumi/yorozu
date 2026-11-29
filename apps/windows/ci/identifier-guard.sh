#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
scan_identifiers() {
  local code=0
  git grep -nE "$@" || code=$?
  case $code in
    0) echo "desktop tree contains a reserved identifier" >&2; exit 1 ;;
    1) ;;
    *) echo "identifier scan failed" >&2; exit 1 ;;
  esac
}

pattern='to\.yumi\.yorozu\.ios|SUFeedUR[L]'
scan_identifiers "$pattern|appcas[t]" -- . ':!ci/attach-beta.test.sh'
scan_identifiers "$pattern" -- ci/attach-beta.test.sh
