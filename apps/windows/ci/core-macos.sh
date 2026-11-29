#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

cargo fmt --all --check
cargo clippy -p yorozu-core --all-targets -- -D warnings
cargo clippy -p yorozu-core --all-targets --features insecure-plaintext-store -- -D warnings
cargo test -p yorozu-core
cargo test -p yorozu-core --features insecure-plaintext-store

echo "== desktop Keychain and update identifiers"
code=0
rg -n --glob '!**/target/**' --glob '!**/node_modules/**' --glob '!ci/attach-beta.test.sh' 'to\.yumi\.yorozu\.ios|SUFeedUR[L]|appcas[t]' . || code=$?
case $code in
  0) echo "desktop tree contains a reserved identifier" >&2; exit 1 ;;
  1) ;;
  *) echo "rg failed" >&2; exit 1 ;;
esac
