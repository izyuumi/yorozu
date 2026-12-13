#!/usr/bin/env bash
set -euo pipefail

root=${VERIFY_LOCALE_ROOT:?}
devices="$root/devices"
sim=(xcrun simctl --set "$devices")
name="yorozu-ci-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}-locale"

bounded_simctl() {
  local seconds=$1
  shift
  printf 'simctl %s (%s s)\n' "$*" "$seconds" >&2
  /usr/bin/perl -e 'alarm shift; exec @ARGV or die "exec failed\n"' "$seconds" "${sim[@]}" "$@"
}

if [[ ${1:-} == cleanup ]]; then
  [[ -d "$devices" ]] || exit 0
  inventory=$(bounded_simctl 10 list devices -j)
  udids=$(jq -er --arg name "$name" '[.devices[][] | select(.name == $name) | .udid] | join("\n")' <<< "$inventory")
  status=0
  while IFS= read -r udid; do
    [[ -n "$udid" ]] || continue
    bounded_simctl 90 shutdown "$udid" || true
    bounded_simctl 90 delete "$udid" || status=1
  done <<< "$udids"
  exit "$status"
fi

mkdir -m 700 "$devices"
type=com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro-Max
runtime=$("${sim[@]}" list runtimes available -j | jq -er --arg type "$type" '
  [.runtimes[] | select(.platform == "iOS" and any(.supportedDeviceTypes[]?; .identifier == $type))]
  | sort_by(.version | split(".") | map(tonumber? // 0)) | last.identifier // empty')
udid=$("${sim[@]}" create "$name" "$type" "$runtime")
[[ "$udid" =~ ^[0-9a-fA-F-]{36}$ ]]
prefs="$devices/$udid/data/Library/Preferences/.GlobalPreferences.plist"
mkdir -p "$(dirname "$prefs")"
[[ -e "$prefs" ]] || plutil -create binary1 "$prefs"
plutil -replace AppleLanguages -json '["en-US"]' "$prefs"
plutil -replace AppleLocale -string en_US "$prefs"

bounded_simctl 420 bootstatus "$udid" -b
language=$("${sim[@]}" spawn "$udid" defaults read -g AppleLanguages | plutil -extract 0 raw -o - -)
locale=$("${sim[@]}" spawn "$udid" defaults read -g AppleLocale)
printf 'First boot %s: AppleLanguages[0]=%s AppleLocale=%s\n' "$udid" "$language" "$locale"
[[ "$language" == en-US && "$locale" == en_US ]]
