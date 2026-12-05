#!/usr/bin/env bash
set -euo pipefail

[[ "$(uname -s)" == Darwin ]] || { echo "skip: macOS only"; exit 0; }

script="$(cd "$(dirname "$0")" && pwd)/macos-dev-sign.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/bin" "$tmp/home" "$tmp/tmpdir"
calls="$tmp/calls"
state="$tmp/identities"
: >"$calls"
: >"$state"

cat >"$tmp/bin/security" <<EOF
#!/usr/bin/env bash
echo "security \$*" >>"$calls"
case "\$1" in
  find-identity) cat "$state" ;;
  import)
    sleep 0.5
    hash=\$(/usr/bin/openssl rand -hex 20 | tr a-f A-F)
    echo "  1) \$hash \"Yorozu Desktop Dev\"" >>"$state"
    ;;
esac
EOF
cat >"$tmp/bin/codesign" <<EOF
#!/usr/bin/env bash
echo "codesign \$*" >>"$calls"
case "\$1" in
  --force)
    mkdir "$tmp/signing" 2>/dev/null || echo "overlap" >>"$calls"
    sleep 0.3
    ;;
  -dr) rmdir "$tmp/signing" 2>/dev/null || echo "overlap" >>"$calls" ;;
esac
EOF
chmod +x "$tmp/bin/security" "$tmp/bin/codesign"

make_app() {
  mkdir -p "$1/Contents"
  /usr/bin/plutil -create xml1 "$1/Contents/Info.plist"
  /usr/bin/plutil -insert CFBundleIdentifier -string "$2" "$1/Contents/Info.plist"
}

run() {
  local dir
  dir=$(mktemp -d "$tmp/tmpdir/run.XXXXXX")
  env -u YOROZU_DEV_IDENTITY -u YOROZU_DEV_SIGN_LOCK PATH="$tmp/bin:$PATH" HOME="$tmp/home" TMPDIR="$dir" bash "$script" "$@"
}

failed=0
fail() { echo "FAIL: $*"; failed=1; }

make_app "$tmp/Other.app" to.example.other
code=0
out=$(run "$tmp/Other.app" 2>&1) || code=$?
[[ $code != 0 ]] || fail "wrong bundle id exited 0"
[[ $out == *'bundle id "to.example.other"'*'refusing to sign it'* ]] || fail "wrong bundle id message: $out"
[[ ! -s "$calls" ]] || fail "wrong bundle id called stubs: $(cat "$calls")"

make_app "$tmp/Yorozu.app" to.yumi.yorozu.desktop
run "$tmp/Yorozu.app" >"$tmp/out1" 2>&1 &
p1=$!
run "$tmp/Yorozu.app" >"$tmp/out2" 2>&1 &
p2=$!
wait $p1 || fail "first concurrent run: $(cat "$tmp/out1")"
wait $p2 || fail "second concurrent run: $(cat "$tmp/out2")"
imports=$(grep -c '^security import' "$calls" || true)
[[ $imports == 1 ]] || fail "concurrent first runs imported $imports identities"
[[ $(wc -l <"$state") -eq 1 ]] || fail "identities: $(cat "$state")"
signs=$(grep -c '^codesign --force' "$calls" || true)
[[ $signs == 2 ]] || fail "expected 2 signing calls, got $signs"

run "$tmp/Yorozu.app" >"$tmp/out3" 2>&1 &
p3=$!
run "$tmp/Yorozu.app" >"$tmp/out4" 2>&1 &
p4=$!
wait $p3 || fail "third concurrent run: $(cat "$tmp/out3")"
wait $p4 || fail "fourth concurrent run: $(cat "$tmp/out4")"
imports=$(grep -c '^security import' "$calls" || true)
[[ $imports == 1 ]] || fail "runs with an existing identity imported again ($imports imports)"
signs=$(grep -c '^codesign --force' "$calls" || true)
[[ $signs == 4 ]] || fail "expected 4 signing calls, got $signs"
! grep -q '^overlap' "$calls" || fail "signing runs overlapped on one bundle"

[[ $failed == 0 ]] && echo "macos-dev-sign tests passed"
exit $failed
