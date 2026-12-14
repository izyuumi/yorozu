#!/usr/bin/env bash
set -euo pipefail

ci="$(cd "$(dirname "$0")" && pwd)"
script="$ci/macos-signed-check.sh"
entitlements_file="$ci/macos-desktop.entitlements"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

failed=0
passed=0
ok() { echo "ok - $1"; passed=$((passed + 1)); }
fail() { echo "FAIL - $1" >&2; failed=$((failed + 1)); }

make_app() {
  local dir="$1"
  local id="$2"
  local extra="${3-}"
  rm -rf "$dir"
  mkdir -p "$dir/Contents"
  {
    printf '<?xml version="1.0" encoding="UTF-8"?>\n'
    printf '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    printf '<plist version="1.0">\n<dict>\n'
    if [ -n "$id" ]; then
      printf '\t<key>CFBundleIdentifier</key>\n\t<string>%s</string>\n' "$id"
    fi
    if [ -n "$extra" ]; then
      printf '%s\n' "$extra"
    fi
    printf '</dict>\n</plist>\n'
  } >"$dir/Contents/Info.plist"
}

expect() {
  local want=$1 name=$2 got=0
  shift 2
  out=$(bash "$script" "$@" 2>"$tmp/err") || got=$?
  err=$(cat "$tmp/err")
  if [ "$got" -eq "$want" ]; then
    ok "$name"
  else
    fail "$name: exit $got, wanted $want ($err)"
  fi
}

expect_err() {
  local pattern=$1 name=$2
  if grep -qE "$pattern" <<<"$err"; then
    ok "$name"
  else
    fail "$name: stderr did not match '$pattern' ($err)"
  fi
}

make_app "$tmp/good.app" "to.yumi.yorozu.desktop"
expect 0 "valid XML Info.plist passes with --skip-signature" --skip-signature "$tmp/good.app"
if [ "$out" = "ok" ]; then
  ok "valid run prints ok"
else
  fail "expected ok, got '$out'"
fi

make_app "$tmp/binary.app" "to.yumi.yorozu.desktop"
plutil -convert binary1 "$tmp/binary.app/Contents/Info.plist"
expect 0 "valid binary Info.plist passes with --skip-signature" --skip-signature "$tmp/binary.app"

make_app "$tmp/swift-id.app" "to.yumi.yorozu"
expect 1 "rejects Swift Mac bundle id" --skip-signature "$tmp/swift-id.app"
expect_err 'CFBundleIdentifier' "reports wrong CFBundleIdentifier"

make_app "$tmp/win-id.app" "to.yumi.yorozu.windows"
expect 1 "rejects Windows bundle id" --skip-signature "$tmp/win-id.app"
expect_err 'CFBundleIdentifier' "reports Windows CFBundleIdentifier"

make_app "$tmp/no-id.app" ""
expect 1 "rejects missing CFBundleIdentifier" --skip-signature "$tmp/no-id.app"
expect_err '<missing>' "reports missing CFBundleIdentifier"

mkdir -p "$tmp/plutil-bin"
cat >"$tmp/plutil-bin/plutil" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = "-extract" ]; then
  printf '%s: Could not extract value, error: No value at that key path or invalid key path: CFBundleIdentifier\n' "${!#}"
  exit 1
fi
exec /usr/bin/plutil "$@"
STUB
chmod +x "$tmp/plutil-bin/plutil"
PATH="$tmp/plutil-bin:$PATH" \
  expect 1 "rejects missing CFBundleIdentifier when plutil writes errors to stdout" --skip-signature "$tmp/no-id.app"
expect_err '<missing>' "reports missing CFBundleIdentifier when plutil writes errors to stdout"
if grep -qF 'Could not extract' <<<"$err"; then
  fail "stderr includes plutil extraction error ($err)"
else
  ok "stderr omits plutil extraction error"
fi

make_app "$tmp/su-key.app" "to.yumi.yorozu.desktop" $'\t<key>SUPublicEDKey</key>\n\t<string>abc</string>'
expect 1 "rejects SUPublicEDKey" --skip-signature "$tmp/su-key.app"
expect_err 'SU\*' "reports forbidden SU* key"

make_app "$tmp/su-auto.app" "to.yumi.yorozu.desktop" $'\t<key>SUEnableAutomaticChecks</key>\n\t<true/>'
expect 1 "rejects SUEnableAutomaticChecks" --skip-signature "$tmp/su-auto.app"
expect_err 'SU\*' "reports SUEnableAutomaticChecks"

make_app "$tmp/url-types.app" "to.yumi.yorozu.desktop" $'\t<key>CFBundleURLTypes</key>\n\t<array/>'
expect 1 "rejects CFBundleURLTypes" --skip-signature "$tmp/url-types.app"
expect_err 'CFBundleURLTypes' "reports forbidden CFBundleURLTypes"

mkdir -p "$tmp/malformed.app/Contents"
printf '<not-a-plist' >"$tmp/malformed.app/Contents/Info.plist"
expect 1 "rejects malformed Info.plist" --skip-signature "$tmp/malformed.app"
expect_err 'invalid Info\.plist' "reports malformed plist"

mkdir -p "$tmp/no-plist.app/Contents"
expect 1 "rejects missing Info.plist" --skip-signature "$tmp/no-plist.app"
expect_err 'Info\.plist not found' "reports missing Info.plist"

expect 1 "rejects missing app bundle" --skip-signature "$tmp/does-not-exist.app"
expect_err 'app bundle not found' "reports missing app bundle"

expect 2 "rejects missing arguments"
expect 2 "rejects unknown option" --unknown "$tmp/good.app"

mkdir -p "$tmp/bin"
cat >"$tmp/bin/codesign" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  *"--verify"*)
    if [ "${FAKE_VERIFY_FAIL:-0}" = "1" ]; then
      echo "code object is not signed at all" >&2
      exit 1
    fi
    exit 0
    ;;
  *"--entitlements"*)
    echo "Executable=/tmp/Yorozu.app/Contents/MacOS/yorozu" >&2
    if [ -n "${FAKE_ENT_ARGS:-}" ]; then
      printf '%s\n' "$*" >"$FAKE_ENT_ARGS"
    fi
    if [ "${FAKE_ENT_FAIL:-0}" = "1" ]; then
      echo "failed to read entitlements" >&2
      exit 1
    fi
    if [ -n "${FAKE_ENT_FILE:-}" ]; then
      cat "$FAKE_ENT_FILE"
    fi
    exit 0
    ;;
  *"-dvv"*)
    if [ "${FAKE_DVV_FAIL:-0}" = "1" ]; then
      echo "code object is not signed at all" >&2
      exit 1
    fi
    printf '%s\n' "${FAKE_DVV_OUT:-}" >&2
    exit 0
    ;;
  *)
    echo "unexpected codesign invocation: $*" >&2
    exit 99
    ;;
esac
STUB
chmod +x "$tmp/bin/codesign"

valid_dvv=$'Executable=/tmp/Yorozu.app/Contents/MacOS/yorozu\nIdentifier=to.yumi.yorozu.desktop\nCodeDirectory v=20500 size=100 flags=0x10000(runtime) hashes=10+5\nAuthority=Developer ID Application: Example Corp (EXAMPLE123)\nAuthority=Developer ID Certification Authority\nAuthority=Apple Root CA\nTeamIdentifier=AN5KM8QGEF'

expect_signed() {
  local want=$1 name=$2 got=0
  shift 2
  out=$(PATH="$tmp/bin:$PATH" bash "$script" "$@" 2>"$tmp/err") || got=$?
  err=$(cat "$tmp/err")
  if [ "$got" -eq "$want" ]; then
    ok "$name"
  else
    fail "$name: exit $got, wanted $want ($err)"
  fi
}

FAKE_DVV_OUT="$valid_dvv" FAKE_ENT_FILE="$entitlements_file" FAKE_ENT_ARGS="$tmp/args" \
  expect_signed 0 "valid Developer ID signature and checked-in entitlements pass" "$tmp/good.app"
if [ "$(cat "$tmp/args")" = "-d --entitlements - --xml $tmp/good.app" ]; then
  ok "requests XML entitlements on stdout"
else
  fail "expected codesign -d --entitlements - --xml"
fi

FAKE_DVV_OUT="${valid_dvv//$'\n'/$'\r\n'}"$'\r' FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 0 "accepts CRLF signature output" "$tmp/good.app"

for duplicate in AN5KM8QGEF ZZZZZZZZZZ ''; do
  FAKE_DVV_OUT="$valid_dvv"$'\n'"TeamIdentifier=$duplicate" FAKE_ENT_FILE="$entitlements_file" \
    expect_signed 1 "rejects a second TeamIdentifier=$duplicate" "$tmp/good.app"
done

no_team_dvv="${valid_dvv%$'\nTeamIdentifier=AN5KM8QGEF'}"

FAKE_DVV_OUT="$no_team_dvv"$'\nTeamIdentifier=ZZZZZZZZZZ' FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects wrong TeamIdentifier" "$tmp/good.app"
expect_err 'TeamIdentifier must be AN5KM8QGEF' "reports wrong TeamIdentifier"

FAKE_DVV_OUT="$no_team_dvv"$'\nTeamIdentifier=not set' FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects TeamIdentifier not set" "$tmp/good.app"
expect_err 'TeamIdentifier must be AN5KM8QGEF' "reports TeamIdentifier not set"

FAKE_DVV_OUT="$no_team_dvv"$'\nTeamIdentifier=' FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects empty TeamIdentifier" "$tmp/good.app"
expect_err 'TeamIdentifier must be AN5KM8QGEF' "reports empty TeamIdentifier"

FAKE_DVV_OUT="$no_team_dvv" FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects missing TeamIdentifier line" "$tmp/good.app"
expect_err 'TeamIdentifier must be AN5KM8QGEF' "reports missing TeamIdentifier line"

FAKE_DVV_OUT="$no_team_dvv"$'\nTeamIdentifier=AN5KM8QGEFX' FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects TeamIdentifier with extra suffix" "$tmp/good.app"
expect_err 'TeamIdentifier must be AN5KM8QGEF' "reports suffixed TeamIdentifier"

FAKE_DVV_OUT="$no_team_dvv"$'\nTeamIdentifier=XAN5KM8QGEF' FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects TeamIdentifier with extra prefix" "$tmp/good.app"
expect_err 'TeamIdentifier must be AN5KM8QGEF' "reports prefixed TeamIdentifier"

FAKE_DVV_OUT="$no_team_dvv"$'\nAuthority=Developer ID Application: Example Corp (AN5KM8QGEF)' FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects team ID only in Authority line" "$tmp/good.app"
expect_err 'TeamIdentifier must be AN5KM8QGEF' "reports team ID only in Authority"

FAKE_DVV_OUT=$'Executable=/tmp/Yorozu.app/Contents/MacOS/yorozu\nCodeDirectory v=20400 size=100 flags=0x10002(adhoc,runtime)\nSignature=adhoc' \
  FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects ad-hoc signature" "$tmp/good.app"
expect_err 'Developer ID Application' "reports missing Developer ID authority on ad-hoc"

FAKE_DVV_OUT=$'Executable=/tmp/Yorozu.app/Contents/MacOS/yorozu\nCodeDirectory v=20500 size=100 flags=0x10000(runtime)\nAuthority=Apple Development: Example (EXAMPLE123)' \
  FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects Apple Development authority" "$tmp/good.app"
expect_err 'Developer ID Application' "reports wrong authority"

FAKE_DVV_OUT=$'Executable=/tmp/Yorozu.app/Contents/MacOS/yorozu\nCodeDirectory v=20500 size=100 flags=0x0(none)\nAuthority=Developer ID Application: Example Corp (EXAMPLE123)\nTeamIdentifier=AN5KM8QGEF' \
  FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects missing hardened runtime" "$tmp/good.app"
expect_err 'hardened runtime' "reports missing hardened runtime"

FAKE_VERIFY_FAIL=1 FAKE_DVV_OUT="$valid_dvv" FAKE_ENT_FILE="$entitlements_file" \
  expect_signed 1 "rejects failed codesign --verify" "$tmp/good.app"
expect_err 'codesign --verify failed' "reports codesign --verify failure"

FAKE_DVV_OUT="$valid_dvv" FAKE_ENT_FAIL=1 \
  expect_signed 1 "rejects failed entitlement extraction" "$tmp/good.app"
expect_err 'codesign --entitlements failed' "reports entitlement extraction failure"

FAKE_DVV_OUT="$valid_dvv" FAKE_ENT_FILE=/dev/null \
  expect_signed 1 "rejects empty codesign output" "$tmp/good.app"

audio='<key>com.apple.security.device.audio-input</key>'
network='<key>com.apple.security.network.client</key>'
check_entitlements() {
  printf '<plist version="1.0"><dict>%s</dict></plist>\n' "$3" >"$tmp/ent.plist"
  FAKE_DVV_OUT="$valid_dvv" FAKE_ENT_FILE="$tmp/ent.plist" \
    expect_signed "$1" "$2" "$tmp/good.app"
}
check_entitlements 0 "allows either key order" "$network<true/>$audio<true/>"
check_entitlements 1 "rejects an empty dictionary" ""
check_entitlements 1 "rejects missing audio input" "$network<true/>"
check_entitlements 1 "rejects missing network client" "$audio<true/>"
check_entitlements 1 "rejects false audio input" "$audio<false/>$network<true/>"
check_entitlements 1 "rejects false network client" "$audio<true/>$network<false/>"
check_entitlements 1 "rejects a string true" "$audio<string>true</string>$network<true/>"
check_entitlements 1 "rejects an integer one" "$audio<true/>$network<integer>1</integer>"
check_entitlements 1 "rejects an extra key" "$audio<true/>$network<true/><key>extra</key><false/>"

cat >"$tmp/ent-keychain.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.security.device.audio-input</key>
	<true/>
	<key>keychain-access-groups</key>
	<array>
		<string>EXAMPLE123.to.yumi.yorozu</string>
	</array>
</dict>
</plist>
PLIST
FAKE_DVV_OUT="$valid_dvv" FAKE_ENT_FILE="$tmp/ent-keychain.plist" \
  expect_signed 1 "rejects keychain-access-groups entitlement" "$tmp/good.app"
expect_err 'keychain-access-groups' "reports forbidden keychain-access-groups"

cat >"$tmp/ent-appgroup.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.security.application-groups</key>
	<array>
		<string>group.to.yumi.yorozu</string>
	</array>
</dict>
</plist>
PLIST
FAKE_DVV_OUT="$valid_dvv" FAKE_ENT_FILE="$tmp/ent-appgroup.plist" \
  expect_signed 1 "rejects application-groups entitlement" "$tmp/good.app"
expect_err 'application-groups' "reports forbidden application-groups"

cat >"$tmp/ent-sandbox.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.security.app-sandbox</key>
	<true/>
</dict>
</plist>
PLIST
FAKE_DVV_OUT="$valid_dvv" FAKE_ENT_FILE="$tmp/ent-sandbox.plist" \
  expect_signed 1 "rejects app-sandbox entitlement" "$tmp/good.app"
expect_err 'app-sandbox' "reports forbidden app-sandbox"

echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ]
