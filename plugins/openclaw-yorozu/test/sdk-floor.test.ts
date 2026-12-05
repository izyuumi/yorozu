import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { check, floor, runtimeExports, scan, shipped } from "../scripts/check-sdk-floor.mjs";

type Use = { file: string; sub: string; name: string | null };

const plugin = fileURLToPath(new URL("..", import.meta.url));

const SOURCE = `
import type { OnlyAType } from "openclaw/plugin-sdk/types-only";
import { one, type AlsoAType, two as renamed } from "openclaw/plugin-sdk/named";
import * as space from "openclaw/plugin-sdk/space";
import fallback, { beside } from "openclaw/plugin-sdk/fallback";
export { passed as on } from "openclaw/plugin-sdk/again";

export async function later(value: OnlyAType): Promise<AlsoAType> {
  const { lazy, key: local }: Partial<typeof space> = await import("openclaw/plugin-sdk/lazy");
  const whole = await import("openclaw/plugin-sdk/whole");
  return [one, renamed, space, fallback, beside, lazy, local, whole, value] as AlsoAType;
}
`;

function host(t: TestContext, subpaths: Record<string, string>, files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "yorozu-sdk-floor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "dist/plugin-sdk"), { recursive: true });
  const exports = Object.fromEntries(Object.entries(subpaths).map(([sub, target]) => [`./plugin-sdk/${sub}`, { types: `${target}.d.ts`, default: target }]));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "openclaw", version: "1.2.3", exports }));
  for (const [sub, code] of Object.entries(files)) writeFileSync(path.join(root, "dist/plugin-sdk", `${sub}.js`), code);
  return root;
}

const entry = (sub: string) => `./dist/plugin-sdk/${sub}.js`;
const names = (uses: Use[], sub: string) => uses.filter((use) => use.sub === sub).map((use) => use.name);

test("the floor is read from peerDependencies.openclaw, and only as >=x.y.z", () => {
  assert.equal(floor({ peerDependencies: { openclaw: ">=2026.10.5" } }), "2026.10.5");
  for (const range of ["^2026.10.5", ">=2026.10", ">=2026.10.5 <2027", "2026.10.5", undefined]) {
    assert.throws(() => floor({ peerDependencies: { openclaw: range } }), /peerDependencies\.openclaw must be/, String(range));
  }
  assert.match(floor(JSON.parse(readFileSync(path.join(plugin, "package.json"), "utf8"))), /^\d+\.\d+\.\d+$/);
});

test("imports are collected after the types are stripped: named, default, namespace, re-export and dynamic", () => {
  const { uses, problems } = scan("src/fixture.ts", SOURCE) as { uses: Use[]; problems: string[] };
  assert.deepEqual(problems, []);
  assert.deepEqual(names(uses, "types-only"), [], "a type-only import is not a runtime import");
  assert.deepEqual(names(uses, "named"), [null, "one", "two"], "the type specifier is dropped and the imported name is kept, not its alias");
  assert.deepEqual(names(uses, "space"), [null], "a namespace import asks for the subpath only");
  assert.deepEqual(names(uses, "fallback"), [null, "default", "beside"]);
  assert.deepEqual(names(uses, "again"), [null, "passed"]);
  assert.deepEqual(names(uses, "lazy"), [null, "lazy", "key"], "a destructured dynamic import asks for each key");
  assert.deepEqual(names(uses, "whole"), [null]);
});

test("a mention of the SDK that is not a readable import is a problem, not a pass", () => {
  for (const source of [
    'const where = "openclaw/plugin-sdk/somewhere";',
    'const { a: { b } } = await import("openclaw/plugin-sdk/nested");',
    'const { "quoted": c } = await import("openclaw/plugin-sdk/quoted");',
  ]) {
    assert.notDeepEqual(scan("src/odd.js", source).problems, [], source);
  }
});

test("the plugin's own sources are read without a problem and name what the relay imports", () => {
  const uses: Use[] = [];
  for (const file of shipped(plugin) as string[]) {
    const found = scan(file, readFileSync(path.join(plugin, file), "utf8"));
    assert.deepEqual(found.problems, [], file);
    uses.push(...found.uses);
  }
  assert.ok(uses.some((use) => use.file === "src/relay.ts" && use.sub === "fetch-runtime" && use.name === "captureEffectAuthority"));
  assert.ok(uses.some((use) => use.file === "src/hermes-turn.ts" && use.sub === "session-transcript-runtime" && use.name === "appendSessionTranscriptMessageByIdentity"));
  assert.ok(!uses.some((use) => use.sub === "channel-contract"), "channel-contract is imported for its types only");
  assert.ok(!uses.some((use) => /^test\/|\.test\.ts$|\.d\.ts$/.test(use.file)));
});

test("runtime exports are the exported names of a list and of a declaration, minified or not", () => {
  const code = 'import{t as a}from"../chunk.mjs";export{a as one,b};\nexport const two = 1;\nexport async function three() {}\nexport class Four {}\nexport default 5;\n';
  assert.deepEqual([...runtimeExports(code).names].sort(), ["Four", "b", "default", "one", "three", "two"]);
  assert.equal(runtimeExports(code).unresolved, undefined);
  assert.equal(runtimeExports('export * from "./chunk.js";').unresolved, "export *");
  assert.ok(runtimeExports("export const { a, b } = c;").unresolved);
});

test("a host that has every subpath and name passes", (t) => {
  const { uses } = scan("src/fixture.ts", SOURCE);
  const subs = ["named", "space", "fallback", "again", "lazy", "whole"];
  const root = host(t, Object.fromEntries(subs.map((sub) => [sub, entry(sub)])), {
    named: "export{a as one,b as two};",
    space: "export * from './chunk.js';",
    fallback: "const f = 1;\nexport { f as default, f as beside };\n",
    again: "export function passed() {}\n",
    lazy: "export const lazy = 1;\nexport const key = 2;\n",
    whole: "export {};\n",
  });
  assert.deepEqual(check(uses, root), []);
});

test("a missing subpath, a missing name, a missing destructured name and an `export *` that hides the answer each fail", (t) => {
  const { uses } = scan("src/fixture.ts", SOURCE);
  const root = host(t, { named: entry("named"), fallback: entry("fallback"), again: "./dist/elsewhere.js", lazy: entry("lazy"), whole: entry("whole") }, {
    named: "export{a as one,two as renamed};",
    fallback: "export * from './chunk.js';\nexport const beside = 1;\n",
    lazy: "export const lazy = 1;\n",
  });
  const problems = check(uses, root) as string[];
  const one = (pattern: RegExp) => assert.equal(problems.filter((problem) => pattern.test(problem)).length, 1, `${pattern} in\n${problems.join("\n")}`);
  one(/openclaw@1\.2\.3 has no \.\/plugin-sdk\/space in its exports \(imported by src\/fixture\.ts\)/);
  one(/\.\/plugin-sdk\/named does not export two \(imported by src\/fixture\.ts\)/);
  one(/\.\/plugin-sdk\/lazy does not export key /);
  one(/dist\/plugin-sdk\/fallback\.js has `export \*`.*whether default is exported/);
  one(/maps \.\/plugin-sdk\/again to .*elsewhere/);
  one(/names dist\/plugin-sdk\/whole\.js for \.\/plugin-sdk\/whole and has no such file/);
  assert.equal(problems.length, 6, problems.join("\n"));
});
