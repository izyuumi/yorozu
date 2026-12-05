import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const plugin = fileURLToPath(new URL("..", import.meta.url));
const source = JSON.parse(readFileSync(path.join(plugin, "package.json"), "utf8"));

function build(t: TestContext, ...args: string[]) {
  const out = realpathSync(mkdtempSync(path.join(tmpdir(), "yorozu-package-")));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const script = path.join(plugin, "scripts/build-package.mjs");
  const run = execFileSync(process.execPath, [script, "--out", out, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const result = JSON.parse(run) as { version: string; tarball: string; sha256: string; stage: string };
  return { out, ...result };
}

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
  assert.equal(JSON.parse(readFileSync(path.join(root, "openclaw.plugin.json"), "utf8")).id, "yorozu");
  assert.ok(existsSync(path.join(root, "LICENSE")) && existsSync(path.join(root, "README.md")));

  assert.deepEqual(packaged.openclaw.extensions, ["./dist/index.js"]);
  assert.equal(packaged.openclaw.setupEntry, "./dist/setup-entry.js");
  assert.equal(packaged.main, "./dist/index.js");
  for (const entry of [...packaged.openclaw.extensions, packaged.openclaw.setupEntry]) assert.ok(existsSync(path.join(root, entry)), entry);
  const files = tree(root);
  assert.deepEqual(files.filter((file) => /\.[cm]?tsx?$/.test(file)), [], "no TypeScript in the package");
  assert.deepEqual(files.map((file) => path.relative(root, file)).sort(), tree(built.stage).map((file) => path.relative(built.stage, file)).sort());
  assert.ok(files.some((file) => file.endsWith(path.join("vendor", "noble", "post-quantum", "LICENSE"))), "vendored licenses ship");
  assert.ok(!readFileSync(path.join(root, "README.md"), "utf8").includes("](../"), "no links out of the package");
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
  for (const file of tree(root).filter((f) => f.endsWith(".js"))) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /import\.meta|__dirname|__filename/, `${file} reads its own location`);
  }
});
