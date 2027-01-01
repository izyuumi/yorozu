#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
tmp=$(mktemp -d)
tmp=$(cd "$tmp" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin" "$tmp/ci" "$tmp/runner"
cp "$here/macos-notarize-dmg.sh" "$tmp/ci/"
export FIXTURE_LOG="$tmp/log" RUNNER_TEMP="$tmp/runner"
export ASC_KEY_P8=Zml4dHVyZQ== ASC_KEY_ID=fixture ASC_ISSUER_ID=fixture APPLE_SIGNING_IDENTITY=fixture

cat > "$tmp/bin/ditto" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
[ "$1 $2 $3" = '-c -k --keepParent' ]
[ -d "$4" ] && [ ! -e "$4/fixture-ticket" ]
: > "$5"
echo zip-app >> "$FIXTURE_LOG"
STUB
cat > "$tmp/bin/xcrun" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [ "$1 $2" = 'notarytool submit' ]; then
  file=$3
  [ -f "$file" ]
  case "$file" in
    *.zip) stage=app ;;
    *.dmg) stage=dmg; grep -qx signed-dmg "$FIXTURE_LOG" ;;
    *) exit 9 ;;
  esac
  echo "submit-$stage" >> "$FIXTURE_LOG"
  if [ "${FAIL_STAGE:-}" = "submit-$stage" ]; then
    echo '{"status":"Invalid","id":"fixture"}'
  else
    echo '{"status":"Accepted","id":"fixture"}'
  fi
elif [ "$1 $2" = 'notarytool log' ]; then
  echo log-rejected >> "$FIXTURE_LOG"
elif [ "$1 $2" = 'stapler staple' ]; then
  case "$3" in
    *.app) echo staple-app >> "$FIXTURE_LOG"; : > "$3/fixture-ticket" ;;
    *.dmg) echo staple-dmg >> "$FIXTURE_LOG"; printf stapled >> "$3" ;;
    *) exit 9 ;;
  esac
elif [ "$1 $2" = 'stapler validate' ]; then
  case "$3" in
    *.app) [ -f "$3/fixture-ticket" ]; echo validate-app >> "$FIXTURE_LOG" ;;
    *.dmg) grep -q stapled "$3"; echo validate-dmg >> "$FIXTURE_LOG" ;;
    *) exit 9 ;;
  esac
else
  exit 9
fi
STUB
cat > "$tmp/bin/codesign" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  --force) printf signed >> "${@: -1}"; echo signed-dmg >> "$FIXTURE_LOG" ;;
  --verify) grep -q signed "${@: -1}"; echo verify-signature >> "$FIXTURE_LOG" ;;
  *) exit 9 ;;
esac
STUB
cat > "$tmp/bin/spctl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "${@: -1}" in
  *.app) [ -f "${@: -1}/fixture-ticket" ]; echo assess-app >> "$FIXTURE_LOG" ;;
  *.dmg) grep -q stapled "${@: -1}"; echo assess-dmg >> "$FIXTURE_LOG" ;;
  *) exit 9 ;;
esac
STUB
cat > "$tmp/ci/macos-dmg-template.sh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  replace) [ -f "$3/fixture-ticket" ]; printf 'embedded-stapled-app' > "$4"; echo recreate-dmg >> "$FIXTURE_LOG" ;;
  verify) grep -q 'embedded-stapled-appsignedstapled' "$2"; echo verify-embedded >> "$FIXTURE_LOG"; [ "${FAIL_STAGE:-}" != verify-embedded ] ;;
  *) exit 9 ;;
esac
STUB
chmod +x "$tmp/bin/"*
export PATH="$tmp/bin:$PATH"

run_case() {
  local failure=$1 expected_status=$2 actual_status=0
  mkdir "$tmp/Yorozu.app"
  printf 'original template' > "$tmp/Yorozu.dmg"
  : > "$FIXTURE_LOG"
  FAIL_STAGE="$failure" bash "$tmp/ci/macos-notarize-dmg.sh" "$tmp/Yorozu.app" "$tmp/Yorozu.dmg" || actual_status=$?
  [ "$actual_status" -eq "$expected_status" ]
  if [ "$expected_status" -eq 0 ]; then
    [ "$(cat "$tmp/Yorozu.dmg")" = embedded-stapled-appsignedstapled ]
  else
    [ "$(cat "$tmp/Yorozu.dmg")" = 'original template' ]
  fi
  [ -z "$(find "$RUNNER_TEMP" -mindepth 1 -print)" ]
  rm -rf "$tmp/Yorozu.app"
}

run_case '' 0
cat > "$tmp/expected" <<'ORDER'
zip-app
submit-app
staple-app
validate-app
assess-app
recreate-dmg
signed-dmg
verify-signature
submit-dmg
staple-dmg
validate-dmg
assess-dmg
verify-embedded
ORDER
diff -u "$tmp/expected" "$FIXTURE_LOG"
echo 'ok - app is notarized and stapled before final DMG is recreated and independently notarized'
run_case submit-app 1
[ "$(cat "$FIXTURE_LOG")" = $'zip-app\nsubmit-app\nlog-rejected' ]
echo 'ok - rejected app notarization cannot alter original template or proceed'
run_case submit-dmg 1
if grep -qE '^(staple-dmg|verify-embedded)$' "$FIXTURE_LOG"; then exit 1; fi
echo 'ok - rejected DMG notarization preserves original template'
run_case verify-embedded 1
[ "$(tail -1 "$FIXTURE_LOG")" = verify-embedded ]
echo 'ok - failed mounted app validation preserves original template'
