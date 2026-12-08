import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SDK = "openclaw/plugin-sdk/";

export const OPTIONAL = {
  "command-auth-native": ["resolveCommandAuthorizationAsync"],
  "cron-store-runtime": ["resolveCronStorePathAsync"],
  "session-store-runtime": ["getSessionEntryAsync", "listSessionEntriesAsync", "loadTranscriptEvents", "prepareSessionEntryPatch", "readTranscriptStatsAsync"],
  "skill-commands-runtime": ["prepareSkillCommandsForAgents"],
};
export const HANDED_ON = ["agent-runtime", "provider-auth"];

const FIXED = /(?<![\w$.])(?<kind>import|export)\s*(?:(?<fallback>[\w$]+)\s*,?\s*)?(?:(?<star>\*)\s*(?:as\s+(?<space>[\w$]+)\s*)?|\{(?<list>[^{}]*)\}\s*)?(?<from>from\s*)?(?<quote>["'])openclaw\/plugin-sdk\/(?<sub>[^"']+)\k<quote>/dg;
const DYNAMIC = /(?<![\w$.])import\s*\(\s*(["'])openclaw\/plugin-sdk\/([^"']+)\1\s*\)/g;
const ALL = /\[([^[\]]*)\]\s*=\s*await\s+Promise\s*\.\s*all\s*\(\s*\[([^[\]]*)\]\s*\)[ \t]*(?:[;\r\n]|$)/dg;
const TARGET = String.raw`(\{[^{}]*\}|(?<=(?<![\w$.])(?:const|let|var)\s+)[\w$]+)\s*=\s*`;
const AWAITED = new RegExp(`${TARGET}await\\s+$`);
const ASSIGNED = new RegExp(`${TARGET}$`);
const DONE = /^[ \t]*(?:[;,\r\n]|$)/;
const MEMBER = /^\s*\??\.\s*([\w$]+)/;
const GROUPED_MEMBER = /^\s*\)\s*\??\.\s*([\w$]+)/;
const EXPORT_LIST = /(?<![\w$.])export\s*\{([^{}]*)\}/g;
const EXPORT_DECLARED = /(?<![\w$.])export\s+(?:(default)\b|(?:async\s+)?(?:const|let|var|class|function\s*\*?)\s*([\w$]+)?)/g;
const EXPORT_STAR = /(?<![\w$.])export\s*\*/;
const WORD = /[\w$\u0080-￿]/;
const CONTROL_HEAD = new Set(["if", "while", "for", "with"]);
const BEFORE_OPERAND = new Set("return typeof instanceof in of new delete void throw case do else yield await".split(" "));

const ends = (last) => /^[\w$\u0080-￿)\]}]/.test(last) && !BEFORE_OPERAND.has(last);
const lastToken = (text) => /[\w$]+$|\S$/.exec(text.trimEnd())?.[0] ?? "";
const items = (list) => list.split(",").map((item) => item.trim()).filter(Boolean);

export function blank(file, code, strings = false) {
  const out = code.split("");
  const stop = (what, at) => {
    throw new Error(`${file}:${code.slice(0, at).split("\n").length}: unterminated ${what}, so this check cannot read the file`);
  };
  const wipe = (from, to) => {
    for (let i = from; i < to; i++) if (code[i] !== "\n") out[i] = " ";
  };
  const depths = [];
  const parens = [];
  let last = "";
  const template = (from) => {
    for (let i = from; i < code.length; i++) {
      if (code[i] === "\\") i++;
      else if (code[i] === "`" || code.startsWith("${", i)) {
        if (!strings) wipe(from, i);
        if (code[i] === "`") {
          last = "x";
          return i + 1;
        }
        depths.push(0);
        last = "";
        return i + 2;
      }
    }
    return stop("template literal", from - 1);
  };
  for (let at = 0; at < code.length;) {
    const char = code[at];
    const pair = code.slice(at, at + 2);
    if (/\s/.test(char)) at++;
    else if (pair === "//" || pair === "/*") {
      const found = pair === "//" ? code.indexOf("\n", at) : code.indexOf("*/", at + 2);
      if (found === -1 && pair === "/*") stop("block comment", at);
      const end = found === -1 ? code.length : pair === "/*" ? found + 2 : found;
      wipe(at, end);
      at = end;
    } else if (char === '"' || char === "'" || (char === "/" && !ends(last))) {
      let end = at + 1;
      for (let set = false; set || code[end] !== char; end++) {
        if (end >= code.length || code[end] === "\n") stop(char === "/" ? "regular expression" : "string", at);
        if (code[end] === "\\") end++;
        else if (char === "/") set = code[end] === "[" || (set && code[end] !== "]");
      }
      if (!strings) wipe(at + 1, end);
      last = "x";
      at = end + 1;
    } else if (char === "`") at = template(at + 1);
    else if (char === "}" && depths.at(-1) === 0) {
      depths.pop();
      at = template(at + 1);
    } else if (WORD.test(char)) {
      let end = at + 1;
      while (end < code.length && WORD.test(code[end])) end++;
      last = last === "." ? "x" : code.slice(at, end);
      at = end;
    } else {
      if (depths.length && (char === "{" || char === "}")) depths[depths.length - 1] += char === "{" ? 1 : -1;
      if (char === "(") parens.push(CONTROL_HEAD.has(last));
      if (char === ")" && parens.pop()) last = "";
      else last = (char === "+" || char === "-") && code[at - 1] === char ? ")" : char;
      at++;
    }
  }
  if (depths.length) stop("template literal", code.length);
  return out.join("");
}

function split(list, at) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= list.length; i++) {
    const char = list[i];
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
    else if (i === list.length || (char === "," && depth === 0)) {
      const text = list.slice(from, i);
      parts.push({ text: text.trim(), at: at + from + text.length - text.trimStart().length });
      from = i + 1;
    }
  }
  return parts;
}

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
  const stripped = file.endsWith(".ts") ? stripTypeScriptTypes(source, { mode: "strip" }) : source;
  const code = blank(file, stripped, true);
  const bare = blank(file, stripped);
  const uses = [];
  const problems = [];
  const read = new Set();
  const spaces = [];
  const where = (at) => `${file}:${code.slice(0, at).split("\n").length}`;
  const take = (sub, list, shape, mode = "member") => {
    for (const item of list) {
      const name = shape.exec(item)?.[1];
      if (name) uses.push({ file, sub, name, mode });
      else problems.push(`${file}: cannot read ${JSON.stringify(item)} in its import of ${SDK}${sub}`);
    }
  };
  const bind = (sub, target, at) => {
    const list = /^\{([^{}]*)\}$/.exec(target)?.[1];
    if (list !== undefined) take(sub, items(list), /^([\w$]+)\s*(?:[:=][^]*)?$/);
    else if (/^[\w$]+$/.test(target)) spaces.push({ sub, name: target, at });
    else if (target) problems.push(`${where(at)}: cannot read the names ${JSON.stringify(target)} takes from ${SDK}${sub}`);
  };
  const unread = (at, sub, how) => {
    if (!HANDED_ON.includes(sub)) problems.push(`${where(at)}: ${how} ${SDK}${sub}, so this check cannot tell which names it takes`);
  };

  for (const match of code.matchAll(FIXED)) {
    const { kind, fallback, star, space, list, from, sub } = match.groups;
    if (!bare.startsWith(kind, match.index)) continue;
    if (!from && (kind === "export" || fallback || star || list !== undefined)) continue;
    read.add(match.index + match[0].lastIndexOf(SDK));
    uses.push({ file, sub, name: null });
    take(sub, [...(fallback ? ["default"] : []), ...items(list ?? "")], /^([\w$]+)(?:\s+as\s+[\w$]+)?$/, "static");
    if (star && kind === "import" && space) spaces.push({ sub, name: space, at: match.indices.groups.space[0] });
    else if (star) unread(match.index, sub, "re-exports all of");
  }

  const elements = new Map();
  for (const match of bare.matchAll(ALL)) {
    const targets = split(match[1], match.indices[1][0]);
    const values = split(match[2], match.indices[2][0]);
    const spread = [...targets, ...values].find(({ text }) => text.startsWith("..."));
    values.forEach((element, i) => elements.set(element.at, { length: element.text.length, target: targets[i], spread }));
  }
  for (const match of code.matchAll(DYNAMIC)) {
    if (!bare.startsWith("import", match.index)) continue;
    const sub = match[2];
    read.add(match.index + match[0].indexOf(SDK));
    uses.push({ file, sub, name: null });
    const element = elements.get(match.index);
    const direct = AWAITED.exec(bare.slice(0, match.index));
    if (element?.spread) problems.push(`${where(element.spread.at)}: cannot pair Promise.all SDK names with a spread`);
    else if (element?.length === match[0].length) bind(sub, element.target?.text ?? "", element.target?.at);
    else if (direct && DONE.test(bare.slice(match.index + match[0].length))) bind(sub, direct[1], direct.index);
    else unread(match.index, sub, "does not give a name to its import of");
  }

  for (const space of spaces) {
    const word = new RegExp(`(?<![\\w$])${space.name.replaceAll("$", "\\$")}(?![\\w$])`, "g");
    for (const { index } of bare.matchAll(word)) {
      const before = bare.slice(0, index);
      const after = bare.slice(index + space.name.length);
      if (spaces.some((other) => other.at === index) || /(?<!\.\.)\.\s*$/.test(before)) continue;
      const open = /\(\s*$/.exec(before);
      const member = MEMBER.exec(after) ?? (open && !ends(lastToken(before.slice(0, open.index))) ? GROUPED_MEMBER.exec(after) : null);
      const assigned = ASSIGNED.exec(before);
      if (member) uses.push({ file, sub: space.sub, name: member[1], mode: "member" });
      else if (assigned && DONE.test(after)) bind(space.sub, assigned[1], assigned.index);
      else unread(index, space.sub, `uses ${space.name} in a way that hides what it reads from`);
    }
  }

  for (let at = code.indexOf(SDK); at !== -1; at = code.indexOf(SDK, at + 1)) {
    if (!read.has(at)) problems.push(`${where(at)}: names ${SDK}… outside an import this check can read`);
  }
  return { uses, problems };
}

export function runtimeExports(file, code) {
  const text = blank(file, code);
  const names = new Set();
  for (const [, list] of text.matchAll(EXPORT_LIST)) {
    for (const item of items(list)) names.add(item.split(/\s+as\s+/).at(-1));
  }
  let unresolved = EXPORT_STAR.test(text) ? "export *" : undefined;
  for (const [found, fallback, name] of text.matchAll(EXPORT_DECLARED)) {
    if (fallback ?? name) names.add(fallback ?? name);
    else unresolved ??= found.trim();
  }
  return { names, unresolved };
}

export function check(uses, root) {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const host = `openclaw@${manifest.version}`;
  const problems = new Set();
  const entries = new Map();
  for (const { file, sub, name, mode } of uses) {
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
    if (name === null || (mode === "member" && OPTIONAL[sub]?.includes(name))) continue;
    if (!entries.has(path)) entries.set(path, runtimeExports(`${host} ${path}`, readFileSync(join(root, path), "utf8")));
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
