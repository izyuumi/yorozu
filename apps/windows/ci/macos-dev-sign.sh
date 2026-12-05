#!/usr/bin/env bash
set -euo pipefail

[[ "$(uname -s)" == Darwin ]] || { echo "macOS only" >&2; exit 1; }

root="$(cd "$(dirname "$0")/.." && pwd)"
app="${1:-$root/target/release/bundle/macos/Yorozu.app}"
name="${YOROZU_DEV_IDENTITY:-Yorozu Desktop Dev}"
keychain="$HOME/Library/Keychains/login.keychain-db"

[[ -d "$app" ]] || { echo "no app at $app; run: cd apps/windows/app && pnpm tauri build --bundles app" >&2; exit 1; }

if ! security find-identity -p codesigning "$keychain" | grep -qF "\"$name\""; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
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
fi

codesign --force --deep --sign "$name" --keychain "$keychain" "$app"
codesign --verify --deep --strict "$app"
codesign -dr - "$app"
