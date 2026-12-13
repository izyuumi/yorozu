run_tlc() (
  local module=$1 spec cfg expected output status
  local cache=$PWD/.cache
  local jar=$cache/tla2tools.jar
  local sha=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
  local result=0
  shift

  mkdir -p "$cache" || return 1
  local scratch
  scratch=$(mktemp -d "$cache/check.XXXXXXXX") || return 1
  trap 'rm -rf "$scratch"' EXIT
  hash_jar() {
    local file=$1
    if command -v sha256sum >/dev/null; then
      printf '%s  %s\n' "$sha" "$file" | sha256sum -c -
    else
      printf '%s  %s\n' "$sha" "$file" | shasum -a 256 -c -
    fi
  }
  if [[ ! -f $jar ]]; then
    curl --fail --show-error --silent --location --retry 2 --connect-timeout 15 --max-time 120 \
      --output "$scratch/tla2tools.jar" \
      https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar || return 1
    hash_jar "$scratch/tla2tools.jar" || return 1
    mv -f "$scratch/tla2tools.jar" "$jar" || return 1
  else
    hash_jar "$jar" || return 1
  fi

  cd "model/$(dirname "$module")" || return 1
  module=${module##*/}
  local configs=(*.cfg)
  if [[ ${#configs[@]} -ne $# ]]; then
    printf '%s\n' "$module: model configs differ from the verdict table" >&2
    result=1
  fi
  for spec in "$@"; do
    cfg=${spec%%:*}
    expected=${spec#*:}
    printf '\n=== %s / %s ===\n' "$module" "$cfg"
    if [[ ! -f $cfg ]]; then
      printf 'Missing model config %s\n' "$cfg" >&2
      result=1
      continue
    fi
    status=0
    output=$(java -Djava.io.tmpdir="$scratch" -cp "$jar" tlc2.TLC -workers 1 \
      -metadir "$scratch/$cfg" -config "$cfg" "$module" 2>&1) || status=$?
    printf '%s\n' "$output"
    if [[ $expected == pass && $status -eq 0 ]] &&
      grep -qFx 'Model checking completed. No error has been found.' <<< "$output"; then
      printf '%s\n' "$cfg: PASS"
    elif [[ $expected != pass && $status -eq 12 ]] &&
      grep -qFx "Error: Invariant $expected is violated." <<< "$output"; then
      printf '%s\n' "$cfg: expected violation of $expected"
    else
      printf 'Unexpected TLC result for %s (exit %s, expected %s)\n' "$cfg" "$status" "$expected" >&2
      result=1
    fi
  done
  return "$result"
)
