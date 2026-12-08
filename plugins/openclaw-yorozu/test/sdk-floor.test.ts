import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { blank, check, floor, HANDED_ON, OPTIONAL, runtimeExports, scan, shipped } from "../scripts/check-sdk-floor.mjs";

type Use = { file: string; sub: string; name: string | null };
type Scan = { uses: Use[]; problems: string[] };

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
  return [one, renamed, space.inside, fallback, beside, lazy, local, whole.part, value] as AlsoAType;
}
`;

const CLAIMS = `
export async function warnBackendClaims(cfg: OpenClawConfig, log?: Log, signal?: AbortSignal): Promise<void> {
  try {
    const [{ listChatCommands }, skills, { matchPluginCommand }] = await Promise.all([
      import("openclaw/plugin-sdk/command-auth-native"),
      import("openclaw/plugin-sdk/skill-commands-runtime"),
      import("openclaw/plugin-sdk/plugin-runtime"),
    ]);
    const { prepareSkillCommandsForAgents: prepare }: Partial<typeof skills> = skills;
    const skillCommands = prepare ? await prepare({ cfg, signal }) : skills.listSkillCommandsForAgents({ cfg });
    const commands: ClaimCommand[] = listChatCommands({ skillCommands });
    const plugin = matchPluginCommand("/backend hermes");
    log?.warn(String([commands, plugin]));
  } catch (error) {
    log?.warn(String(error));
  }
}
`;

const SPACES = `
import * as space from "openclaw/plugin-sdk/space";

type Old = { old(): void };
const again: Partial<typeof space> = space;

export async function later() {
  const whole = await import("openclaw/plugin-sdk/whole");
  const { picked, other: renamed } = whole;
  return [space.inside, again?.aliased, (whole as unknown as Old).old(), whole.part(picked, renamed)];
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

function hostFor(t: TestContext, uses: Use[], without: string[] = []): string {
  const wanted = new Map<string, Set<string>>();
  for (const { sub, name } of uses) {
    const names = wanted.get(sub) ?? new Set();
    wanted.set(sub, names);
    if (name && !without.includes(name)) names.add(name);
  }
  return host(
    t,
    Object.fromEntries([...wanted.keys()].map((sub) => [sub, entry(sub)])),
    Object.fromEntries([...wanted].map(([sub, names]) => [sub, `import{t as a}from"../chunk.mjs";export{${[...names].join(",")}};`])),
  );
}

const entry = (sub: string) => `./dist/plugin-sdk/${sub}.js`;
const names = (uses: Use[], sub: string) => uses.filter((use) => use.sub === sub).map((use) => use.name);
const source = (file: string) => scan(file, readFileSync(path.join(plugin, file), "utf8")) as Scan;
const exported = (code: string) => [...runtimeExports("fixture.js", code).names].sort();

test("the floor is read from peerDependencies.openclaw, and only as >=x.y.z", () => {
  assert.equal(floor({ peerDependencies: { openclaw: ">=2026.10.5" } }), "2026.10.5");
  for (const range of ["^2026.10.5", ">=2026.10", ">=2026.10.5 <2027", "2026.10.5", undefined]) {
    assert.throws(() => floor({ peerDependencies: { openclaw: range } }), /peerDependencies\.openclaw must be/, String(range));
  }
  assert.match(floor(JSON.parse(readFileSync(path.join(plugin, "package.json"), "utf8"))), /^\d+\.\d+\.\d+$/);
});

test("imports are collected after the types are stripped: named, default, namespace, re-export and dynamic", () => {
  const { uses, problems } = scan("src/fixture.ts", SOURCE) as Scan;
  assert.deepEqual(problems, []);
  assert.deepEqual(names(uses, "types-only"), [], "a type-only import is not a runtime import");
  assert.deepEqual(names(uses, "named"), [null, "one", "two"], "the type specifier is dropped and the imported name is kept, not its alias");
  assert.deepEqual(names(uses, "space"), [null, "inside"], "a namespace import asks for the names read from it");
  assert.deepEqual(names(uses, "fallback"), [null, "default", "beside"]);
  assert.deepEqual(names(uses, "again"), [null, "passed"]);
  assert.deepEqual(names(uses, "lazy"), [null, "lazy", "key"], "a destructured dynamic import asks for each key");
  assert.deepEqual(names(uses, "whole"), [null, "part"]);
});

test("a mention of the SDK that is not a readable import is a problem, not a pass", () => {
  for (const code of [
    'const where = "openclaw/plugin-sdk/somewhere";',
    'const { a: { b } } = await import("openclaw/plugin-sdk/nested");',
    'const { "quoted": c } = await import("openclaw/plugin-sdk/quoted");',
    'const { a, ...others } = await import("openclaw/plugin-sdk/rest");',
    `const text = 'import { a } from "openclaw/plugin-sdk/in-a-string"';`,
  ]) {
    assert.notDeepEqual(scan("src/odd.js", code).problems, [], code);
  }
});

test("a comment in the plugin's sources is not an import", () => {
  const { uses, problems } = scan("src/fixture.js", [
    '// import { gone } from "openclaw/plugin-sdk/commented";',
    '/* const { blocked } = await import("openclaw/plugin-sdk/blocked"); */',
    'import { kept } from "openclaw/plugin-sdk/real"; // openclaw/plugin-sdk/mentioned',
    'const pattern = /["\']/, half = kept / 2;',
    'const { late } = await import("openclaw/plugin-sdk/later");',
  ].join("\n")) as Scan;
  assert.deepEqual(problems, []);
  assert.deepEqual(uses.map((use) => `${use.sub} ${use.name}`), ["real null", "real kept", "later null", "later late"]);
});

test("names taken through Promise.all are matched to their imports, in the lines of backends.ts", (t) => {
  const { uses, problems } = scan("src/backends.ts", CLAIMS) as Scan;
  assert.deepEqual(problems, []);
  assert.deepEqual(names(uses, "command-auth-native"), [null, "listChatCommands"]);
  assert.deepEqual(names(uses, "skill-commands-runtime"), [null, "prepareSkillCommandsForAgents", "listSkillCommandsForAgents"]);
  assert.deepEqual(names(uses, "plugin-runtime"), [null, "matchPluginCommand"]);
  const subs = ["command-auth-native", "skill-commands-runtime", "plugin-runtime"];
  const against = (auth: string, runtime: string) => check(uses, host(t, Object.fromEntries(subs.map((sub) => [sub, entry(sub)])), {
    "command-auth-native": `export{${auth}};`,
    "skill-commands-runtime": "export{listSkillCommandsForAgents};",
    "plugin-runtime": `export{${runtime}};`,
  })) as string[];
  assert.deepEqual(against("listChatCommands,listNativeCommandSpecs", "executePluginCommand,matchPluginCommand"), []);
  assert.deepEqual(against("listNativeCommandSpecs", "executePluginCommand,matchPluginCommand"),
    ["openclaw@1.2.3: ./plugin-sdk/command-auth-native does not export listChatCommands (imported by src/backends.ts)"]);
  assert.deepEqual(against("listChatCommands,listNativeCommandSpecs", "executePluginCommand"),
    ["openclaw@1.2.3: ./plugin-sdk/plugin-runtime does not export matchPluginCommand (imported by src/backends.ts)"]);
});

test("the real backends.ts and cron.ts fail for each missing export, except the ones the plugin takes only when they are there", (t) => {
  const uses = ["src/backends.ts", "src/cron.ts"].flatMap((file) => {
    const found = source(file);
    assert.deepEqual(found.problems, [], file);
    return found.uses;
  });
  assert.deepEqual(check(uses, hostFor(t, uses)), []);
  for (const name of ["listChatCommands", "matchPluginCommand", "loadCronStore", "listSkillCommandsForAgents", "resolveCronStorePath"]) {
    const problems = check(uses, hostFor(t, uses, [name])) as string[];
    assert.equal(problems.length, 1, `${name}:\n${problems.join("\n")}`);
    assert.match(problems[0], new RegExp(`does not export ${name} \\(imported by src/(backends|cron)\\.ts\\)`));
  }
  const optional = ["resolveCronStorePathAsync", "prepareSkillCommandsForAgents"];
  for (const name of optional) assert.ok(uses.some((use) => use.name === name), `${name} is read from the sources`);
  assert.deepEqual(check(uses, hostFor(t, uses, optional)), [], "a name on the list may be missing");
});

test("a namespace gives the names read from it: members, a destructure, an alias and a cast", () => {
  const { uses, problems } = scan("src/fixture.ts", SPACES) as Scan;
  assert.deepEqual(problems, []);
  assert.deepEqual(names(uses, "space"), [null, "inside", "aliased"]);
  assert.deepEqual(names(uses, "whole"), [null, "picked", "other", "old", "part"]);
});

test("a namespace or an import whose names cannot be read is a problem that names the file", () => {
  for (const code of [
    'const ns = await import("openclaw/plugin-sdk/passed");\nhand(ns);',
    'const ns = await import("openclaw/plugin-sdk/called");\nhand(ns).name();',
    'const ns = await import("openclaw/plugin-sdk/keyed");\nns[key]();',
    'import * as ns from "openclaw/plugin-sdk/spread";\nexport const all = { ...ns };',
    'import * as ns from "openclaw/plugin-sdk/shorthand";\nexport const all = { ns };',
    'export * from "openclaw/plugin-sdk/star";',
    'run(await import("openclaw/plugin-sdk/argument"));',
    'const part = (await import("openclaw/plugin-sdk/grouped")).part;',
    'const { a } = await import("openclaw/plugin-sdk/chained").then((ns) => ns.inner);',
    'const all = await Promise.all([import("openclaw/plugin-sdk/listed")]);',
    'const [a] = await Promise.all([import("openclaw/plugin-sdk/mapped").then((ns) => ns.a)]);',
    'const [{ a }, ...others] = await Promise.all([import("./a.js"), import("openclaw/plugin-sdk/rest")]);',
    'const [{ a: { b } }] = await Promise.all([import("openclaw/plugin-sdk/nested")]);',
  ]) {
    const { problems } = scan("src/odd.js", code) as Scan;
    assert.equal(problems.length, 1, `${code}\n${problems.join("\n")}`);
    assert.match(problems[0], /^src\/odd\.js(:\d+)?: /, code);
  }
});

test("Promise.all pairs each binding with its own import and leaves the others alone", () => {
  const { uses, problems } = scan("src/fixture.js", [
    "const [local, { a, b: c }, , ns] = await Promise.all([",
    '  import("./local.js"),',
    '  import("openclaw/plugin-sdk/second"),',
    '  import("openclaw/plugin-sdk/skipped"),',
    '  import("openclaw/plugin-sdk/fourth"),',
    '  import("openclaw/plugin-sdk/unbound"),',
    "]);",
    "export const all = [local, a, c, ns.d];",
  ].join("\n")) as Scan;
  assert.deepEqual(problems, []);
  assert.deepEqual(names(uses, "second"), [null, "a", "b"]);
  assert.deepEqual(names(uses, "skipped"), [null]);
  assert.deepEqual(names(uses, "fourth"), [null, "d"]);
  assert.deepEqual(names(uses, "unbound"), [null]);
});

test("only a module on the handed-on list may be passed along whole", () => {
  const handed = (sub: string) => scan("src/fixture.js", `export const load = async () => ({ part: await import("openclaw/plugin-sdk/${sub}") });`) as Scan;
  for (const sub of HANDED_ON as string[]) {
    assert.deepEqual(handed(sub).problems, [], sub);
    assert.deepEqual(names(handed(sub).uses, sub), [null], "the subpath is still asked for");
  }
  assert.equal(handed("routing").problems.length, 1);
});

test("the plugin's own sources are read without a problem and name what the relay imports", () => {
  const uses: Use[] = [];
  for (const file of shipped(plugin) as string[]) {
    const found = source(file);
    assert.deepEqual(found.problems, [], file);
    uses.push(...found.uses);
  }
  const takes = (file: string, sub: string, name: string | null) => uses.some((use) => use.file === file && use.sub === sub && use.name === name);
  assert.ok(takes("src/relay.ts", "fetch-runtime", "captureEffectAuthority"));
  assert.ok(takes("src/external.ts", "session-transcript-runtime", "appendSessionTranscriptMessageByIdentity"));
  assert.ok(takes("src/backends.ts", "command-auth-native", "listChatCommands"));
  assert.ok(takes("src/backends.ts", "plugin-runtime", "matchPluginCommand"));
  assert.ok(takes("src/cron.ts", "cron-store-runtime", "loadCronStore"));
  assert.ok(takes("src/session-store.ts", "session-store-runtime", "getSessionEntry"));
  assert.ok(!uses.some((use) => use.sub === "channel-contract"), "channel-contract is imported for its types only");
  assert.ok(!uses.some((use) => /^test\/|\.test\.ts$|\.d\.ts$/.test(use.file)));
  for (const [sub, optional] of Object.entries(OPTIONAL as Record<string, string[]>)) {
    for (const name of optional) assert.ok(uses.some((use) => use.sub === sub && use.name === name), `${sub} ${name} is on the optional list and no source reads it`);
  }
  for (const sub of HANDED_ON as string[]) {
    assert.deepEqual([...new Set(names(uses, sub))], [null], `${sub} is on the handed-on list`);
  }
});

test("runtime exports are the exported names of a list and of a declaration, minified or not", () => {
  const code = 'import{t as a}from"../chunk.mjs";export{a as one,b};\nexport const two = 1;\nexport async function three() {}\nexport class Four {}\nexport default 5;\n';
  assert.deepEqual(exported(code), ["Four", "b", "default", "one", "three", "two"]);
  assert.equal(runtimeExports("fixture.js", code).unresolved, undefined);
  assert.equal(runtimeExports("fixture.js", 'export * from "./chunk.js";').unresolved, "export *");
  assert.ok(runtimeExports("fixture.js", "export const { a, b } = c;").unresolved);
  assert.deepEqual(exported('import{t as a}from"../chunk.mjs";import"../other.mjs";export{a as b,c};'), ["b", "c"]);
});

test("export text in a comment, a string, a template or a regular expression is not an export", () => {
  for (const hidden of [
    "// export const hidden = 1;",
    "/* export { hidden };\n   export function hidden() {} */",
    'const text = "export const hidden = 1; // \\" export { hidden }";',
    "const text = 'export { hidden } /* ';",
    "const text = `export const hidden = 1;\n${`export { hidden }`} export class hidden {}`;",
    'const shape = /export const hidden = 1/.test(input), other = [/[/"]export { hidden }/g];',
    'const line = "\\\nexport { hidden }";',
  ]) {
    assert.deepEqual(exported(`${hidden}\nconst x = 1;\nexport { x };\n`), ["x"], hidden);
    assert.deepEqual(exported(`${hidden}export{x as y,z};`), hidden.startsWith("//") ? [] : ["y", "z"], hidden);
  }
});

test("code inside a template's ${} is still code, also when templates nest", () => {
  const code = "const text = `a ${pick({ b: `c ${d} export const hidden = 1` })} e`; export const kept = 1;";
  const gap = (length: number) => " ".repeat(length);
  assert.equal(blank("fixture.js", code), ["const text = `", "${pick({ b: `", "${d}" + gap(22), "` })}", "`; export const kept = 1;"].join(gap(2)));
  assert.equal(blank("fixture.js", code, true), code, "with strings kept, only comments are blanked");
  assert.equal(blank("fixture.js", "a /* b */ + 'c' // d\n+ e", true), `a ${gap(7)} + 'c' ${gap(4)}\n+ e`);
  assert.equal(blank("fixture.js", "a /* b */ + 'c' // d\n+ e"), `a ${gap(7)} + ' ' ${gap(4)}\n+ e`);
  assert.deepEqual(exported(code), ["kept"]);
});

test("a slash after a value divides, and a slash where a value is due starts a regular expression", () => {
  assert.deepEqual(exported("const half = total / 2, rest = (total) / parts[0] / 2; export const kept = half / rest;"), ["kept"]);
  assert.deepEqual(exported("let i = 0; const a = i++ / 2; export const kept = a / 1;"), ["kept"]);
  assert.deepEqual(exported("const a = `${b}` / 2; export const kept = a / 1;"), ["kept"]);
  assert.deepEqual(exported("const cut = (text) => text.replace(/export const hidden = \\//g, ''); export const kept = cut;"), ["kept"]);
  assert.deepEqual(exported("function is(text) { return /export { hidden }/.test(text); } export { is as kept };"), ["kept"]);
});

test("a file the tokenizer cannot finish fails with the file's name", (t) => {
  for (const [code, what] of [
    ['const a = "open;\nexport { a };', "string"],
    ["export const a = 1; /* open", "block comment"],
    ["const a = `open ${b", "template literal"],
    ["const a = `open", "template literal"],
    ["const a = /open;\n", "regular expression"],
  ]) {
    assert.throws(() => runtimeExports("dist/plugin-sdk/broken.js", code), new RegExp(`^Error: dist/plugin-sdk/broken\\.js:1: unterminated ${what}`), code);
    assert.throws(() => scan("src/broken.js", code), new RegExp(`^Error: src/broken\\.js:1: unterminated ${what}`), code);
  }
  const { uses } = scan("src/fixture.js", 'import { one } from "openclaw/plugin-sdk/named";');
  const root = host(t, { named: entry("named") }, { named: "export const one = 'open;\n" });
  assert.throws(() => check(uses, root), /openclaw@1\.2\.3 dist\/plugin-sdk\/named\.js:1: unterminated string/);
});

test("a host that has every subpath and name passes", (t) => {
  const { uses } = scan("src/fixture.ts", SOURCE);
  const subs = ["named", "space", "fallback", "again", "lazy", "whole"];
  const root = host(t, Object.fromEntries(subs.map((sub) => [sub, entry(sub)])), {
    named: "export{a as one,b as two};",
    space: "export const inside = 1;\n",
    fallback: "const f = 1;\nexport { f as default, f as beside };\n",
    again: "export function passed() {}\n",
    lazy: "export const lazy = 1;\nexport const key = 2;\n",
    whole: "export{a as part};\n",
  });
  assert.deepEqual(check(uses, root), []);
});

test("a missing subpath, a missing name, a missing destructured name and an `export *` that hides the answer each fail", (t) => {
  const { uses } = scan("src/fixture.ts", SOURCE);
  const root = host(t, { named: entry("named"), fallback: entry("fallback"), again: "./dist/elsewhere.js", lazy: entry("lazy"), whole: entry("whole") }, {
    named: "export{a as one,two as renamed};",
    fallback: "export * from './chunk.js';\nexport const beside = 1;\n",
    lazy: "export const lazy = 1;\n// export const key = 2;\n",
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

test("a name is optional only when the list has it for that subpath", (t) => {
  const { uses } = scan("src/fixture.js", 'import * as cron from "openclaw/plugin-sdk/cron-store-runtime"; cron.loadCronStore; cron.resolveCronStorePathAsync;\nimport { resolveCronStorePathAsync as other } from "openclaw/plugin-sdk/routing";');
  const root = host(t, { "cron-store-runtime": entry("cron-store-runtime"), routing: entry("routing") }, { "cron-store-runtime": "export{};", routing: "export{};" });
  assert.deepEqual((check(uses, root) as string[]).sort(), [
    "openclaw@1.2.3: ./plugin-sdk/cron-store-runtime does not export loadCronStore (imported by src/fixture.js)",
    "openclaw@1.2.3: ./plugin-sdk/routing does not export resolveCronStorePathAsync (imported by src/fixture.js)",
  ]);
});

test("optional SDK names must exist for static imports and re-exports", (t) => {
  for (const [kind, sub, name] of [
    ["import", "cron-store-runtime", "resolveCronStorePathAsync"],
    ["export", "skill-commands-runtime", "prepareSkillCommandsForAgents"],
  ]) {
    const file = "src/static.js";
    const { uses, problems } = scan(file, `${kind} { ${name} } from "openclaw/plugin-sdk/${sub}";`);
    assert.deepEqual(problems, []);
    assert.deepEqual(check(uses, host(t, { [sub]: entry(sub) }, { [sub]: "export {};" })), [
      `openclaw@1.2.3: ./plugin-sdk/${sub} does not export ${name} (imported by ${file})`,
    ]);
    assert.deepEqual(check(uses, host(t, { [sub]: entry(sub) }, { [sub]: `export const ${name} = 1;` })), []);
  }
});

test("optional SDK names may still be read dynamically on older hosts", (t) => {
  const sub = "cron-store-runtime";
  const source = [
    'const ns = await import("openclaw/plugin-sdk/cron-store-runtime");',
    'const { resolveCronStorePathAsync } = await import("openclaw/plugin-sdk/cron-store-runtime");',
    "ns.resolveCronStorePathAsync;",
  ].join("\n");
  const { uses, problems } = scan("src/dynamic.js", source);
  assert.deepEqual(problems, []);
  assert.equal(names(uses, sub).filter((name) => name === "resolveCronStorePathAsync").length, 2);
  assert.deepEqual(check(uses, host(t, { [sub]: entry(sub) }, { [sub]: "export {};" })), []);
});

test("a regex after a control condition cannot supply runtime exports", () => {
  for (const condition of ["if (check(ok))", "while (ok)", "for (;;)"]) {
    const code = `${condition} /export { hidden }/.test(text);\nexport { kept };`;
    assert.ok(!blank("fixture.js", code).includes("hidden"));
    assert.deepEqual(exported(code), ["kept"]);
  }
  for (const code of ["(a + b) / 2 / total;", "f(x) / y;", "obj.if(x) / y;"]) {
    assert.deepEqual(exported(`${code}\nexport { kept };`), ["kept"]);
  }
});

test("Promise.all with a spread cannot reliably pair SDK names", () => {
  const sdk = 'import("openclaw/plugin-sdk/command-auth-native")';
  for (const code of [
    `const [{ listChatCommands }] = await Promise.all([...prefix, ${sdk}]);`,
    `const [{ listChatCommands }] = await Promise.all([${sdk}, ...suffix]);`,
    `const [...rest] = await Promise.all([${sdk}]);`,
  ]) {
    assert.match(scan("src/spread.js", code).problems.join("\n"), /src\/spread\.js:1: cannot pair .*spread/, code);
  }
  assert.deepEqual(scan("src/local.js", "const [local] = await Promise.all([...prefix]);").problems, []);
});
