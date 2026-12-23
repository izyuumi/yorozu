#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
tmp=$(mktemp -d)
tmp=$(cd "$tmp" && pwd -P)
mount="$tmp/mount"
mkdir "$mount" "$tmp/runner" "$tmp/stage" "$tmp/new"
export RUNNER_TEMP="$tmp/runner"
attached=0
cleanup() {
  local status=$?
  trap - EXIT
  if [ "$attached" -eq 1 ]; then
    if ! hdiutil detach "$mount"; then
      echo "fixture detach failed; keeping $tmp" >&2
      exit 1
    fi
  fi
  rm -rf "$tmp"
  exit "$status"
}
trap cleanup EXIT

attach() {
  hdiutil attach "$1" -nobrowse -noautoopen -mountpoint "$mount" "${@:2}"
  attached=1
}
detach() {
  hdiutil detach "$mount"
  attached=0
}

mkdir -p "$tmp/stage/Yorozu.app/Contents" "$tmp/new/Yorozu.app/Contents"
printf old > "$tmp/stage/Yorozu.app/Contents/marker"
printf updated > "$tmp/new/Yorozu.app/Contents/marker"
xattr -w com.yorozu.synthetic-ticket fixture-ticket "$tmp/new/Yorozu.app/Contents/marker"
printf 'synthetic resource fork' > "$tmp/new/Yorozu.app/Contents/marker/..namedfork/rsrc"
ln -s /Applications "$tmp/stage/Applications"
hdiutil create -fs HFS+ -volname 'Yorozu Synthetic Fixture' -srcfolder "$tmp/stage" -format UDRW "$tmp/rw.dmg"
attach "$tmp/rw.dmg"
base64 -d < "$here/fixtures/synthetic-dmg-layout.dsstore.gz.b64" | gzip -dc > "$mount/.DS_Store"
[ "$(shasum -a 256 "$mount/.DS_Store" | awk '{print $1}')" = 6924b42130666f0316cc5e38a43d0d260e97d9d8f4c7939ff73c7f012aca643e ]
cp "$here/../app/src-tauri/icons/icon.icns" "$mount/.VolumeIcon.icns"
mkdir "$mount/.background"
printf 'synthetic background bytes' > "$mount/.background/fixture"
detach
hdiutil convert "$tmp/rw.dmg" -format UDZO -o "$tmp/template.dmg"
template_hash=$(shasum -a 256 "$tmp/template.dmg")
mkdir "$tmp/original-layout"
attach "$tmp/template.dmg" -readonly
for entry in .DS_Store .VolumeIcon.icns; do
  [ -f "$mount/$entry" ]
  cp "$mount/$entry" "$tmp/original-layout/$entry"
done
[ "$(shasum -a 256 "$mount/.DS_Store" | awk '{print $1}')" = 6924b42130666f0316cc5e38a43d0d260e97d9d8f4c7939ff73c7f012aca643e ]
[ "$(cat "$mount/.background/fixture")" = 'synthetic background bytes' ]
detach
bash "$here/macos-dmg-template.sh" replace "$tmp/template.dmg" "$tmp/new/Yorozu.app" "$tmp/final.dmg"
[ "$(shasum -a 256 "$tmp/template.dmg")" = "$template_hash" ]
[ "$(hdiutil imageinfo -plist "$tmp/final.dmg" | plutil -extract Format raw -o - -)" = UDZO ]
attach "$tmp/final.dmg" -readonly
info=$(diskutil info -plist "$mount")
[ "$(plutil -extract VolumeName raw -o - - <<<"$info")" = 'Yorozu Synthetic Fixture' ]
[ "$(plutil -extract Writable raw -o - - <<<"$info")" = false ]
[ "$(readlink "$mount/Applications")" = /Applications ]
for entry in .DS_Store .VolumeIcon.icns; do
  cmp "$tmp/original-layout/$entry" "$mount/$entry"
done
[ "$(cat "$mount/.background/fixture")" = 'synthetic background bytes' ]
[ "$(cat "$mount/Yorozu.app/Contents/marker")" = updated ]
[ "$(xattr -p com.yorozu.synthetic-ticket "$mount/Yorozu.app/Contents/marker")" = fixture-ticket ]
[ "$(cat "$mount/Yorozu.app/Contents/marker/..namedfork/rsrc")" = 'synthetic resource fork' ]
detach
[ -z "$(find "$RUNNER_TEMP" -mindepth 1 -print)" ]
echo 'ok - read-only final image preserves volume, format, Finder layout, Applications link, updated app, xattr and resource fork'

final_hash=$(shasum -a 256 "$tmp/final.dmg")
if bash "$here/macos-dmg-template.sh" replace "$tmp/template.dmg" "$tmp/new/Yorozu.app" "$tmp/final.dmg"; then exit 1; fi
[ "$(shasum -a 256 "$tmp/final.dmg")" = "$final_hash" ]
[ -z "$(find "$RUNNER_TEMP" -mindepth 1 -print)" ]
echo 'ok - existing output cannot be replaced'


invalid_layout_failures=0
mkdir "$tmp/no-signing"
export SIGNING_COMMAND_REACHED="$tmp/signing-command-reached"
cat > "$tmp/no-signing/xcrun" <<'EOF'
#!/bin/bash
touch "$SIGNING_COMMAND_REACHED"
exit 1
EOF
chmod +x "$tmp/no-signing/xcrun"
check_invalid_applications() {
  local name=$1 image="$tmp/$1.dmg" output="$tmp/$1-output.dmg" log="$tmp/$1.log" before
  hdiutil convert "$tmp/rw.dmg" -format UDZO -o "$image"
  before=$(shasum -a 256 "$image")
  if bash "$here/macos-dmg-template.sh" replace "$image" "$tmp/new/Yorozu.app" "$output" > "$log" 2>&1; then
    echo "not ok - accepted $name template" >&2
    invalid_layout_failures=$((invalid_layout_failures + 1))
  else
    [ ! -e "$output" ]
    grep -F 'expected Applications symlink to /Applications in DMG' "$log"
    echo "ok - rejects $name template before replacement"
    if PATH="$tmp/no-signing:$PATH" bash "$here/macos-dmg-template.sh" verify "$image" > "$log" 2>&1; then exit 1; fi
    grep -F 'expected Applications symlink to /Applications in DMG' "$log"
    [ ! -e "$tmp/signing-command-reached" ]
    echo "ok - rejects $name image before embedded signature verification"
  fi
  [ "$(shasum -a 256 "$image")" = "$before" ]
  [ -z "$(find "$RUNNER_TEMP" -mindepth 1 -print)" ]
}

attach "$tmp/rw.dmg"
rm "$mount/Applications"
ln -s /__yorozu_synthetic_wrong_target__ "$mount/Applications"
detach
check_invalid_applications wrong-target
attach "$tmp/rw.dmg"
rm "$mount/Applications"
mkdir "$mount/Applications"
detach
check_invalid_applications nonsymlink
attach "$tmp/rw.dmg"
rmdir "$mount/Applications"
ln -s $'/Applications\n' "$mount/Applications"
detach
check_invalid_applications trailing-newline
[ "$invalid_layout_failures" -eq 0 ]

attach "$tmp/rw.dmg"
rm "$mount/Applications"
ln -s /Applications "$mount/Applications"
detach
attach "$tmp/rw.dmg"
rm -rf "$mount/Yorozu.app"
detach
hdiutil convert "$tmp/rw.dmg" -format UDZO -o "$tmp/invalid.dmg"
if bash "$here/macos-dmg-template.sh" replace "$tmp/invalid.dmg" "$tmp/new/Yorozu.app" "$tmp/invalid-output.dmg"; then exit 1; fi
[ ! -e "$tmp/invalid-output.dmg" ]
[ -z "$(find "$RUNNER_TEMP" -mindepth 1 -print)" ]
echo 'ok - missing template app rejects and detaches private image'
