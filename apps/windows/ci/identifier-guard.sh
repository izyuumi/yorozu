#!/usr/bin/env bash
# Fail if the desktop tree names the Swift Keychain service or a Sparkle feed.
# ci/attach-beta.test.sh is excluded: it mentions the Sparkle feed name only to
# prove Windows attach never uploads Mac update assets. Character classes keep
# this file from matching the pattern.
set -euo pipefail
cd "$(dirname "$0")/.."
code=0
pattern='to\.yumi\.yorozu\.ios|SUFeedUR[L]|appcas[t]'
if command -v rg >/dev/null 2>&1; then
  rg -n --glob '!**/target/**' --glob '!**/node_modules/**' --glob '!ci/attach-beta.test.sh' "$pattern" . || code=$?
else
  grep -rInE "$pattern" --exclude-dir=target --exclude-dir=node_modules --exclude=attach-beta.test.sh . || code=$?
fi
case $code in
  0) echo "desktop tree contains a reserved identifier" >&2; exit 1 ;;
  1) ;;
  *) echo "identifier scan failed" >&2; exit 1 ;;
esac
