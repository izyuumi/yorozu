#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
real="$here/workflows/release-mac.yml"

failed=0
passed=0
ok() { echo "ok - $1"; passed=$((passed + 1)); }
fail() { echo "FAIL - $1" >&2; failed=$((failed + 1)); }

check_workflow() {
  awk '
    /^[^[:space:]#]/ { in_jobs = ($0 == "jobs:"); job = "" }
    in_jobs && /^  [[:alnum:]_-]+:/ { job = $1; block = "" }
    /^    [[:alnum:]_-]+:/ { block = $1 }

    /apps\/windows\/ci\/attach-beta\.sh/ && job != "windows-beta:" { misplaced = 1 }

    job == "release:" && block == "outputs:" && $2 == "${{" && $4 == "}}" {
      if ($1 == "tag:") tag_output = $3
      if ($1 == "sha:") sha_output = $3
    }
    job == "release:" && block == "steps:" {
      if (/^      - /) {
        step = NR
        id = ""
        reads_tag = reads_sha = 0
      }
      if (/^        id: /) id = $2
      if (/^        run: scripts\/release_mac\.sh --publish([[:space:]]|$)/) publish = step
      if (/^      - name: Attest the Mac beta DMG$/) attest = step
      if (/^      - name: Verify the DMG attestation$/) verify = step
      if (/^          tag=\$\(jq -r \.tag dist\/candidate\.json\)$/) reads_tag = 1
      if (/^          sha=\$\(jq -r \.source_sha dist\/candidate\.json\)$/) reads_sha = 1
      if (reads_tag && reads_sha && id != "" && publish && step > publish &&
          /^          printf \047tag=%s\\nsha=%s\\n\047 "\$tag" "\$sha" >> *"\$GITHUB_OUTPUT"$/) candidate = id
    }

    job == "windows-beta:" {
      if (/^    needs: release[[:space:]]*$/) needs_release = 1
      if (block == "env:" && $0 == "      TAG: ${{ needs.release.outputs.tag }}") uses_tag = 1
      if (block == "env:" && $0 == "      SHA: ${{ needs.release.outputs.sha }}") uses_sha = 1
      if (block == "steps:" && /installer=\$\(bash \.github\/scripts\/beta-installer\.sh "\$TAG" "\$SHA"\) \|\| return \$\?/) exact = 1
      if (block == "steps:" && /^[[:space:]]+bash apps\/windows\/ci\/attach-beta\.sh[[:space:]]/ &&
          / --tag "\$TAG"([[:space:]]|$)/ && / --file "\$installer"([[:space:]]|$)/ &&
          / --append-notes([[:space:]]|$)/) attaches = 1
      if (block == "steps:" && /^[[:space:]]+gh workflow run windows-installer\.yml([[:space:]]|$)/) dispatches = 1
    }

    END {
      exit !(publish && publish < attest && attest < verify && candidate != "" &&
             tag_output == "steps." candidate ".outputs.tag" &&
             sha_output == "steps." candidate ".outputs.sha" &&
             needs_release && uses_tag && uses_sha && exact && attaches && dispatches && !misplaced)
    }
  ' "$1"
}

expect_pass() {
  if check_workflow "$1"; then ok "$2"; else fail "$2"; fi
}

expect_failure() {
  if check_workflow "$1"; then fail "accepted $2"; else ok "rejected $2"; fi
}

bash "$here/scripts/beta-train-test.sh"
bash "$here/scripts/beta-installer-test.sh"
bash "$here/scripts/release-mac-route-test.sh"

expect_pass "$real" "Mac release publishes and attests before handing off to windows-beta"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp "$real" "$tmp/ok.yml"
expect_pass "$tmp/ok.yml" "a copy of the real workflow passes"

attach=$(sed -n 's|^[[:space:]]*\(bash apps/windows/ci/attach-beta\.sh .*\)$|\1|p' "$real")
sed 's|bash apps/windows/ci/attach-beta\.sh .*|:|' "$real" >"$tmp/no-attach.yml"
expect_failure "$tmp/no-attach.yml" "missing attach-beta.sh"
sed '/installer=\$(bash .*beta-installer.sh/d' "$real" >"$tmp/no-exact.yml"
expect_failure "$tmp/no-exact.yml" "missing exact artifact check"

awk -v attach="$attach" '
  /^      - name: Forget signing credentials$/ { print "      - run: " attach }
  { print }
' "$tmp/no-attach.yml" >"$tmp/attach-in-release.yml"
expect_failure "$tmp/attach-in-release.yml" "attach moved into release"

{
  cat "$tmp/no-attach.yml"
  printf '\n  attach:\n    runs-on: ubuntu-latest\n    steps:\n      - run: %s\n' "$attach"
} >"$tmp/attach-in-other-job.yml"
expect_failure "$tmp/attach-in-other-job.yml" "attach moved into another job"

{
  cat "$real"
  printf '\n  attach:\n    runs-on: ubuntu-latest\n    steps:\n      - run: %s\n' "$attach"
} >"$tmp/duplicate-attach.yml"
expect_failure "$tmp/duplicate-attach.yml" "extra attach call outside windows-beta"

sed 's/ --append-notes//' "$real" >"$tmp/no-notes.yml"
expect_failure "$tmp/no-notes.yml" "missing --append-notes"

sed '/sha=.*\.source_sha dist\/candidate\.json/d' "$real" >"$tmp/no-source-sha.yml"
expect_failure "$tmp/no-source-sha.yml" "missing candidate .source_sha read"

awk '
  /^      - / { skip = ($0 == "      - name: Attest the Mac beta DMG") }
  !skip { print }
' "$real" >"$tmp/no-attest.yml"
expect_failure "$tmp/no-attest.yml" "missing attest step"

awk '
  /^      - / { save = ($0 == "      - name: Build, notarize and publish the Mac beta") }
  /^      - name: Verify the DMG attestation$/ { printf "%s", publish }
  save { publish = publish $0 "\n"; next }
  { print }
' "$real" >"$tmp/early-attest.yml"
expect_failure "$tmp/early-attest.yml" "attest before publish"

sed '/^    needs: release$/d' "$real" >"$tmp/no-needs.yml"
expect_failure "$tmp/no-needs.yml" "windows-beta without needs: release"

echo "passed=$passed failed=$failed"
[ "$failed" -eq 0 ]
