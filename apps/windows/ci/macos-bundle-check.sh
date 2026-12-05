#!/usr/bin/env bash
set -euo pipefail

plist="${1:?usage: macos-bundle-check.sh path/to/Yorozu.app}/Contents/Info.plist"
if ! plutil -extract CFBundleIdentifier raw -expect string -n -o - -- "$plist" |
  cmp -s - <(printf '%s' to.yumi.yorozu.desktop); then
  echo "Expected CFBundleIdentifier to.yumi.yorozu.desktop" >&2
  exit 1
fi

xml=$(plutil -convert xml1 -o - -- "$plist")
if grep -E '^[[:space:]]*<key>(SU|CFBundleURLTypes</key>)' <<<"$xml" >&2; then
  echo "Info.plist contains a forbidden update or URL scheme key" >&2
  exit 1
fi
