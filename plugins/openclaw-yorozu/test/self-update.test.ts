import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const sdk = process.env.YOROZU_OPENCLAW_SDK;
registerHooks({
  resolve(specifier, context, next) {
    if (/\/(?:devices|keys|pairing|relay)(?:\.[jt]s)$/.test(specifier)) {
      assert.fail("the plugin updater must never access pairing, keys, devices, or the relay");
    }
    if (sdk && specifier === "openclaw/plugin-sdk/archive") {
      return next(pathToFileURL(path.join(sdk, "dist/plugin-sdk/archive.js")).href, context);
    }
    if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL) {
      const ts = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(ts)) return next(ts.href, context);
    }
    return next(specifier, context);
  },
});
const { createPluginUpdater, hostUpdateIO, managedInstall } = await import("../src/self-update.ts");
const { isPluginVersion, comparePluginVersions } = await import("../src/plugin-version.ts");

const required = "0.18.0";
const filename = (v: string) => `openclaw-yorozu-${v}.tgz`;
function fixture(bytes = Buffer.from("verified package bytes")) {
  const writes = new Map<string, Buffer>();
  const calls: string[][] = [], urls: string[] = [], notices: string[] = [];
  const markers = new Map<string, { at: number; notified: boolean }>();
  const hash = createHash("sha256").update(bytes).digest("hex");
  const release = (version: string, prerelease = false) => ({
    tag_name: "app-" + version, draft: false, prerelease,
    assets: [{ name: filename(version), digest: "sha256:" + hash }, { name: filename(version) + ".sha256", digest: "" }],
  });
  const stable = release("0.20.0");
  const pages = [[release("1.0.0-beta.10", true), { ...release("2.0.0"), draft: true }, release("0.19.9")], [stable]];
  const state = { now: 100, current: "0.1.0", linked: false, failInstall: false, failRestart: false,
    sidecarHash: hash, sidecar: undefined as string | undefined, redirect: "", oversize: false,
    pkg: { name: "openclaw-yorozu", version: "0.20.0" }, plugin: { id: "yorozu" } };
  const io = {
    currentVersion: async () => state.current, managed: async () => !state.linked, now: () => state.now,
    tempDir: async () => "/fake/update", remove: async () => { writes.clear(); },
    write: async (file: string, data: Buffer) => { writes.set(file, data); },
    manifests: async (file: string) => {
      assert.deepEqual(writes.get(file), bytes);
      return { pkg: state.pkg, plugin: state.plugin };
    },
    run: async (args: string[]) => {
      calls.push(args);
      if (args[0] === "plugins") {
        assert.deepEqual(writes.get(args[2]!), bytes);
        if (state.failInstall) throw new Error("install failed");
      } else {
        assert.equal(writes.size, 0, "remove temporary package before restart can stop this process");
        if (state.failRestart) throw new Error("restart failed");
      }
      return "";
    },
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(init?.redirect, "manual");
      assert.ok(init.signal);
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.origin === "https://api.github.com") {
        assert.equal(url.pathname, "/repos/izyuumi/yorozu/releases");
        const page = Number(url.searchParams.get("page"));
        return Response.json(pages[page - 1], { headers: page < pages.length ? { link: '<next>; rel="next"' } : {} });
      }
      if (url.hostname === "github.com" && state.redirect) return Response.redirect(new URL(url.pathname, state.redirect));
      if (url.pathname.endsWith(".sha256")) return new Response(state.sidecar ?? state.sidecarHash + "  " + path.basename(url.pathname, ".sha256") + "\n");
      return new Response(state.oversize ? Buffer.alloc(20 * 1024 * 1024 + 1) : bytes);
    },
  };
  const context = {
    lookup: async (v: string) => markers.get(v),
    record: async (v: string, marker: { at: number; notified: boolean }) => { markers.set(v, marker); },
    post: async (text: string) => { notices.push(text); return true; },
  };
  const updater = createPluginUpdater(io);
  return { run: (v = required) => updater(v, context), io, context, state, stable, pages, calls, notices, urls, markers, writes };
}

test("newest verified stable across pages installs before safe restart, including concurrent requests", async () => {
  const h = fixture();
  await Promise.all([h.run(), h.run(), h.run("0.19.0")]);
  h.state.now += 6 * 3600_000;
  await h.run();
  assert.deepEqual(h.calls, [
    ["plugins", "install", "/fake/update/" + filename("0.20.0"), "--accept-capabilities", "--force"],
    ["gateway", "restart", "--safe"],
  ]);
  assert.equal(h.urls.length, 4);
  assert.deepEqual(h.notices, []);
  assert.deepEqual([...h.markers.keys()], [required]);
});

test("a prerelease qualifies only when no stable meets the minimum", async () => {
  const h = fixture();
  h.state.pkg.version = "1.0.0-beta.10";
  await h.run("1.0.0-beta.2");
  assert.equal(h.calls[0]?.[2], "/fake/update/" + filename(h.state.pkg.version));
});

test("allowed release asset redirect works and ownership changes during download abort the install", async () => {
  const h = fixture();
  h.state.redirect = "https://release-assets.githubusercontent.com";
  await h.run();
  assert.equal(h.calls.length, 2);
  assert.ok(h.urls.some((url) => new URL(url).host === "release-assets.githubusercontent.com"));
  const changed = fixture();
  let checks = 0;
  changed.io.managed = async () => ++checks === 1;
  await changed.run();
  assert.deepEqual(changed.calls, []);
  assert.equal(changed.writes.size, 0);
  assert.equal(changed.notices.length, 1);
});

test("equal, older, missing or malformed minimum does no work", async () => {
  const h = fixture();
  for (const version of ["0.1.0", "0.1.0+build.3", "0.1.0-alpha", "0.0.9", "0.01.0", "v2.0.0", "1.0.0-01", "", null]) {
    await h.run(version as string);
  }
  assert.deepEqual([h.calls, h.urls, h.notices, [...h.markers]], [[], [], [], []]);
});

test("SemVer handles large integers, prerelease identifiers and metadata", () => {
  const sorted = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2", "1.0.0-beta.10", "1.0.0", "99999999999999999.0.0", "100000000000000000.0.0"];
  assert.ok(sorted.every(isPluginVersion));
  assert.deepEqual(sorted.toReversed().sort(comparePluginVersions), sorted);
  assert.equal(comparePluginVersions("1.0.0+nightly", "1.0.0+build"), 0);
});

test("sidecar requires a 64-digit hex digest, two spaces and the exact selected asset name", async () => {
  const name = filename("0.20.0");
  for (const [length, separator, file, accepted] of [
    [64, "  ", name, true], [63, "  ", name, false], [65, "  ", name, false], [64, " ", name, false],
    [64, "  ", filename("0.19.9"), false], [64, "  ", "./" + name, false], [64, "  ", name + ".bak", false],
  ] as const) {
    const h = fixture();
    h.state.sidecar = (h.state.sidecarHash.toUpperCase() + "0").slice(0, length) + separator + file;
    await h.run();
    assert.deepEqual(h.calls.map((args) => args[1]), accepted ? ["install", "restart"] : [], h.state.sidecar);
  }
});

for (const [name, fault] of Object.entries({
  "missing checksum": (h: ReturnType<typeof fixture>) => h.stable.assets.pop(),
  "wrong checksum": (h: ReturnType<typeof fixture>) => { h.state.sidecarHash = "4".repeat(64); },
  "missing API digest": (h: ReturnType<typeof fixture>) => { h.stable.assets[0]!.digest = ""; },
  "mismatched API digest": (h: ReturnType<typeof fixture>) => { h.stable.assets[0]!.digest = "sha256:" + "0".repeat(64); },
  "oversize streamed body without Content-Length": (h: ReturnType<typeof fixture>) => { h.state.oversize = true; },
  "redirect off allow-list": (h: ReturnType<typeof fixture>) => { h.state.redirect = "https://untrusted.example/file"; },
  "insecure redirect": (h: ReturnType<typeof fixture>) => { h.state.redirect = "http://github.com/file"; },
  "network failure": (h: ReturnType<typeof fixture>) => { h.io.fetch = async () => { throw new Error("offline"); }; },
  "wrong package name": (h: ReturnType<typeof fixture>) => { h.state.pkg.name = "other"; },
  "wrong package version": (h: ReturnType<typeof fixture>) => { h.state.pkg.version = "0.19.0"; },
  "wrong plugin id": (h: ReturnType<typeof fixture>) => { h.state.plugin.id = "other"; },
  "install rejected": (h: ReturnType<typeof fixture>) => { h.state.failInstall = true; },
  "restart rejected": (h: ReturnType<typeof fixture>) => { h.state.failRestart = true; },
  "linked checkout": (h: ReturnType<typeof fixture>) => { h.state.linked = true; },
})) {
  test(name + " produces one notice, cleans up, preserves pairing", async () => {
    const h = fixture();
    fault(h);
    await h.run();
    await h.run();
    assert.deepEqual(h.calls.map((args) => args[1]), name === "install rejected" ? ["install"] :
      name === "restart rejected" ? ["install", "restart"] : []);
    assert.equal(h.writes.size, 0);
    assert.equal(h.notices.length, 1);
    assert.ok(h.notices[0]!.includes(required));
    if (name.includes("redirect")) assert.ok(!h.urls.some((url) => new URL(url).origin === new URL(h.state.redirect).origin));
    if (h.state.linked) {
      assert.deepEqual(h.urls, []);
      assert.match(h.notices[0]!, /Yorozu does not manage this install/);
      assert.match(h.notices[0]!, /git pull.*openclaw gateway restart --safe/);
    }
  });
}

test("failed installs retry after six hours in the same or a new Gateway with one notice", async () => {
  const h = fixture();
  h.state.failInstall = true;
  await h.run();
  const restart = createPluginUpdater(h.io);
  h.state.now += 6 * 3600_000 - 1;
  await h.run(required + "+other");
  await restart(required, h.context);
  assert.equal(h.calls.length, 1);
  h.state.now++;
  await h.run();
  assert.equal(h.calls.length, 2);
  await restart(required, h.context);
  assert.equal(h.calls.length, 2);
  h.state.now += 6 * 3600_000;
  h.state.failInstall = false;
  await restart(required, h.context);
  assert.deepEqual(h.calls.map((args) => args[1]), ["install", "install", "install", "restart"]);
  assert.equal(h.notices.length, 1);
});

test("a failed safe restart retries after the throttle without reinstalling", async () => {
  const h = fixture();
  h.state.failRestart = true;
  await h.run();
  h.state.now += 6 * 3600_000;
  h.state.failRestart = false;
  await h.run();
  h.state.now += 6 * 3600_000;
  await h.run();
  assert.deepEqual(h.calls.map((args) => args[1]), ["install", "restart", "restart"]);
  assert.equal(h.notices.length, 1);
});

test("a missing conversation leaves a notice available on the next eligible attempt", async () => {
  const h = fixture();
  h.state.linked = true;
  await createPluginUpdater(h.io)(required, { ...h.context, post: async () => false });
  assert.equal(h.markers.get(required)?.notified, false);
  h.state.now += 6 * 3600_000;
  await h.run();
  assert.equal(h.notices.length, 1);
});

test("a thrown notice send retries on the next eligible attempt", async () => {
  const h = fixture();
  h.state.failInstall = true;
  const warnings: string[] = [];
  await createPluginUpdater(h.io)(required, { ...h.context,
    log: { warn: (reason) => warnings.push(reason) },
    post: async () => { throw new Error("send failed"); },
  });
  assert.deepEqual(warnings, ["yorozu: plugin update failed: install failed", "yorozu: plugin update notice failed: send failed"]);
  assert.equal(h.markers.get(required)?.notified, false);
  await h.run();
  assert.equal(h.notices.length, 0);
  h.state.now += 6 * 3600_000;
  await h.run();
  assert.equal(h.notices.length, 1);
});

test("early failures respect a previous notice and stay quiet if its marker cannot be read", async () => {
  const h = fixture();
  h.io.currentVersion = async () => { throw new Error("package unavailable"); };
  await h.run();
  assert.equal(h.notices.length, 1);
  h.state.now += 6 * 3600_000;
  await createPluginUpdater(h.io)(required, h.context);
  assert.equal(h.notices.length, 1);
  h.state.now += 6 * 3600_000;
  await createPluginUpdater(h.io)(required, { ...h.context,
    lookup: async () => { throw new Error("store unavailable"); },
  });
  assert.equal(h.notices.length, 1);
});

test("the running version comes from the registered plugin package", async (t) => {
  const io = hostUpdateIO(() => assert.fail("version check must not access gateway state"), () => dir);
  const dir = await io.tempDir();
  t.after(() => io.remove(dir));
  await io.write(path.join(dir, "package.json"), Buffer.from(JSON.stringify({ version: "12.4.1-beta.2" })));
  assert.equal(await io.currentVersion(), "12.4.1-beta.2");
});

test("only the recorded managed package can be replaced", async () => {
  const state = "/state", pkg = state + "/extensions/yorozu", checkout = "/source/yorozu";
  let git = false;
  const files = {
    realpath: async (p: string) => p === pkg + "-linked" ? checkout : p,
    lstat: async (p: string) => {
      if (git && p === state + "/extensions/.git") return {};
      throw Object.assign(new Error(), { code: "ENOENT" });
    },
  };
  const inspect = (source: string, installPath = pkg) => async (args: string[]) => {
    assert.deepEqual(args, ["plugins", "inspect", "yorozu", "--json"]);
    return JSON.stringify({ plugin: { id: "yorozu" }, install: { source, installPath } });
  };
  const check = (dir: string, source: string, record = dir) => managedInstall(dir, state, inspect(source, record), files);
  assert.equal(await check(pkg, "archive"), true);
  assert.equal(await check(pkg, "path"), false);
  assert.equal(await check(pkg, "git"), false);
  assert.equal(await check(pkg, "archive", checkout), false);
  assert.equal(await check(pkg + "-linked", "archive"), false);
  git = true;
  assert.equal(await check(pkg, "archive"), false);
});

function tarball(files: Record<string, string>) {
  const blocks: Buffer[] = [];
  for (const [name, contents] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    header.write(name);
    header.write("0000644\0", 100);
    header.write(Buffer.byteLength(contents).toString(8).padStart(11, "0") + "\0", 124);
    header.fill(32, 148, 156);
    header.write("0", 156);
    header.write("ustar\0" + "00", 257);
    header.write(header.reduce((sum, n) => sum + n, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, Buffer.from(contents), Buffer.alloc((512 - Buffer.byteLength(contents) % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

test("verified npm tarball reaches installer and traversal anywhere in the tar fails closed", { skip: !sdk && "requires YOROZU_OPENCLAW_SDK" }, async () => {
  const io = hostUpdateIO(() => assert.fail("archive inspection must not access gateway state"));
  const pkg = { name: "openclaw-yorozu", version: "0.20.0" }, plugin = { id: "yorozu" };
  for (const [prefix, traversal] of [["package/", false], ["", false], ["openclaw-yorozu/", false], ["package/", true]] as const) {
    const files = { [prefix + "package.json"]: JSON.stringify(pkg), [prefix + "openclaw.plugin.json"]: JSON.stringify(plugin) };
    const bytes = tarball(traversal ? { ...files, "package/../../outside": "must never be extracted" } : files);
    const h = fixture(bytes);
    let dir: string | undefined;
    const update = createPluginUpdater({
      ...h.io, manifests: io.manifests, write: io.write, remove: io.remove,
      tempDir: async () => dir = await io.tempDir(),
      run: async (args) => {
        h.calls.push(args);
        if (args[0] === "plugins") assert.deepEqual(await readFile(args[2]!), bytes);
        return "";
      },
    });
    await update(required, h.context);
    assert.ok(dir && !existsSync(dir));
    assert.deepEqual(h.calls.map((args) => args[1]), traversal ? [] : ["install", "restart"]);
    assert.equal(h.notices.length, traversal ? 1 : 0);
  }
});
