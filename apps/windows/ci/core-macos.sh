#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== signed-bundle verification fixtures"
bash ci/macos-signed-check.test.sh

cargo fmt --all --check
cargo clippy -p yorozu-core --all-targets -- -D warnings
cargo clippy -p yorozu-core --all-targets --features insecure-plaintext-store -- -D warnings
cargo test -p yorozu-core
cargo test -p yorozu-core --features insecure-plaintext-store

echo "== desktop app"
(cd app && pnpm install --frozen-lockfile && pnpm build && pnpm test)
cargo clippy -p yorozu-windows --all-targets -- -D warnings
cargo test -p yorozu-windows

echo "== i18n catalogs up to date"
node ci/generate-i18n.mjs --check

echo "== dev signing helper"
bash ci/macos-dev-sign.test.sh

echo "== desktop Keychain and update identifiers"
bash ci/identifier-guard.sh

echo "== PQ wire conformance"
bash ci/conformance.sh conformance/host/pq.test.ts
