#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
source .github/scripts/beta-train.sh

reject() {
  local out
  if out=$(check_train "$@" 2>/dev/null) || [[ -n $out ]]; then
    echo "Unexpected beta for $*: $out" >&2
    exit 1
  fi
}

[[ $(check_train 0.19.0 0.20.0 "$train") == 0.20.0 ]]
reject 0.19.0 0.19.1 "$train"
reject 0.19.0 0.21.0 "$train"
reject 0.20.0 0.20.0 "$train"
reject 0.21.0 0.20.0 "$train"
for invalid in '' 0.020.0 0.100.0 0.20.100 v0.20.0 0.20.0-beta '0.20.0 ' $'0.20.0\nBUILD=2'; do
  reject 0.19.0 "$invalid" "$invalid"
  reject "$invalid" 0.20.0 "$train"
done
echo "Beta train checks passed"
