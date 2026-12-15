#!/usr/bin/env bash
set -euo pipefail

check_candidate() {
  local version=$1 sha=$2 first
  first=$(sh scripts/build-number.sh "$version" 1)
  jq -es --arg v "$version" --arg sha "$sha" --argjson first "$first" '
    length == 1 and (.[0] |
      .schema == 1 and .source_branch == "main" and .source_sha == $sha and
      .version == $v and .tag == ("v" + $v + "-beta") and .mac.asset == "Yorozu.dmg" and
      (.build | test("^[1-9][0-9]*$") and (tonumber >= $first and tonumber < ($first + 999))))' >/dev/null
}

exact_artifact() {
  jq -er --arg sha "$1" --arg tag "$2" '
    [.artifacts[] | select(.expired == false and .name == ("yorozu-windows-" + $sha)
      and .workflow_run.head_sha == $sha
      and (.workflow_run.head_branch == "main" or .workflow_run.head_branch == $tag))]
    | sort_by(.id) | last | if . == null then "missing" else [.id, .workflow_run.id] | @tsv end'
}

installer_passed() {
  jq -es '[.[].jobs[] | select(.name == "installer")] as $jobs |
    ($jobs | length) == 1 and $jobs[0].status == "completed" and $jobs[0].conclusion == "success"' >/dev/null
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  tag=$1 sha=$2
  v=$(bash .github/scripts/beta-train.sh --windows)
  [[ $tag == "v$v-beta" && $sha == "$GITHUB_SHA" ]] || { echo "Wrong beta or source" >&2; exit 1; }
  gh release download "$tag" --repo "$REPO" --pattern candidate.json --output - |
    check_candidate "$v" "$sha" || { echo "Missing or mismatched candidate" >&2; exit 1; }
  [[ $(gh api "repos/$REPO/commits/$tag" --jq .sha) == "$sha" ]] || exit 1

  artifact=$(gh api "repos/$REPO/actions/artifacts?name=yorozu-windows-$sha&per_page=100" |
    exact_artifact "$sha" "$tag")
  if [[ $artifact == missing ]]; then echo "No installer for $sha" >&2; exit 3; fi
  read -r id run <<<"$artifact"
  [[ $id =~ ^[0-9]+$ && $run =~ ^[0-9]+$ ]] || exit 1
  gh api "repos/$REPO/actions/runs/$run" | jq -e --arg sha "$sha" '
    .head_sha == $sha and .path == ".github/workflows/windows-installer.yml" and
    (.event == "push" or .event == "workflow_dispatch")' >/dev/null
  gh api --paginate "repos/$REPO/actions/runs/$run/jobs?filter=latest&per_page=100" |
    installer_passed || exit 1

  dir=$(mktemp -d "$RUNNER_TEMP/installer.XXXXXXXX")
  name="Yorozu_${v}_x64-setup.exe"
  gh api "repos/$REPO/actions/artifacts/$id/zip" > "$dir/artifact.zip"
  [[ $(unzip -Z1 "$dir/artifact.zip") == "$name" ]] || exit 1
  unzip -p "$dir/artifact.zip" "$name" > "$dir/$name"
  [[ $(gh api "repos/$REPO/commits/$tag" --jq .sha) == "$sha" ]] || exit 1
  printf '%s\n' "$dir/$name"
fi
