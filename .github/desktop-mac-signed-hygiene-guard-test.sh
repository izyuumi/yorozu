#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
real="$here/workflows/desktop-mac-signed.yml"

failed=0
passed=0
ok() { echo "ok - $1"; passed=$((passed + 1)); }
fail() { echo "FAIL - $1" >&2; failed=$((failed + 1)); }

check_import() {
  awk '
    /^[[:space:]]*#/ { next }
    /^[[:space:]]*security import / && / -f pkcs12/ {
      sub(/[[:space:]]#.*$/, "")
      n++
      bad = 0; x = 0; t = 0
      for (i = 1; i <= NF; i++) {
        if ($i == "-A") bad = 1
        if ($i == "-x") x = 1
        if ($i == "-T") {
          t++
          if ($(i + 1) != "/usr/bin/codesign") bad = 1
        }
      }
      if (bad || !x || t != 1) wrong = 1
    }
    END { exit !(n == 1 && !wrong) }
  ' "$1"
}

check_cache() {
  awk '
    /^[[:space:]]*#/ { next }
    /^      - / { in_cache = 0; in_path = 0 }
    /^      - uses:[[:space:]]+actions\/cache@/ || /^        uses:[[:space:]]+actions\/cache@/ { in_cache = 1; caches++ }
    in_cache && /^          path:/ {
      if ($0 !~ /^          path:[[:space:]]+\|[[:space:]]*$/) wrong = 1
      paths++
      in_path = 1
      next
    }
    in_cache && in_path && /^            [^[:space:]]/ {
      line = $0
      sub(/^[[:space:]]+/, "", line)
      if (line == "~/.cargo/registry/index") index_dir = 1
      else if (line == "~/.cargo/registry/cache") cache_dir = 1
      else if (line == "~/.cargo/git/db") git_db = 1
      else wrong = 1
      next
    }
    in_cache && in_path && /^[[:space:]]*$/ { next }
    in_cache && in_path { in_path = 0 }
    END { exit !(caches == 1 && paths == 1 && index_dir && cache_dir && git_db && !wrong) }
  ' "$1"
}

check_delete() {
  awk '
    function flush() {
      if (always) { cleanups++; if (!(strict && exists && del && !wrong)) bad = 1 }
      always = 0; strict = 0; exists = 0; del = 0; wrong = 0
    }
    /^[[:space:]]*#/ { next }
    /^      - / { flush() }
    /^        if: always\(\)$/ { always = 1 }
    always && /^          set -euo pipefail$/ { strict = 1 }
    always && /^[[:space:]]*set \+e/ { strict = 0 }
    always && /^[[:space:]]*if \[ -e "\$keychain" \]; then[[:space:]]*$/ { exists = 1 }
    always && exists && /security delete-keychain/ {
      line = $0
      sub(/[[:space:]]#.*$/, "", line)
      if (line ~ /^[[:space:]]*security delete-keychain "\$keychain"[[:space:]]*$/) del = 1
      else wrong = 1
    }
    END { flush(); exit !(cleanups >= 1 && !bad) }
  ' "$1"
}

check_kept() {
  awk '
    /^[[:space:]]*#/ { next }
    /^[[:space:]]*security set-key-partition-list -S apple-tool:,apple:,codesign: / { partition = 1 }
    /^      - / { in_upload = 0 }
    /^        uses: actions\/upload-artifact@/ { in_upload = 1 }
    in_upload && /^          path: \$\{\{ steps\.build\.outputs\.dmg \}\}$/ { uploads = 1 }
    /^        if: always\(\)$/ { always = 1 }
    /^          set -euo pipefail$/ { strict = 1 }
    END { exit !(partition && uploads && always && strict) }
  ' "$1"
}

check_packaging() {
  awk '
    /^      - name: Verify signed app bundle$/ { checked = NR }
    /^      - name: Notarize, staple and assess$/ { notarize = NR }
    /^        run: bash apps\/windows\/ci\/macos-notarize-dmg\.sh "\$APP" "\$DMG"$/ { entry = NR; entries++ }
    /^      - name: Upload signed DMG artifact$/ { upload = NR }
    END { exit !(checked && checked < notarize && notarize < entry && entry < upload && entries == 1) }
  ' "$1"
}

check_all() {
  check_import "$1" && check_cache "$1" && check_delete "$1" && check_kept "$1" && check_packaging "$1"
}

expect() {
  local fn=$1 file=$2 name=$3
  if "$fn" "$file"; then ok "$name"; else fail "$name"; fi
}

reject() {
  local fn=$1 file=$2 name=$3
  if "$fn" "$file"; then fail "accepted $name"; else ok "rejected $name"; fi
}

expect check_import "$real" "import is non-extractable and scoped to codesign, without -A"
expect check_cache "$real" "cache holds only Cargo dependency directories"
expect check_delete "$real" "keychain delete does not swallow failure"
expect check_kept "$real" "still partitions the key, uploads the DMG artifact and cleans up always"
expect check_packaging "$real" "the stapled-app packaging entry point runs after bundle verification and before artifact upload"
expect check_all "$real" "the real workflow passes every check"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp "$real" "$tmp/ok.yml"
expect check_all "$tmp/ok.yml" "a copy of the real workflow passes"

sed '/security import "\$p12"/s/ -x -T \/usr\/bin\/codesign/ -A/' "$real" >"$tmp/has-A.yml"
reject check_import "$tmp/has-A.yml" "an import that still has -A"

sed '/security import "\$p12"/s/ -x / -A -x /' "$real" >"$tmp/has-A-and-x.yml"
reject check_import "$tmp/has-A-and-x.yml" "an import with -A next to -x"

sed '/security import "\$p12"/s/ -x -T/ -T/' "$real" >"$tmp/no-x.yml"
reject check_import "$tmp/no-x.yml" "an import that lacks -x"

sed '/security import "\$p12"/s/ -T \/usr\/bin\/codesign//' "$real" >"$tmp/no-T.yml"
reject check_import "$tmp/no-T.yml" "an import that lacks -T /usr/bin/codesign"

sed '/security import "\$p12"/s/-T \/usr\/bin\/codesign/-T \/usr\/bin\/productsign/' "$real" >"$tmp/wrong-T.yml"
reject check_import "$tmp/wrong-T.yml" "an import scoped to another tool"

sed '/security import "\$p12"/s/ -x -T \/usr\/bin\/codesign//' "$real" |
  sed 's|^\( *\)security import "\$ca" -t cert|\1security import "$ca" -x -T /usr/bin/codesign -t cert|' >"$tmp/flags-elsewhere.yml"
reject check_import "$tmp/flags-elsewhere.yml" "flags on the CA import instead of the PKCS#12 import"

sed '/security import "\$p12"/s/ -x -T \/usr\/bin\/codesign//' "$real" |
  awk '/security import "\$p12"/ { print "          # security import -x -T /usr/bin/codesign" } { print }' >"$tmp/flags-in-comment.yml"
reject check_import "$tmp/flags-in-comment.yml" "flags only in a comment"

awk '{ print } /^            ~\/\.cargo\/git\/db$/ { print "            apps/windows/target" }' "$real" >"$tmp/cache-target.yml"
reject check_cache "$tmp/cache-target.yml" "a cache path that includes apps/windows/target"

awk '{ print } /^            ~\/\.cargo\/git\/db$/ { print "            apps/windows/target/release/bundle" }' "$real" >"$tmp/cache-bundle.yml"
reject check_cache "$tmp/cache-bundle.yml" "a cache path that includes the bundle directory"

awk '{ print } /^            ~\/\.cargo\/git\/db$/ { print "            apps/windows/target/release/bundle/macos/Yorozu.app" }' "$real" >"$tmp/cache-app.yml"
reject check_cache "$tmp/cache-app.yml" "a cache path that includes the .app"

awk '{ print } /^            ~\/\.cargo\/git\/db$/ { print "            apps/windows/target/release/bundle/dmg/Yorozu.dmg" }' "$real" >"$tmp/cache-dmg.yml"
reject check_cache "$tmp/cache-dmg.yml" "a cache path that includes the .dmg"

sed '/^            ~\/\.cargo\/registry\/index$/d' "$real" >"$tmp/cache-missing.yml"
reject check_cache "$tmp/cache-missing.yml" "a cache that drops a Cargo dependency directory"

sed 's|security delete-keychain "\$keychain"$|security delete-keychain "$keychain" \|\| true|' "$real" >"$tmp/delete-true.yml"
reject check_delete "$tmp/delete-true.yml" "a security delete-keychain line ending with || true"

sed '/security delete-keychain/d' "$real" >"$tmp/no-delete.yml"
reject check_delete "$tmp/no-delete.yml" "a cleanup without security delete-keychain"

sed '/Clean up signing credentials/,$ s/if \[ -e "\$keychain" \]; then/if false; then/' "$real" >"$tmp/delete-if-false.yml"
reject check_delete "$tmp/delete-if-false.yml" "a cleanup whose delete sits behind if false"

sed '/Clean up signing credentials/,$ s/set -euo pipefail/set +e/' "$real" >"$tmp/cleanup-set-plus-e.yml"
reject check_delete "$tmp/cleanup-set-plus-e.yml" "a cleanup step that uses set +e"
reject check_all "$tmp/cleanup-set-plus-e.yml" "a cleanup with set +e despite set -euo pipefail in an earlier step"

sed '/security import "\$p12"/{s/ -x -T \/usr\/bin\/codesign//;s/$/ # -x -T \/usr\/bin\/codesign/;}' "$real" >"$tmp/flags-in-trailing-comment.yml"
reject check_import "$tmp/flags-in-trailing-comment.yml" "flags only in a trailing comment on the import line"

awk '{ print } /^            ~\/\.cargo\/git\/db$/ { print ""; print "            apps/windows/target" }' "$real" >"$tmp/cache-blank-target.yml"
reject check_cache "$tmp/cache-blank-target.yml" "a cache path after a blank line in the path block"

sed '/security set-key-partition-list/d' "$real" >"$tmp/no-partition.yml"
reject check_kept "$tmp/no-partition.yml" "a workflow without set-key-partition-list"

sed 's|path: \${{ steps.build.outputs.dmg }}|path: dist|' "$real" >"$tmp/no-upload.yml"
reject check_kept "$tmp/no-upload.yml" "a workflow that no longer uploads the DMG artifact"

sed -e '/security import "\$p12"/s/ -x -T \/usr\/bin\/codesign/ -A/' \
  -e 's|security delete-keychain "\$keychain"$|security delete-keychain "$keychain" \|\| true|' "$real" |
  awk '{ print } /^            ~\/\.cargo\/git\/db$/ { print "            apps/windows/target" }' >"$tmp/pre-fix.yml"
reject check_all "$tmp/pre-fix.yml" "the pre-fix workflow with all three defects"

awk '
  /^      - name: Install Rust toolchain$/ {
    print "      - name: Additional cache"
    print "        uses: actions/cache@v6"
    print "        with:"
    print "          path: |"
    print "            apps/windows/target"
    print "          key: extra-cache"
  }
  { print }
' "$real" >"$tmp/named-cache.yml"
reject check_cache "$tmp/named-cache.yml" "a second named cache step with a build output path"

sed 's|security delete-keychain "\$keychain"$|echo security delete-keychain "$keychain"|' "$real" >"$tmp/delete-echo.yml"
reject check_delete "$tmp/delete-echo.yml" "a cleanup that only logs the delete command"

sed '/security import "\$p12"/s| -T /usr/bin/codesign| -T /usr/bin/codesign -T /usr/bin/productsign|' "$real" >"$tmp/extra-T.yml"
reject check_import "$tmp/extra-T.yml" "an import that trusts another tool alongside codesign"

sed 's|run: bash apps/windows/ci/macos-notarize-dmg.sh "\$APP" "\$DMG"|run: xcrun stapler staple "$DMG"|' "$real" >"$tmp/old-packaging.yml"
reject check_packaging "$tmp/old-packaging.yml" "a workflow that no longer runs the stapled-app packaging entry point"

echo "passed=$passed failed=$failed"
[ "$failed" -eq 0 ]
