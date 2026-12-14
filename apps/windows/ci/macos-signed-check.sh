#!/usr/bin/env bash
set -euo pipefail

expected_team_id=AN5KM8QGEF

usage() {
  echo "usage: macos-signed-check.sh [--skip-signature] <path-to-app>" >&2
  exit 2
}

skip_signature=0
app=
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-signature) skip_signature=1; shift ;;
    -h|--help) usage ;;
    --) shift; break ;;
    -*) usage ;;
    *)
      [ -z "$app" ] || usage
      app=$1
      shift
      ;;
  esac
done
if [ $# -gt 0 ]; then
  [ -z "$app" ] && [ $# -eq 1 ] || usage
  app=$1
fi
[ -n "$app" ] || usage

if [ ! -d "$app" ]; then
  echo "macos-signed-check: app bundle not found: $app" >&2
  exit 1
fi
plist="$app/Contents/Info.plist"
if [ ! -f "$plist" ]; then
  echo "macos-signed-check: Info.plist not found: $plist" >&2
  exit 1
fi

if ! xml=$(plutil -convert xml1 -o - "$plist" 2>&1); then
  echo "macos-signed-check: invalid Info.plist: $xml" >&2
  exit 1
fi

bad=0
flag() {
  echo "macos-signed-check: $1" >&2
  bad=1
}

if ! bundle_id=$(plutil -extract CFBundleIdentifier raw -o - "$plist" 2>/dev/null); then
  bundle_id=
fi
if [ "$bundle_id" != "to.yumi.yorozu.desktop" ]; then
  flag "CFBundleIdentifier must be to.yumi.yorozu.desktop (got '${bundle_id:-<missing>}')"
fi

su_keys=$(grep -E '<key>SU[^<]*</key>' <<<"$xml" || true)
if [ -n "$su_keys" ]; then
  flag "Info.plist contains forbidden SU* keys: $(printf '%s' "$su_keys" | tr '\n' ' ')"
fi

if grep -qE '<key>CFBundleURLTypes</key>' <<<"$xml"; then
  flag "Info.plist contains forbidden CFBundleURLTypes"
fi

if [ "$skip_signature" -eq 0 ]; then
  if ! verify_out=$(codesign --verify --deep --strict "$app" 2>&1); then
    flag "codesign --verify failed: $verify_out"
  fi

  if ! sign_info=$(codesign -dvv "$app" 2>&1); then
    flag "codesign -dvv failed: $sign_info"
  else
    if ! grep -qE '^Authority=.*Developer ID Application' <<<"$sign_info"; then
      flag "codesign authority does not contain Developer ID Application"
    fi
    team_lines=$(awk '/^TeamIdentifier=/ { sub(/\r$/, ""); print }' <<<"$sign_info")
    if [ "$team_lines" != "TeamIdentifier=$expected_team_id" ]; then
      flag "codesign TeamIdentifier must be $expected_team_id and occur exactly once"
    fi
    if ! grep -qE 'flags=0x[0-9a-fA-F]+\(([^)]*,)?runtime(,[^)]*)?\)' <<<"$sign_info"; then
      flag "codesign signature does not enable hardened runtime"
    fi
  fi

  ent_err=$(mktemp)
  trap 'rm -f "${ent_err:-}"' EXIT
  if ! ent_xml=$(codesign -d --entitlements - --xml "$app" 2>"$ent_err"); then
    flag "codesign --entitlements failed: $(cat "$ent_err")"
  else
    if ! plutil -convert json -o - - <<<"$ent_xml" | jq -es '
      . == [{
        "com.apple.security.device.audio-input": true,
        "com.apple.security.network.client": true
      }]' >/dev/null; then
      flag "entitlements must contain only audio-input and network.client, both Boolean true"
    fi
    if grep -qE 'keychain-access-groups' <<<"$ent_xml"; then
      flag "entitlements contain forbidden keychain-access-groups"
    fi
    if grep -qE 'application-groups' <<<"$ent_xml"; then
      flag "entitlements contain forbidden application-groups"
    fi
    if grep -qE 'com\.apple\.security\.app-sandbox' <<<"$ent_xml"; then
      flag "entitlements contain forbidden com.apple.security.app-sandbox"
    fi
  fi
fi

if [ "$bad" -ne 0 ]; then
  exit 1
fi
echo "ok"
