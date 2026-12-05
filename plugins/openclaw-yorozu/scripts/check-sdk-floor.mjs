import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SDK = "openclaw/plugin-sdk/";
const FIXED = /\b(import|export)\s*(?:([\w$]+)\s*,?\s*)?(?:(\*)\s*(?:as\s+[\w$]+\s*)?|\{([^{}]*)\}\s*)?(from\s*)?(["'])openclaw\/plugin-sdk\/([^"']+)\6/g;
const DYNAMIC = /\bimport\s*\(\s*(["'])openclaw\/plugin-sdk\/([^"']+)\1\s*\)/g;
const EXPORT_LIST = /\bexport\s*\{([^{}]*)\}/g;
const EXPORT_DECLARED = /\bexport\s+(?:(default)\b|(?:async\s+)?(?:const|let|var|class|function\s*\*?)\s*([\w$]+)?)/g;
const EXPORT_STAR = /\bexport\s*\*/;

const items = (list) => list.split(",").map((item) => item.trim()).filter((item) => item && !item.startsWith("..."));

export function floor(manifest) {
  const range = manifest.peerDependencies?.openclaw;
  const version = /^>=(\d+\.\d+\.\d+)$/.exec(range ?? "")?.[1];
  if (!version) throw new Error(`peerDependencies.openclaw must be >=<major>.<minor>.<patch>, got ${JSON.stringify(range)}`);
  return version;
}

export function shipped(plugin) {
  const walk = (dir) => readdirSync(join(plugin, dir), { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? walk(posix.join(dir, entry.name)) : [posix.join(dir, entry.name)]));
  return ["index.ts", "setup-entry.ts", ...walk("src")].filter((path) => /\.(ts|js)$/.test(path) && !/\.(d|test)\.ts$/.test(path));
}

export function scan(file, source) {
  const code = file.endsWith(".ts") ? stripTypeScriptTypes(source, { mode: "strip" }) : source;
  const uses = [];
  const problems = [];
  const read = new Set();
  const use = (at, sub, list, shape) => {
    read.add(at);
    uses.push({ file, sub, name: null });
    for (const item of list) {
      const name = shape.exec(item)?.[1];
      if (name) uses.push({ file, sub, name });
      else problems.push(`${file}: cannot read ${JSON.stringify(item)} in its import of ${SDK}${sub}`);
    }
  };
  for (const match of code.matchAll(FIXED)) {
    const [text, kind, fallback, star, list, from, , sub] = match;
    if (!from && (kind === "export" || fallback || star || list !== undefined)) continue;
    use(match.index + text.lastIndexOf(SDK), sub, [...(fallback ? ["default"] : []), ...items(list ?? "")], /^([\w$]+)(?:\s+as\s+[\w$]+)?$/);
  }
  for (const match of code.matchAll(DYNAMIC)) {
    const before = code.slice(0, match.index);
    const list = /\{([^{}]*)\}\s*=\s*\(?\s*await\s+$/.exec(before)?.[1];
    if (list === undefined && /\}\s*=\s*\(?\s*await\s+$/.test(before)) {
      problems.push(`${file}: cannot read the names it takes from import("${SDK}${match[2]}")`);
    }
    use(match.index + match[0].indexOf(SDK), match[2], items(list ?? ""), /^([\w$]+)\s*(?:[:=][^]*)?$/);
  }
  for (let at = code.indexOf(SDK); at !== -1; at = code.indexOf(SDK, at + 1)) {
    if (!read.has(at)) problems.push(`${file}:${code.slice(0, at).split("\n").length}: names ${SDK}… outside an import this check can read`);
  }
  return { uses, problems };
}

export function runtimeExports(code) {
  const names = new Set();
  for (const [, list] of code.matchAll(EXPORT_LIST)) {
    for (const item of items(list)) names.add(item.split(/\s+as\s+/).at(-1));
  }
  let unresolved = EXPORT_STAR.test(code) ? "export *" : undefined;
  for (const [text, fallback, name] of code.matchAll(EXPORT_DECLARED)) {
    if (fallback ?? name) names.add(fallback ?? name);
    else unresolved ??= text.trim();
  }
  return { names, unresolved };
}

export function check(uses, root) {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const host = `openclaw@${manifest.version}`;
  const problems = new Set();
  const entries = new Map();
  for (const { file, sub, name } of uses) {
    const entry = manifest.exports?.[`./plugin-sdk/${sub}`];
    const path = `dist/plugin-sdk/${sub}.js`;
    if (entry === undefined) {
      problems.add(`${host} has no ./plugin-sdk/${sub} in its exports (imported by ${file})`);
      continue;
    }
    if ((entry?.import ?? entry?.default ?? entry) !== `./${path}`) {
      problems.add(`${host} maps ./plugin-sdk/${sub} to ${JSON.stringify(entry)}, and this check reads only ./${path}`);
      continue;
    }
    if (!existsSync(join(root, path))) {
      problems.add(`${host} names ${path} for ./plugin-sdk/${sub} and has no such file`);
      continue;
    }
    if (name === null) continue;
    if (!entries.has(path)) entries.set(path, runtimeExports(readFileSync(join(root, path), "utf8")));
    const { names, unresolved } = entries.get(path);
    if (names.has(name)) continue;
    problems.add(unresolved
      ? `${host}: ${path} has \`${unresolved}\`, which this check cannot follow, so it cannot tell whether ${name} is exported (imported by ${file})`
      : `${host}: ./plugin-sdk/${sub} does not export ${name} (imported by ${file})`);
  }
  return [...problems];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const version = floor(JSON.parse(readFileSync(join(plugin, "package.json"), "utf8")));
  const uses = [];
  const problems = [];
  for (const file of shipped(plugin)) {
    const found = scan(file, readFileSync(join(plugin, file), "utf8"));
    uses.push(...found.uses);
    problems.push(...found.problems);
  }
  const temp = mkdtempSync(join(tmpdir(), "openclaw-sdk-floor-"));
  try {
    execFileSync("npm", ["pack", `openclaw@${version}`, "--pack-destination", temp, "--loglevel=error"], { cwd: temp, stdio: ["ignore", "ignore", "inherit"] });
    const tarball = readdirSync(temp).find((name) => name.endsWith(".tgz"));
    execFileSync("tar", ["-xzf", join(temp, tarball), "-C", temp, "package/package.json", "package/dist/plugin-sdk"], { stdio: ["ignore", "ignore", "inherit"] });
    problems.push(...check(uses, join(temp, "package")));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  const subpaths = new Set(uses.map((use) => use.sub));
  const names = new Set(uses.filter((use) => use.name).map((use) => `${use.sub} ${use.name}`));
  console.log(`OK: openclaw@${version} has the ${subpaths.size} plugin-sdk subpaths the plugin imports and the ${names.size} names it takes from them.`);
}
