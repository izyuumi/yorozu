#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
source .github/scripts/beta-installer.sh

ruby -ryaml <<'RUBY'
job = YAML.load_file(".github/workflows/windows-installer.yml").fetch("jobs").fetch("attach-beta")
condition = job.fetch("if").split.join(" ")
abort "Push builds must leave attachment to Release Mac" if condition.include?("push")
abort "Only main dispatches may attach" unless condition.include?("github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'")
abort "Keep prerelease attachment" unless condition.include?("github.event_name == 'release' && github.event.release.prerelease")
abort "Require the exact beta installer before attaching" unless job.fetch("steps").any? do |step|
  step["run"].to_s.include?('installer=$(bash .github/scripts/beta-installer.sh "$TAG_NAME" "$GITHUB_SHA")')
end
RUBY

sha=$(git rev-parse HEAD)
candidate=$(jq -nc --arg sha "$sha" '{schema:1,tag:"v0.19.0-beta",version:"0.19.0",build:"1900002",
  source_branch:"main",source_sha:$sha,mac:{asset:"Yorozu.dmg"}}')
check_candidate 0.19.0 "$sha" <<<"$candidate"
for edit in '.source_sha=("a"*40)' '.version="0.18.2"' '.tag="v0.19.0"' '.source_branch="other"' \
            '.build="1802002"' '.build="1900000"' '.build="1901000"' 'del(.build)' '.,.'; do
  if jq "$edit" <<<"$candidate" | check_candidate 0.19.0 "$sha" 2>/dev/null; then
    echo "Unexpected candidate accepted for $edit" >&2
    exit 1
  fi
done
artifact=$(jq -nc --arg sha "$sha" '{artifacts:[{id:12,expired:false,name:("yorozu-windows-"+$sha),
  workflow_run:{id:34,head_sha:$sha,head_branch:"main"}}]}')
[[ $(exact_artifact "$sha" v0.19.0-beta <<<"$artifact") == $'12\t34' ]]
for edit in '.artifacts=[]' '.artifacts[0].expired=true' '.artifacts[0].workflow_run.head_sha="other"' \
            '.artifacts[0].name="yorozu-windows-old"' '.artifacts[0].workflow_run.head_branch="feature"'; do
  [[ $(jq "$edit" <<<"$artifact" | exact_artifact "$sha" v0.19.0-beta) == missing ]]
done
jobs='{"jobs":[{"name":"installer","status":"completed","conclusion":"success"}]}'
installer_passed <<<"$jobs"
for edit in '.jobs=[]' '.jobs[0].name="other"' '.jobs[0].status="in_progress"'             '.jobs[0].conclusion="failure"' '.jobs += .jobs'; do
  if jq "$edit" <<<"$jobs" | installer_passed; then
    echo "Unexpected installer job accepted for $edit" >&2
    exit 1
  fi
done
echo "Beta candidate and installer checks passed"
