#!/usr/bin/env bash
set -euo pipefail

root=${VERIFY_LOCALE_ROOT:?}
devices="$root/devices"
sim=(xcrun simctl --set "$devices")
name="yorozu-ci-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}-locale"

if [[ ${1:-} == cleanup ]]; then
  [[ -d "$devices" ]] || exit 0
  udids=$("${sim[@]}" list devices -j | jq -r --arg name "$name" '.devices[][] | select(.name == $name) | .udid')
  while IFS= read -r udid; do
    [[ -z "$udid" ]] || "${sim[@]}" delete "$udid"
  done <<< "$udids"
  exit 0
fi

mkdir -m 700 "$devices"
type=com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro-Max
runtime=$("${sim[@]}" list runtimes available -j | jq -er --arg type "$type" '
  [.runtimes[] | select(.platform == "iOS" and any(.supportedDeviceTypes[]?; .identifier == $type))]
  | sort_by(.version | split(".") | map(tonumber)) | last.identifier // empty')
udid=$("${sim[@]}" create "$name" "$type" "$runtime")
[[ "$udid" =~ ^[0-9a-fA-F-]{36}$ ]]
prefs="$devices/$udid/data/Library/Preferences/.GlobalPreferences.plist"
mkdir -p "$(dirname "$prefs")"
[[ -e "$prefs" ]] || plutil -create binary1 "$prefs"
plutil -replace AppleLanguages -json '["en-US"]' "$prefs"
plutil -replace AppleLocale -string en_US "$prefs"

"${sim[@]}" bootstatus "$udid" -b
language=$("${sim[@]}" spawn "$udid" defaults read -g AppleLanguages | plutil -extract 0 raw -o - -)
locale=$("${sim[@]}" spawn "$udid" defaults read -g AppleLocale)
printf 'First boot %s: AppleLanguages[0]=%s AppleLocale=%s\n' "$udid" "$language" "$locale"
[[ "$language" == en-US && "$locale" == en_US ]]
