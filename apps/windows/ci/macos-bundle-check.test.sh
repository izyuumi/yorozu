#!/usr/bin/env bash
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/macos-bundle-check.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
app="$tmp/Yorozu.app"
plist="$app/Contents/Info.plist"
mkdir -p "$(dirname "$plist")"

fixture() {
  printf '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>%s</string>%s</dict></plist>\n' \
    "$1" "${2-}" >"$plist"
}

reject() {
  local output
  if output=$(bash "$script" "$app" 2>&1) || [[ "$output" != *"$1"* ]]; then
    echo "FAIL - expected rejection mentioning $1, got: $output" >&2
    exit 1
  fi
  echo "ok - rejects $1"
}

fixture to.yumi.yorozu.desktop '<key>Example</key><string>SUExample</string>'
bash "$script" "$app"
echo "ok - accepts desktop bundle"

fixture to.yumi.yorozu
reject CFBundleIdentifier

fixture $'to.yumi.yorozu.desktop\n'
reject CFBundleIdentifier

fixture to.yumi.yorozu.desktop '<key>SUExample</key><true/>'
reject SUExample

fixture to.yumi.yorozu.desktop '<key>CFBundleURLTypes</key><array/>'
plutil -convert binary1 -- "$plist"
reject CFBundleURLTypes
