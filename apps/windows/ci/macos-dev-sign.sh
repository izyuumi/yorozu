#!/usr/bin/env bash
set -euo pipefail

[[ "$(uname -s)" == Darwin ]] || { echo "macOS only" >&2; exit 1; }

root="$(cd "$(dirname "$0")/.." && pwd)"
app="${1:-$root/target/release/bundle/macos/Yorozu.app}"
name="${YOROZU_DEV_IDENTITY:-Yorozu Desktop Dev}"
keychain="$HOME/Library/Keychains/login.keychain-db"
bundle_id="to.yumi.yorozu.desktop"

[[ -d "$app" ]] || { echo "no app at $app; run: cd apps/windows/app && pnpm tauri build --bundles app" >&2; exit 1; }
[[ -f "$app/Contents/Info.plist" ]] || { echo "$app has no Contents/Info.plist" >&2; exit 1; }
found_id="$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist")"
[[ "$found_id" == "$bundle_id" ]] || { echo "$app has bundle id \"$found_id\", not $bundle_id; refusing to sign it" >&2; exit 1; }

pattern='^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-F]{40})[[:space:]]+"(.*)"'
fingerprints=""
find_identity() {
  local out line hash
  out="$(security find-identity -p codesigning "$keychain")"
  fingerprints=""
  while IFS= read -r line; do
    [[ $line =~ $pattern ]] || continue
    [[ "${BASH_REMATCH[2]}" == "$name" ]] || continue
    hash="${BASH_REMATCH[1]}"
    [[ " $fingerprints " == *" $hash "* ]] || fingerprints="${fingerprints:+$fingerprints }$hash"
  done <<<"$out"
}

lock="${TMPDIR:-/tmp}/yorozu-dev-sign-$(id -u).lock"
tmp=""
locked=0
cleanup() {
  [[ -z "$tmp" ]] || rm -rf "$tmp"
  [[ $locked == 0 ]] || rm -rf "$lock"
}
trap cleanup EXIT

acquire_lock() {
  local owner tries=0
  until mkdir "$lock" 2>/dev/null; do
    owner="$(cat "$lock/pid" 2>/dev/null || true)"
    if [[ -n "$owner" ]] && ! kill -0 "$owner" 2>/dev/null; then
      rm -rf "$lock"
      continue
    fi
    tries=$((tries + 1))
    ((tries < 600)) || { echo "another run holds $lock; delete it if no signing run is active" >&2; exit 1; }
    sleep 0.1
  done
  locked=1
  echo $$ >"$lock/pid"
}

find_identity
if [[ -z "$fingerprints" ]]; then
  acquire_lock
  find_identity
fi
if [[ -z "$fingerprints" ]]; then
  tmp="$(mktemp -d)"
  cat >"$tmp/cert.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $name
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF
  pass="$(/usr/bin/openssl rand -hex 16)"
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$tmp/cert.cnf" \
    -keyout "$tmp/key.pem" -out "$tmp/cert.pem"
  /usr/bin/openssl pkcs12 -export -name "$name" -inkey "$tmp/key.pem" -in "$tmp/cert.pem" \
    -out "$tmp/id.p12" -passout "pass:$pass"
  security import "$tmp/id.p12" -k "$keychain" -P "$pass" -T /usr/bin/codesign
  echo "created code-signing identity \"$name\" in the login keychain"
  find_identity
fi
if [[ $locked == 1 ]]; then
  rm -rf "$lock"
  locked=0
fi

case "$fingerprints" in
  "") echo "no code-signing identity \"$name\" in the login keychain" >&2; exit 1 ;;
  *" "*) echo "several code-signing identities are named \"$name\" ($fingerprints); delete the extras in Keychain Access" >&2; exit 1 ;;
esac

codesign --force --deep --sign "$fingerprints" --keychain "$keychain" "$app"
codesign --verify --deep --strict "$app"
codesign -dr - "$app"
