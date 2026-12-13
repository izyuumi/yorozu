import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(plugin, "../..");
const REPO_URL = "https://github.com/izyuumi/yorozu";
const MTIME = Date.UTC(1985, 9, 26, 8, 15) / 1000;

const { values } = parseArgs({ options: { out: { type: "string" }, version: { type: "string" } } });
const source = JSON.parse(readFileSync(join(plugin, "package.json"), "utf8"));
const version = values.version ?? source.version;
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw new Error(`version must be <major>.<minor>.<patch> without leading zeros, got ${JSON.stringify(version)}`);
}
const out = resolve(values.out ?? join(repo, "artifacts/openclaw-yorozu"));
const home = statSync(plugin, { bigint: true });
let existing = out;
while (!existsSync(existing) && existing !== dirname(existing)) existing = dirname(existing);
for (let dir = realpathSync(existing), last; dir !== last; last = dir, dir = dirname(dir)) {
  const here = statSync(dir, { bigint: true });
  if (here.dev === home.dev && here.ino === home.ino) {
    throw new Error(`--out ${out} is inside the plugin folder ${plugin}, where the next build and a linked Gateway would read it. Pass a folder outside it.`);
  }
}
const stage = join(out, "package");
const marker = join(stage, ".openclaw-yorozu-build");
const name = `${source.name}-${version}.tgz`;
const tarball = join(out, name);
const checksum = `${tarball}.sha256`;
function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}
const link = [out, stage, marker, tarball, checksum].find(isLink);
if (link) {
  throw new Error(`${link} is a symbolic link, and the build writes only to real files and folders, never through a link. Remove the link, or pass another --out.`);
}
if (existsSync(stage) && !existsSync(marker)) {
  throw new Error(`${stage} exists and this script did not make it (no ${marker}). Remove it, or pass another --out.`);
}

function walk(dir) {
  return readdirSync(join(plugin, dir), { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? walk(posix.join(dir, entry.name)) : [posix.join(dir, entry.name)]));
}

const files = new Map();
function add(path, content) {
  if (files.has(path)) throw new Error(`two sources produce ${path}`);
  files.set(path, Buffer.from(content));
}

for (const path of ["index.ts", "setup-entry.ts", ...walk("src")]) {
  if (path.endsWith(".d.ts")) continue;
  const content = readFileSync(join(plugin, path));
  if (!path.endsWith(".ts")) add(`dist/${path}`, content);
  else add(`dist/${path.slice(0, -3)}.js`, stripTypeScriptTypes(content.toString("utf8"), { mode: "strip" }));
}

const specifiers = /^[ \t]*(?:import\s*|(?:import|export)\s[^"'`;=]*?\bfrom\s*)["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm;
const unresolved = [];
for (const [path, content] of files) {
  if (!path.endsWith(".js")) continue;
  for (const [, fixed, dynamic] of content.toString("utf8").matchAll(specifiers)) {
    const specifier = fixed ?? dynamic;
    const ok = specifier.startsWith(".")
      ? files.has(posix.join(posix.dirname(path), specifier))
      : /^(node:|openclaw\/plugin-sdk\/)/.test(specifier);
    if (!ok) unresolved.push(`${path}: ${specifier}`);
  }
}
if (unresolved.length) throw new Error(`imports that would not resolve in the package:\n${unresolved.join("\n")}`);

const built = (entry) => `./${posix.join("dist", entry).replace(/\.ts$/, ".js")}`;
const { scripts: _scripts, ...manifest } = source;
const extensions = source.openclaw.extensions.map(built);
add("package.json", JSON.stringify({
  ...manifest,
  version,
  main: extensions[0],
  files: ["dist", "openclaw.plugin.json", "README.md", "LICENSE"],
  openclaw: { ...source.openclaw, extensions, setupEntry: built(source.openclaw.setupEntry) },
}, null, 2) + "\n");
add("openclaw.plugin.json", readFileSync(join(plugin, "openclaw.plugin.json")));
add("README.md", readFileSync(join(plugin, "README.md"), "utf8").replace(
  /\]\((?!#|https?:)([^)]+)\)/g,
  (_, link) => `](${REPO_URL}/blob/main/${posix.join(source.repository.directory, link)})`,
));
add("LICENSE", readFileSync(join(repo, "LICENSE")));
for (const entry of [...extensions, built(source.openclaw.setupEntry)]) {
  if (!files.has(entry.slice(2))) throw new Error(`entry ${entry} was not built`);
}

function header(name, size) {
  if (Buffer.byteLength(name) > 100) throw new Error(`path too long for a tar header: ${name}`);
  const block = Buffer.alloc(512);
  const field = (offset, text) => block.write(text, offset, "utf8");
  const octal = (offset, length, value) => field(offset, value.toString(8).padStart(length - 1, "0"));
  field(0, name);
  octal(100, 8, 0o644);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, MTIME);
  field(148, "        ");
  field(156, "0");
  field(257, "ustar\u000000");
  field(148, block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\u0000 ");
  return block;
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
mkdirSync(stage);
writeFileSync(marker, "scripts/build-package.mjs made this folder and replaces it on each build. This file is not in the archive.\n", { flag: "wx" });
const blocks = [];
for (const path of [...files.keys()].sort()) {
  const content = files.get(path);
  mkdirSync(dirname(join(stage, path)), { recursive: true });
  writeFileSync(join(stage, path), content, { flag: "wx" });
  blocks.push(header(`package/${path}`, content.length), content, Buffer.alloc((512 - (content.length % 512)) % 512));
}
const archive = gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]), { level: 9 });

const sha256 = createHash("sha256").update(archive).digest("hex");
const replace = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
for (const [path, content] of [[tarball, archive], [checksum, `${sha256}  ${name}\n`]]) {
  const fd = openSync(path, replace, 0o644);
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}
console.log(JSON.stringify({ version, tarball, sha256, stage }, null, 2));
