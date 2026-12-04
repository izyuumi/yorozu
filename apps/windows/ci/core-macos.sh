#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

cargo fmt --all --check
cargo clippy -p yorozu-core --all-targets -- -D warnings
cargo clippy -p yorozu-core --all-targets --features insecure-plaintext-store -- -D warnings
cargo test -p yorozu-core
cargo test -p yorozu-core --features insecure-plaintext-store

echo "== desktop Keychain and update identifiers"
bash ci/identifier-guard.sh

echo "== PQ wire conformance"
bash ci/conformance.sh conformance/host/pq.test.ts
