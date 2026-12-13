#!/usr/bin/env bash
set -euo pipefail

ci="$(cd "$(dirname "$0")" && pwd)"
gen="$ci/generate-i18n.mjs"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

failed=0
passed=0

ok() { echo "ok - $1"; passed=$((passed + 1)); }
fail() { echo "FAIL - $1" >&2; failed=$((failed + 1)); }

expect() {
  local want=$1 name=$2 got=0
  shift 2
  out=$(node "$gen" "$@" 2>"$tmp/err") || got=$?
  err=$(cat "$tmp/err")
  if [ "$got" -eq "$want" ]; then ok "$name"; else fail "$name: exit $got, wanted $want ($err)"; fi
}

expect 0 'real catalogs pass --check' --check

cat >"$tmp/fixture.xcstrings" <<'JSON'
{
  "sourceLanguage": "en",
  "version": "1.0",
  "strings": {
    "": {
      "shouldTranslate": false
    },
    "Skip Me": {
      "shouldTranslate": false,
      "localizations": {
        "ja": {
          "stringUnit": { "state": "translated", "value": "スキップ" }
        }
      }
    },
    "Dont Translate Unit": {
      "localizations": {
        "ja": {
          "stringUnit": { "state": "dont_translate", "value": "無視" }
        }
      }
    },
    "Zebra": {
      "localizations": {
        "ja": {
          "stringUnit": { "state": "translated", "value": "シマウマ" }
        }
      }
    },
    "Alpha": {
      "localizations": {
        "ja": {
          "stringUnit": { "state": "translated", "value": "アルファ" }
        },
        "zh-Hans": {
          "stringUnit": { "state": "translated", "value": "阿尔法" }
        }
      }
    },
    "Overridden": {
      "localizations": {
        "en": {
          "stringUnit": { "state": "translated", "value": "Custom English" }
        },
        "ja": {
          "stringUnit": { "state": "translated", "value": "カスタム英語" }
        }
      }
    },
    "%lld items": {
      "localizations": {
        "en": {
          "variations": {
            "plural": {
              "other": { "stringUnit": { "state": "translated", "value": "%lld items" } },
              "one": { "stringUnit": { "state": "translated", "value": "%lld item" } },
              "zero": { "stringUnit": { "state": "translated", "value": "No items" } }
            }
          }
        },
        "ja": {
          "variations": {
            "plural": {
              "other": { "stringUnit": { "state": "translated", "value": "%lld件" } }
            }
          }
        }
      }
    },
    "Device Label": {
      "localizations": {
        "en": {
          "variations": {
            "device": {
              "iphone": { "stringUnit": { "state": "translated", "value": "Tap" } },
              "mac": { "stringUnit": { "state": "translated", "value": "Click" } },
              "other": { "stringUnit": { "state": "translated", "value": "Select" } }
            }
          }
        },
        "ja": {
          "variations": {
            "device": {
              "other": { "stringUnit": { "state": "translated", "value": "選択" } }
            }
          }
        }
      }
    }
  }
}
JSON

outdir="$tmp/out"
expect 0 'generate from fixture' --input "$tmp/fixture.xcstrings" --out "$outdir"

for loc in en ja zh-Hans zh-Hant ko es fr de pt-BR; do
  if [ -f "$outdir/$loc.json" ]; then
    ok "wrote $loc.json"
  else
    fail "missing $loc.json"
  fi
done

node - "$outdir" <<'NODE' && ok 'generated JSON content, sorting, omissions and variations are exact' || fail 'generated JSON content mismatch'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = process.argv[2];
const readRaw = (name) => fs.readFileSync(path.join(dir, name), "utf8");
const read = (name) => JSON.parse(readRaw(name));

const enRaw = readRaw("en.json");
assert.ok(enRaw.endsWith("\n") && !enRaw.includes("\r"));
const en = JSON.parse(enRaw);
assert.deepEqual(Object.keys(en), [
  "%lld items",
  "Alpha",
  "Device Label",
  "Dont Translate Unit",
  "Overridden",
  "Zebra",
]);
assert.deepEqual(Object.keys(en["%lld items"]), ["zero", "one", "other"]);
assert.equal(en["Overridden"], "Custom English");
assert.equal(en["Device Label"], "Click");
assert.equal(en["Zebra"], "Zebra");
assert.equal(Object.hasOwn(en, "Skip Me"), false);
assert.equal(Object.hasOwn(en, ""), false);

const ja = read("ja.json");
assert.deepEqual(ja, {
  "%lld items": { other: "%lld件" },
  Alpha: "アルファ",
  "Device Label": "選択",
  Overridden: "カスタム英語",
  Zebra: "シマウマ",
});

const zhHans = read("zh-Hans.json");
assert.deepEqual(zhHans, { Alpha: "阿尔法" });

const fr = read("fr.json");
assert.deepEqual(fr, {});
NODE

printf 'export const sentinel = true;\n' >"$outdir/index.ts"
expect 0 '--check succeeds on fresh output and ignores non-JSON files' --check --input "$tmp/fixture.xcstrings" --out "$outdir"

cp "$outdir/ja.json" "$tmp/ja.orig.json"
printf '{}\n' >"$outdir/ja.json"
expect 1 '--check fails on stale locale JSON' --check --input "$tmp/fixture.xcstrings" --out "$outdir"
grep -qF 'Stale locale file: ja.json' <<<"$err" && ok '--check names stale ja.json' || fail "missing stale filename: $err"
grep -qF 'node apps/windows/ci/generate-i18n.mjs' <<<"$err" && ok '--check prints regeneration command' || fail "missing command: $err"
[ "$(cat "$outdir/ja.json")" = '{}' ] && ok '--check does not modify stale files' || fail '--check modified ja.json'

cp "$tmp/ja.orig.json" "$outdir/ja.json"
rm "$outdir/ko.json"
expect 1 '--check fails on missing locale JSON' --check --input "$tmp/fixture.xcstrings" --out "$outdir"
grep -qF 'Missing locale file: ko.json' <<<"$err" && ok '--check names missing ko.json' || fail "missing filename: $err"

expect 0 'regenerate restores missing locale JSON' --input "$tmp/fixture.xcstrings" --out "$outdir"
printf '{}\n' >"$outdir/it.json"
expect 1 '--check fails on unexpected extra JSON file' --check --input "$tmp/fixture.xcstrings" --out "$outdir"
grep -qF 'Unexpected locale file: it.json' <<<"$err" && ok '--check names unexpected it.json' || fail "missing unexpected filename: $err"
rm "$outdir/it.json"

cat >"$tmp/extra.xcstrings" <<'JSON'
{
  "sourceLanguage": "en",
  "version": "1.0",
  "strings": {
    "Second Catalog": {
      "localizations": {
        "ja": { "stringUnit": { "state": "translated", "value": "二番目" } }
      }
    }
  }
}
JSON

merged="$tmp/merged"
expect 0 'merges multiple --input catalogs' --input "$tmp/fixture.xcstrings" --input "$tmp/extra.xcstrings" --out "$merged"
grep -qF '"Second Catalog": "二番目"' "$merged/ja.json" && ok 'merged catalog contains second file entry' || fail 'missing merged entry'

cat >"$tmp/dup.xcstrings" <<'JSON'
{
  "sourceLanguage": "en",
  "version": "1.0",
  "strings": {
    "Alpha": {
      "localizations": {
        "ja": { "stringUnit": { "state": "translated", "value": "重複" } }
      }
    }
  }
}
JSON

expect 1 'rejects duplicate keys across catalogs' --input "$tmp/fixture.xcstrings" --input "$tmp/dup.xcstrings" --out "$tmp/dup-out"
grep -qF 'Duplicate key "Alpha"' <<<"$err" && ok 'duplicate error names key' || fail "unexpected error: $err"

printf '{not json' >"$tmp/bad.xcstrings"
expect 1 'rejects invalid JSON' --input "$tmp/bad.xcstrings" --out "$tmp/bad-out"

cat >"$tmp/bad-lang.xcstrings" <<'JSON'
{ "sourceLanguage": "xx", "strings": {} }
JSON
expect 1 'rejects unsupported sourceLanguage' --input "$tmp/bad-lang.xcstrings" --out "$tmp/bad-out"

cat >"$tmp/bad-sub.xcstrings" <<'JSON'
{
  "sourceLanguage": "en",
  "strings": {
    "Sub": {
      "localizations": {
        "en": { "substitutions": { "a": {} } }
      }
    }
  }
}
JSON
expect 1 'rejects unsupported substitutions loudly' --input "$tmp/bad-sub.xcstrings" --out "$tmp/bad-out"

cat >"$tmp/bad-var.xcstrings" <<'JSON'
{
  "sourceLanguage": "en",
  "strings": {
    "Var": {
      "localizations": {
        "en": { "variations": { "custom": {} } }
      }
    }
  }
}
JSON
expect 1 'rejects unsupported variation types loudly' --input "$tmp/bad-var.xcstrings" --out "$tmp/bad-out"

expect 2 'unknown flag exits 2' --bogus
expect 2 'missing --input value exits 2' --input
expect 2 'missing --out value exits 2' --out

echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ]
