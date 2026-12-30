import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const plugin = fileURLToPath(new URL("..", import.meta.url));
const source = JSON.parse(readFileSync(path.join(plugin, "package.json"), "utf8"));
const MARKER = ".openclaw-yorozu-build";

function folder(t: TestContext): string {
  const out = realpathSync(mkdtempSync(path.join(tmpdir(), "yorozu-package-")));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  return out;
}

function run(out: string, ...args: string[]) {
  const script = path.join(plugin, "scripts/build-package.mjs");
  const stdout = execFileSync(process.execPath, [script, "--out", out, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const result = JSON.parse(stdout) as { version: string; tarball: string; sha256: string; stage: string };
  return { out, ...result };
}

const build = (t: TestContext, ...args: string[]) => run(folder(t), ...args);

function unpack(tarball: string, out: string): string {
  execFileSync("tar", ["-xzf", tarball, "-C", out]);
  return path.join(out, "package");
}

const tree = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));

test("the tarball is a public package with compiled entries, the manifest at its root and a matching checksum", (t) => {
  const built = build(t);
  const name = `openclaw-yorozu-${source.version}.tgz`;
  assert.equal(path.basename(built.tarball), name);
  const digest = createHash("sha256").update(readFileSync(built.tarball)).digest("hex");
  assert.equal(readFileSync(`${built.tarball}.sha256`, "utf8"), `${digest}  ${name}\n`);
  assert.equal(built.sha256, digest);

  const root = unpack(built.tarball, mkdtempSync(path.join(built.out, "x-")));
  const packaged = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(source.private, undefined);
  assert.equal(packaged.private, undefined);
  assert.equal(packaged.name, "openclaw-yorozu");
  assert.equal(packaged.version, source.version);
  assert.deepEqual(packaged.peerDependencies, source.peerDependencies);
  assert.deepEqual(packaged.openclaw.channel, source.openclaw.channel);
  const manifest = readFileSync(path.join(root, "openclaw.plugin.json"), "utf8");
  assert.equal(manifest, readFileSync(path.join(plugin, "openclaw.plugin.json"), "utf8"), "the manifest is copied unchanged");
  assert.equal(JSON.parse(manifest).id, "yorozu");
  assert.deepEqual(JSON.parse(manifest).contracts, { conversationAccess: ["read"], tools: ["yorozu_remote_session"] }, "the before_prompt_build hook needs conversation read access");
  assert.ok(existsSync(path.join(root, "LICENSE")) && existsSync(path.join(root, "README.md")));

  assert.deepEqual(packaged.openclaw.extensions, ["./dist/index.js"]);
  assert.equal(packaged.openclaw.setupEntry, "./dist/setup-entry.js");
  assert.equal(packaged.main, "./dist/index.js");
  for (const entry of [...packaged.openclaw.extensions, packaged.openclaw.setupEntry]) assert.ok(existsSync(path.join(root, entry)), entry);
  const files = tree(root);
  assert.deepEqual(files.filter((file) => /\.[cm]?tsx?$/.test(file)), [], "no TypeScript in the package");
  const staged = tree(built.stage).map((file) => path.relative(built.stage, file));
  assert.ok(staged.includes(MARKER), "the build marks the package/ it made");
  assert.deepEqual(files.map((file) => path.relative(root, file)).sort(), staged.filter((file) => file !== MARKER).sort(), "the marker stays out of the archive");
  assert.ok(files.some((file) => file.endsWith(path.join("vendor", "noble", "post-quantum", "LICENSE"))), "vendored licenses ship");
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  assert.doesNotMatch(readme, /\]\((?!#|https:\/\/)/, "every link is a heading of the README or a full address");
  assert.ok(readme.includes("](https://github.com/izyuumi/yorozu/blob/main/plugins/openclaw-yorozu/src/vendor/README.md)"));
  assert.ok(readme.includes("](https://github.com/izyuumi/yorozu/blob/main/docs/setup.md)"));
});

test("a linked checkout still loads TypeScript: source entries stay .ts and the build leaves no dist/ beside them", (t) => {
  build(t);
  assert.deepEqual(source.openclaw.extensions, ["./index.ts"]);
  assert.equal(source.openclaw.setupEntry, "./setup-entry.ts");
  assert.ok(!existsSync(path.join(plugin, "dist")));
});

test("--version names the tarball and the packaged manifest; the same input gives the same bytes", (t) => {
  const first = build(t, "--version", "9.8.7");
  assert.equal(path.basename(first.tarball), "openclaw-yorozu-9.8.7.tgz");
  assert.equal(JSON.parse(readFileSync(path.join(first.stage, "package.json"), "utf8")).version, "9.8.7");
  assert.equal(build(t, "--version", "9.8.7").sha256, first.sha256);
  assert.throws(() => build(t, "--version", "../9.8.7"), /version must be/);
  assert.throws(() => build(t, "--version", "01.2.3"), /version must be/);
});

test("a build replaces only the package/ it made and the two files of its version", (t) => {
  const first = build(t, "--version", "1.2.3");
  const second = run(first.out, "--version", "1.2.4");
  assert.equal(JSON.parse(readFileSync(path.join(second.stage, "package.json"), "utf8")).version, "1.2.4");
  assert.equal(createHash("sha256").update(readFileSync(first.tarball)).digest("hex"), first.sha256);
  assert.equal(readFileSync(`${first.tarball}.sha256`, "utf8"), `${first.sha256}  openclaw-yorozu-1.2.3.tgz\n`);

  const unrelated = folder(t);
  mkdirSync(path.join(unrelated, "package"));
  writeFileSync(path.join(unrelated, "package", "notes.txt"), "not a build");
  assert.throws(() => run(unrelated), /this script did not make it/);
  assert.deepEqual(readdirSync(unrelated, { recursive: true }).sort(), ["package", path.join("package", "notes.txt")]);
  assert.equal(readFileSync(path.join(unrelated, "package", "notes.txt"), "utf8"), "not a build");
});

test("a rebuild into the same folder replaces its own package/ and its two files", (t) => {
  const first = build(t, "--version", "1.2.3");
  const bytes = readFileSync(first.tarball);
  writeFileSync(first.tarball, "a stale archive");
  writeFileSync(`${first.tarball}.sha256`, "a stale checksum, longer than the real line. ".repeat(10));
  writeFileSync(path.join(first.stage, "stale.txt"), "from the earlier build");

  const second = run(first.out, "--version", "1.2.3");
  assert.equal(second.sha256, first.sha256);
  assert.deepEqual(readFileSync(second.tarball), bytes);
  assert.equal(readFileSync(`${second.tarball}.sha256`, "utf8"), `${first.sha256}  openclaw-yorozu-1.2.3.tgz\n`);
  assert.ok(!existsSync(path.join(second.stage, "stale.txt")));
  assert.deepEqual(readdirSync(first.out).sort(), ["openclaw-yorozu-1.2.3.tgz", "openclaw-yorozu-1.2.3.tgz.sha256", "package"]);
});

test("a symbolic link where the build would write is refused before anything is written, and its target is untouched", (t) => {
  const aside = folder(t);
  const victim = path.join(aside, "victim.txt");
  const elsewhere = path.join(aside, "elsewhere");
  const absent = path.join(aside, "absent.txt");
  writeFileSync(victim, "keep me");
  mkdirSync(elsewhere);
  writeFileSync(path.join(elsewhere, MARKER), "looks like a build");
  const untouched = () => {
    assert.equal(readFileSync(victim, "utf8"), "keep me");
    assert.deepEqual(readdirSync(aside).sort(), ["elsewhere", "victim.txt"]);
    assert.deepEqual(readdirSync(elsewhere), [MARKER]);
    assert.equal(readFileSync(path.join(elsewhere, MARKER), "utf8"), "looks like a build");
  };

  const name = "openclaw-yorozu-1.2.3.tgz";
  for (const [entry, target] of [[name, victim], [`${name}.sha256`, victim], [name, absent], ["package", elsewhere]] as const) {
    const out = folder(t);
    symlinkSync(target, path.join(out, entry));
    assert.throws(() => run(out, "--version", "1.2.3"), /is a symbolic link/, entry);
    assert.deepEqual(readdirSync(out), [entry], `${entry}: nothing was written beside the link`);
    assert.ok(lstatSync(path.join(out, entry)).isSymbolicLink(), `${entry}: the link is left as it was`);
    untouched();
  }

  const built = build(t, "--version", "1.2.3");
  const marker = path.join(built.stage, MARKER);
  rmSync(marker);
  symlinkSync(victim, marker);
  assert.throws(() => run(built.out, "--version", "1.2.3"), /is a symbolic link/);
  assert.ok(existsSync(path.join(built.stage, "package.json")), "the earlier build is left alone");
  untouched();

  const real = folder(t);
  const linked = path.join(folder(t), "out");
  symlinkSync(real, linked);
  assert.throws(() => run(linked, "--version", "1.2.3"), /is a symbolic link/);
  assert.deepEqual(readdirSync(real), []);
  assert.ok(existsSync(run(path.join(linked, "under"), "--version", "1.2.3").tarball), "a link above --out is fine, as /tmp is on macOS");
});

function nothingWritten() {
  for (const made of ["package", "package-out", path.join("src", "package"), path.join("src", "package-out")]) {
    assert.ok(!existsSync(path.join(plugin, made)), made);
  }
}

test("--out inside the plugin folder is refused before anything is written", (t) => {
  for (const out of [plugin, path.join(plugin, "src", "package-out"), path.join(plugin, "package-out")]) {
    assert.throws(() => run(out), /is inside the plugin folder/);
  }
  nothingWritten();
  assert.ok(existsSync(build(t).tarball), "a folder outside it still builds");
});

test("--out that reaches the plugin folder through a symlink is refused", (t) => {
  const links = folder(t);
  symlinkSync(plugin, path.join(links, "plugin"));
  symlinkSync(path.join(plugin, "src"), path.join(links, "src"));
  for (const out of [path.join(links, "plugin"), path.join(links, "plugin", "src", "package-out"), path.join(links, "src", "package-out")]) {
    assert.throws(() => run(out), /is inside the plugin folder/);
  }
  nothingWritten();
});

test("--out that spells the plugin folder in another letter case is refused where the filesystem ignores case", (t) => {
  const real = realpathSync(plugin);
  const variant = path.join(path.dirname(real), path.basename(real).toUpperCase());
  if (variant === real || !existsSync(variant)) return t.skip("this filesystem tells letter cases apart");
  for (const out of [variant, path.join(variant, "src", "package-out"), path.join(variant, "package-out")]) {
    assert.throws(() => run(out), /is inside the plugin folder/);
  }
  nothingWritten();
});

test("the cron store module is loaded when the job list is asked for, so a host without it still loads the plugin", async (t) => {
  const built = build(t);
  const root = unpack(built.tarball, mkdtempSync(path.join(built.out, "x-")));
  const cron = path.join(root, "dist/src/cron.js");
  const compiled = readFileSync(cron, "utf8");
  assert.doesNotMatch(compiled, /from\s*["']openclaw\/plugin-sdk\/cron-store-runtime["']/);
  assert.match(compiled, /await import\("openclaw\/plugin-sdk\/cron-store-runtime"\)/);

  const stub = path.join(built.out, "cron-stub.mjs");
  writeFileSync(stub, "export const tryResolveDefaultAgentId = () => 'main';\nexport const normalizeAgentId = (id) => id;\n");
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "openclaw/plugin-sdk/cron-store-runtime") throw new Error("cron-store-runtime is withheld");
      return specifier.startsWith("openclaw/") ? { url: pathToFileURL(stub).href, shortCircuit: true } : next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { listCronJobs } = await import(pathToFileURL(cron).href);
  await assert.rejects(listCronJobs({}, "main"), /cron-store-runtime is withheld/);
});

test("a package/ that replaced a moved build is refused: the marker travels with the folder the build made", (t) => {
  const first = build(t, "--version", "1.2.3");
  const moved = path.join(first.out, "moved");
  renameSync(first.stage, moved);
  assert.ok(existsSync(path.join(moved, MARKER)));
  assert.deepEqual(readdirSync(first.out).sort(), ["moved", "openclaw-yorozu-1.2.3.tgz", "openclaw-yorozu-1.2.3.tgz.sha256"]);

  mkdirSync(first.stage);
  writeFileSync(path.join(first.stage, "notes.txt"), "not a build");
  assert.throws(() => run(first.out, "--version", "1.2.3"), /this script did not make it/);
  assert.deepEqual(readdirSync(first.stage), ["notes.txt"]);
  assert.equal(readFileSync(path.join(first.stage, "notes.txt"), "utf8"), "not a build");

  rmSync(first.stage, { recursive: true });
  renameSync(moved, first.stage);
  rmSync(path.join(first.stage, MARKER));
  assert.throws(() => run(first.out, "--version", "1.2.3"), /this script did not make it/);
  assert.ok(existsSync(path.join(first.stage, "package.json")), "a build that lost its marker is left alone too");
});

test("the unpacked package loads under plain Node with only openclaw stubbed", async (t) => {
  const built = build(t);
  const root = unpack(built.tarball, mkdtempSync(path.join(built.out, "x-")));
  const names = new Set<string>();
  for (const file of tree(root).filter((f) => f.endsWith(".js"))) {
    for (const [, list] of readFileSync(file, "utf8").matchAll(/^import\s*\{([^}]*)\}\s*from\s*"openclaw\/[^"]+"/gm)) {
      for (const item of list!.split(",")) if (item.trim()) names.add(item.trim().split(/\s+as\s+/)[0]!);
    }
  }
  const stub = path.join(built.out, "openclaw-stub.mjs");
  writeFileSync(stub, [
    "const any = new Proxy(function () {}, {",
    "  get: (_, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : any),",
    "  apply: () => any,",
    "  construct: () => any,",
    "});",
    "export default any;",
    `export { ${[...names].map((name) => `any as ${name}`).join(", ")} };`,
  ].join("\n"));
  const hooks = registerHooks({
    resolve: (specifier, context, next) =>
      specifier.startsWith("openclaw/") ? { url: pathToFileURL(stub).href, shortCircuit: true } : next(specifier, context),
  });
  t.after(() => hooks.deregister());
  for (const entry of ["dist/index.js", "dist/setup-entry.js", "dist/src/cli.js"]) {
    const loaded = await import(pathToFileURL(path.join(root, entry)).href);
    assert.ok(entry.endsWith("cli.js") ? typeof loaded.registerYorozuCli === "function" : loaded.default, entry);
  }
});

test("host keys and the device allowlist are found in OpenClaw's state, whichever directory the plugin runs from", async (t) => {
  const built = build(t);
  const root = unpack(built.tarball, mkdtempSync(path.join(built.out, "x-")));
  const stub = pathToFileURL(path.join(built.out, "state-stub.mjs")).href;
  writeFileSync(new URL(stub), [
    "export const opened = [];",
    "export const resolveOAuthDir = () => '/openclaw-state/credentials';",
    "export const tryReadSecretFileSync = () => undefined;",
    "export const createSecretFileAtomic = async () => {};",
    "export const createPluginRuntimeStore = ({ pluginId }) => ({",
    "  setRuntime() {},",
    "  getRuntime: () => ({ state: { openKeyedStore: (store) => (opened.push({ pluginId, ...store }), { entries: async () => [] }) } }),",
    "});",
  ].join("\n"));
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith("openclaw/")) return { url: stub, shortCircuit: true };
      if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL) {
        const ts = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
        if (existsSync(ts)) return next(ts.href, context);
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const keyPaths: string[] = [];
  for (const [dir, ext] of [[path.join(plugin, "src"), "ts"], [path.join(root, "dist/src"), "js"]] as const) {
    const { hostKeysPath } = await import(pathToFileURL(path.join(dir, `keys.${ext}`)).href);
    const { listDevices } = await import(pathToFileURL(path.join(dir, `devices.${ext}`)).href);
    keyPaths.push(hostKeysPath());
    await listDevices();
  }
  const keyPath = path.join("/openclaw-state/credentials", "yorozu", "host-keys.json");
  assert.deepEqual(keyPaths, [keyPath, keyPath]);
  const devices = { pluginId: "yorozu", namespace: "devices", retention: "retained" };
  assert.deepEqual((await import(stub)).opened, [devices, devices]);
});
