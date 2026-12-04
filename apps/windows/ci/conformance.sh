#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

cargo build -p yorozu-probe --features yorozu-core/insecure-plaintext-store
YOROZU_PROBE_BIN="$(pwd)/target/debug/yorozu-probe" node --test --test-timeout=60000 "$@"
