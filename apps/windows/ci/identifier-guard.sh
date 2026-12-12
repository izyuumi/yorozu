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
scan_identifiers "$swift_service|$updates" -- . ':!ci/attach-beta.test.sh'
scan_identifiers "$swift_service|SUFeedUR[L]" -- ci/attach-beta.test.sh
scan_identifiers 'SWIFT_KEYCHAIN_SERVIC[E]|MacKeychainReader::productio[n]|Importer::productio[n]' -- .
