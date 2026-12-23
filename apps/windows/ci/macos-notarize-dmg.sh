#!/usr/bin/env bash
set -euo pipefail
umask 077
[ "$#" -eq 2 ] || { echo 'usage: macos-notarize-dmg.sh APP DMG_TEMPLATE' >&2; exit 2; }
app=$1 dmg=$2
if [ -z "${ASC_KEY_P8:-}" ] || [ -z "${ASC_KEY_ID:-}" ] || [ -z "${ASC_ISSUER_ID:-}" ] || [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  echo 'ASC_KEY_P8, ASC_KEY_ID, ASC_ISSUER_ID and APPLE_SIGNING_IDENTITY must be set' >&2
  exit 1
fi
here=$(cd "$(dirname "$0")" && pwd -P)
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/yorozu-notarize-dmg.XXXXXX")
trap 'rm -rf "$work"' EXIT
auth_key="$work/AuthKey.p8"
printf '%s' "$ASC_KEY_P8" | base64 -d > "$auth_key"

notarize() {
  local file=$1 result status sub_id try
  for try in 1 2 3; do
    if result=$(xcrun notarytool submit "$file" \
      --key "$auth_key" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID" --wait --output-format json); then
      status=$(jq -r '.status // empty' <<<"$result")
      sub_id=$(jq -r '.id // empty' <<<"$result")
      echo "notarytool status: ${status:-unknown} (id: ${sub_id:-unknown})"
      if [ "$status" = Accepted ]; then return 0; fi
      if [ -n "$sub_id" ]; then
        xcrun notarytool log "$sub_id" --key "$auth_key" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID" || true
      fi
      return 1
    fi
    if [ "$try" -eq 3 ]; then return 1; fi
    sleep 60
  done
  return 1
}

zip="$work/Yorozu.zip"
final="$work/Yorozu.dmg"
ditto -c -k --keepParent "$app" "$zip"
notarize "$zip"
xcrun stapler staple "$app"
xcrun stapler validate "$app"
spctl -a -vv "$app"
bash "$here/macos-dmg-template.sh" replace "$dmg" "$app" "$final"
codesign --force --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$final"
codesign --verify --strict --verbose=2 "$final"
notarize "$final"
rm -f "$auth_key"
xcrun stapler staple "$final"
xcrun stapler validate "$final"
spctl -a -vv -t open --context context:primary-signature "$final"
bash "$here/macos-dmg-template.sh" verify "$final"
mv -f "$final" "$dmg"
