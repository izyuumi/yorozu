#!/usr/bin/env bash
set -euo pipefail

mode=${1-}
case "$mode" in
  replace) [ "$#" -eq 4 ] || exit 2 ;;
  verify) [ "$#" -eq 2 ] || exit 2 ;;
  *) echo 'usage: macos-dmg-template.sh replace TEMPLATE APP OUTPUT | verify DMG' >&2; exit 2 ;;
esac
here=$(cd "$(dirname "$0")" && pwd -P)
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/yorozu-dmg-image.XXXXXX")
work=$(cd "$work" && pwd -P)
mount="$work/mount"
mkdir "$mount"
attached=0
cleanup() {
  local status=$?
  trap - EXIT
  if [ "$attached" -eq 1 ]; then
    if ! hdiutil detach "$mount"; then
      echo "DMG detach failed; keeping $work for cleanup" >&2
      exit 1
    fi
  fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

attach() {
  local image=$1 writable=$2 info
  local args=(-nobrowse -noautoopen -mountpoint "$mount")
  if [ "$writable" = false ]; then args+=(-readonly); fi
  if hdiutil attach "$image" "${args[@]}"; then
    attached=1
  else
    if info=$(diskutil info -plist "$mount" 2>/dev/null) &&
      [ "$(plutil -extract MountPoint raw -o - - <<<"$info" 2>/dev/null)" = "$mount" ]; then
      attached=1
    fi
    return 1
  fi
  info=$(diskutil info -plist "$mount")
  [ "$(plutil -extract MountPoint raw -o - - <<<"$info")" = "$mount" ]
  [ "$(plutil -extract Writable raw -o - - <<<"$info")" = "$writable" ]
  if [ ! -d "$mount/Yorozu.app" ] || [ -L "$mount/Yorozu.app" ]; then
    echo "expected Yorozu.app in DMG" >&2
    return 1
  fi
  if [ ! -L "$mount/Applications" ] ||
    ! /usr/bin/readlink -n "$mount/Applications" | cmp -s - <(printf '%s' /Applications); then
    echo "expected Applications symlink to /Applications in DMG" >&2
    return 1
  fi
}

detach() {
  hdiutil detach "$mount"
  attached=0
}

image_format() {
  hdiutil imageinfo -plist "$1" | plutil -extract Format raw -o - -
}

layout() {
  diskutil info -plist "$mount" | plutil -extract VolumeName raw -o - - || return 1
  (
    cd "$mount" || exit 1
    for entry in Applications .DS_Store .background .VolumeIcon.icns; do
      if [ -L "$entry" ]; then
        target=$(readlink "$entry") || exit 1
        printf '%s -> %s\n' "$entry" "$target"
      elif [ -f "$entry" ]; then
        shasum -a 256 "$entry" || exit 1
      elif [ -d "$entry" ]; then
        find "$entry" -type f -exec shasum -a 256 {} + | LC_ALL=C sort || exit 1
      else
        printf '%s absent\n' "$entry"
      fi
    done
  )
}

if [ "$mode" = replace ]; then
  template=$2 app=$3 output=$4
  if [ ! -f "$template" ] || [ ! -d "$app" ] || [ -L "$app" ] || [ -e "$output" ] || [ -L "$output" ]; then
    echo "expected template, app and a new output path" >&2
    exit 1
  fi
  format=$(image_format "$template")
  case "$format" in
    UDZO|ULFO|ULMO|UDRO|UDCO|UDBZ) ;;
    *) echo "unexpected DMG template format: $format" >&2; exit 1 ;;
  esac
  rw="$work/template.dmg"
  candidate="$work/final.dmg"
  attach "$template" false
  before=$(layout)
  detach
  hdiutil convert "$template" -format UDRW -o "$rw"
  attach "$rw" true
  after=$(layout)
  [ "$after" = "$before" ]
  rm -rf "$mount/Yorozu.app"
  ditto --rsrc --extattr --acl "$app" "$mount/Yorozu.app"
  after=$(layout)
  [ "$after" = "$before" ]
  detach
  hdiutil convert "$rw" -format "$format" -o "$candidate"
  [ "$(image_format "$candidate")" = "$format" ]
  attach "$candidate" false
  after=$(layout)
  [ "$after" = "$before" ]
  diff -qr "$app" "$mount/Yorozu.app"
  detach
  mv "$candidate" "$output"
else
  attach "$2" false
  xcrun stapler validate "$mount/Yorozu.app"
  bash "$here/macos-signed-check.sh" "$mount/Yorozu.app"
  detach
fi
