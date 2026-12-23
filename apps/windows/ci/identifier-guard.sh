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

swift_service='to\.yumi\.yorozu\.ios'
updates='SUFeedUR[L]|appcas[t]'
scan_identifiers "$swift_service|$updates" -- . ':!ci/attach-beta.test.sh' ':!core/src/import_macos.rs'
scan_identifiers "$swift_service|SUFeedUR[L]" -- ci/attach-beta.test.sh
scan_identifiers "$updates" -- core/src/import_macos.rs
scan_identifiers 'SWIFT_KEYCHAIN_SERVIC[E]|(^|[^[:alnum:]_])productio[n][[:space:]]*\(' -- conformance ':(glob)**/test/**' ':(glob)**/tests/**' ':(glob)**/*.test.*'

matches=$(git grep -nE "$swift_service" -- core/src/import_macos.rs || true)
if [[ -n "$matches" ]]; then
  line_count=$(printf '%s\n' "$matches" | wc -l | tr -d ' ')
  if [[ "$line_count" -gt 1 ]]; then
    echo "core/src/import_macos.rs may name the Swift Keychain service only once" >&2
    exit 1
  fi
  if printf '%s\n' "$matches" | grep -qvE '^(apps/windows/)?core/src/import_macos\.rs:[0-9]+:pub const SWIFT_KEYCHAIN_SERVICE: &str = "to\.yumi\.yorozu\.ios";$'; then
    echo "unexpected Swift Keychain service reference in core/src/import_macos.rs" >&2
    exit 1
  fi
fi
