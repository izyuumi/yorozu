import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const read = path => readFileSync(path, "utf8");
const contract = read("docs/ios-relay-contract.md").split(/\r?\n/);
const heading = contract.findIndex(line => /^### Kinds\s*$/.test(line));
const section = contract.slice(heading + 1);
const nextHeading = section.findIndex(line => /^#/.test(line));
const lines = section.slice(0, nextHeading < 0 ? undefined : nextHeading);
const header = lines.findIndex(line => /^\|\s*`kind`\s*\|\s*Direction\s*\|\s*`data`\s*\|\s*$/.test(line));
if (heading < 0 || header < 0 || !/^\|(?:\s*:?-{3,}:?\s*\|){3}\s*$/.test(lines[header + 1])) {
  throw new Error("Missing contract Kinds table");
}
const kinds = new Set();
for (const row of lines.slice(header + 2)) {
  if (!row.trim()) break;
  const kind = /^\|\s*`([a-z][a-z0-9_]*)`\s*\|/.exec(row)?.[1];
  if (!kind || kinds.has(kind)) throw new Error(`Invalid or duplicate Kinds row: ${row}`);
  kinds.add(kind);
}
if (!kinds.size) throw new Error("Empty Kinds table");

const suites = {
  Swift: { roots: ["apps/ios/Tests", "packages/YorozuWire/Tests"], source: /\.swift$/ },
  plugin: { roots: ["plugins/openclaw-yorozu/test"], source: /\.[jt]s$/ },
  "Windows-core": { roots: ["apps/windows/core/tests"], source: /\.rs$/ },
};

function* files(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
  }
}

function fixtureKinds(value, found) {
  if (!value || typeof value !== "object") return;
  if (typeof value.kind === "string" && Object.hasOwn(value, "data")) found.add(value.kind);
  for (const child of Object.values(value)) fixtureKinds(child, found);
}

function sourceKinds(source, side, found) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g, "");
  for (const match of code.matchAll(/(?:["']kind["']|\bkind)\s*(?::|===?|!==?)\s*["']([a-z][a-z0-9_]*)["']/g)) {
    found.add(match[1]);
  }
  if (side === "plugin") {
    for (const match of code.matchAll(/\bassert\.(?:equal|strictEqual)\(\s*[\w?.]+\.kind\s*,\s*["'](\w+)["']/g)) {
      found.add(match[1]);
    }
    for (const table of code.matchAll(/for\s*\(const\s*\[kind,\s*data\]\s+of\s+\[([\s\S]*?)\]\s*(?:as const)?\s*\)/g)) {
      for (const row of table[1].matchAll(/\[\s*["'](\w+)["']\s*,\s*\{/g)) found.add(row[1]);
    }
  }
  if (side === "Windows-core") {
    for (const match of code.matchAll(/\bEnvelope::([A-Z]\w*)\b/g)) found.add(snakeCase(match[1]));
    for (const table of code.matchAll(/for\s*\(kind,\s*data\)\s+in\s+\[([\s\S]*?)\]\s*\{/g)) {
      for (const row of table[1].matchAll(/\(\s*"(\w+)"\s*,\s*json!\(/g)) found.add(row[1]);
    }
  }
  if (side === "Swift") {
    for (const match of code.matchAll(/(?:\bWireEvent\.|\bcase\s+\.|\.event\(\.)(\w+)\s*\(/g)) {
      found.add(snakeCase(match[1]));
    }
    for (const match of code.matchAll(/\.(\w+)\(\s*([A-Z]\w*)\(/g)) {
      if (match[1].toLowerCase() === match[2].toLowerCase()) found.add(snakeCase(match[1]));
    }
  }
}

function snakeCase(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function covered(side, { roots, source }) {
  const found = new Set();

  for (const root of roots) {
    for (const path of files(root)) {
      if (source.test(path)) {
        sourceKinds(read(path), side, found);
      } else if (path.endsWith(".json")) {
        fixtureKinds(JSON.parse(read(path)), found);
      } else if (path.endsWith(".jsonl")) {
        for (const line of read(path).trim().split(/\r?\n/)) fixtureKinds(JSON.parse(line), found);
      }
    }
  }
  return found;
}

const allowlistPath = ".github/coverage/contract-kind-gaps.txt";
const entries = contents => contents.split(/\r?\n/).filter(Boolean);
const allowed = entries(read(allowlistPath));
const missing = new Set();
for (const [side, suite] of Object.entries(suites)) {
  const found = covered(side, suite);
  for (const kind of kinds) if (!found.has(kind)) missing.add(`${side} ${kind}`);
}

const failures = [];
for (const gap of missing) if (!allowed.includes(gap)) failures.push(`Missing proof: ${gap}`);
for (const gap of allowed) if (!missing.has(gap)) failures.push(`Remove stale allowance: ${gap}`);
if (new Set(allowed).size !== allowed.length) failures.push("Duplicate gap allowance");

if (process.argv[2]) {
  const previous = entries(read(process.argv[2]));
  for (const gap of allowed) if (!previous.includes(gap)) failures.push(`Allowlist grew: ${gap}`);
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`${kinds.size} contract kinds across ${Object.keys(suites).length} sides, ${missing.size} existing gaps`);
}
