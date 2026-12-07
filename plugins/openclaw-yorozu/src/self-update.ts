import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { comparePluginVersions, isPluginVersion } from "./plugin-version.js";

const releases = "https://api.github.com/repos/izyuumi/yorozu/releases";
const downloads = "https://github.com/izyuumi/yorozu/releases/download";
const hosts = new Set(["api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
const maxBytes = 20 * 1024 * 1024;
const sixHours = 6 * 60 * 60 * 1000;
type Run = (args: string[], timeout?: number) => Promise<string>;

const run: Run = async (args, timeout = 5 * 60_000) => {
  const entry = process.argv[1];
  const ownCli = entry && path.isAbsolute(entry) && path.basename(entry) === "openclaw.mjs";
  const { stdout } = await promisify(execFile)(ownCli ? process.execPath : "openclaw", ownCli ? [entry, ...args] : args,
    { timeout, maxBuffer: 2 * 1024 * 1024 });
  return stdout;
};

type InstallFiles = { realpath: (dir: string) => Promise<string>; lstat: (file: string) => Promise<unknown> };

export async function managedInstall(dir: string, stateDir: string, cli: Run, files: InstallFiles = fs): Promise<boolean> {
  const root = await files.realpath(dir);
  const state = await files.realpath(stateDir);
  const relative = path.relative(state, root).split(path.sep);
  if (relative.length < 2 || !["extensions", "npm"].includes(relative[0]!)) return false;
  for (let parent = root; ; parent = path.dirname(parent)) {
    try {
      await files.lstat(path.join(parent, ".git"));
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (parent === path.dirname(parent)) break;
  }
  const { install, plugin } = JSON.parse(await cli(["plugins", "inspect", "yorozu", "--json"]));
  return plugin?.id === "yorozu" && (install?.source === "archive" || install?.source === "npm") &&
    typeof install.installPath === "string" && path.isAbsolute(install.installPath) &&
    await files.realpath(install.installPath) === root;
}

type Asset = { name: string; digest?: string };
type Release = { tag_name: string; draft: boolean; prerelease: boolean; assets: Asset[] };
type Candidate = { version: string; stable: boolean; asset: Asset; release: Release };

async function download(fetcher: typeof fetch, initial: string, limit: number, signal: AbortSignal) {
  let url = new URL(initial);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== "https:" || !hosts.has(url.hostname) || url.port || url.username || url.password) {
      throw new Error("untrusted release URL");
    }
    const response = await fetcher(url.href, { redirect: "manual", signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const next = response.headers.get("location");
      if (!next) throw new Error("missing redirect target");
      url = new URL(next, url);
      continue;
    }
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel();
      throw new Error("release download failed or too large");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error("release download too large");
      }
      chunks.push(value);
    }
    return { bytes: Buffer.concat(chunks, size), headers: response.headers };
  }
  throw new Error("too many release redirects");
}

async function releaseFor(minimum: string, fetcher: typeof fetch, signal: AbortSignal): Promise<Candidate> {
  let best: Candidate | undefined;
  for (let page = 1; ; page++) {
    const { bytes, headers } = await download(fetcher, `${releases}?per_page=100&page=${page}`, maxBytes, signal);
    const listing: Release[] = JSON.parse(bytes.toString("utf8"));
    for (const release of listing) {
      if (release.draft !== false || typeof release.prerelease !== "boolean" || !release.tag_name) continue;
      for (const asset of release.assets) {
        const version = /^openclaw-yorozu-(.+)\.tgz$/.exec(asset.name)?.[1];
        if (!isPluginVersion(version) || comparePluginVersions(version, minimum) < 0) continue;
        const stable = !release.prerelease && !version.split("+")[0]!.includes("-");
        if (!best || (stable && !best.stable) || (stable === best.stable && comparePluginVersions(version, best.version) > 0)) {
          best = { version, stable, asset, release };
        }
      }
    }
    if (!headers.get("link")?.includes('rel="next"')) break;
  }
  if (!best) throw new Error("no compatible release");
  return best;
}

async function verifiedDownload(minimum: string, fetcher: typeof fetch) {
  const signal = AbortSignal.timeout(120_000);
  const { version, asset, release } = await releaseFor(minimum, fetcher, signal);
  const checksum = asset.name + ".sha256";
  if (!release.assets.some((entry) => entry.name === checksum) || !/^sha256:[0-9a-f]{64}$/i.test(asset.digest ?? "")) {
    throw new Error("missing release checksums");
  }
  const base = `${downloads}/${encodeURIComponent(release.tag_name)}/`;
  const sidecar = await download(fetcher, base + encodeURIComponent(checksum), 1024, signal);
  const { bytes } = await download(fetcher, base + encodeURIComponent(asset.name), maxBytes, signal);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const sum = /^([\da-f]{64})  ([^\r\n]+)\r?\n?$/i.exec(sidecar.bytes.toString("utf8"));
  if (sum?.[1]?.toLowerCase() !== hash || sum[2] !== asset.name || asset.digest?.toLowerCase() !== `sha256:${hash}`) {
    throw new Error("release checksum mismatch");
  }
  return { bytes, version, name: asset.name };
}

async function manifests(file: string) {
  const { inspectTarArchive, readArchiveEntry } = await import("openclaw/plugin-sdk/archive");
  const entries = await inspectTarArchive({ archivePath: file, timeoutMs: 30_000,
    limits: { maxArchiveBytes: maxBytes, maxExtractedBytes: 64 * 1024 * 1024, maxEntries: 8192 },
    entryFilter: ({ kind }) => kind === "file" || kind === "directory" ? "extract" : "skip",
    onFiltered: "reject-archive",
  });
  const roots = new Set(entries.map((item) => item.path.split("/")[0]!));
  const npm = entries.some((item) => item.path.startsWith("package/") || (item.path === "package" && item.kind === "directory"));
  const prefix = npm ? "package/" : roots.size === 1 ? [...roots][0] + "/" : "";
  const manifest = async (name: string) => {
    const entry = prefix + name;
    if (entries.filter((item) => item.kind === "file" && item.path === entry).length !== 1) throw new Error("ambiguous manifest");
    return JSON.parse((await readArchiveEntry(file, entry, { maxBytes: 256 * 1024, kind: "tar" })).toString("utf8"));
  };
  return { pkg: await manifest("package.json"), plugin: await manifest("openclaw.plugin.json") };
}

export function hostUpdateIO(stateDir: () => string, packageDir: () => string | undefined = () => undefined) {
  const root = () => packageDir() ?? fileURLToPath(new URL("../", import.meta.url));
  return {
    currentVersion: async (): Promise<string> => JSON.parse(await fs.readFile(path.join(root(), "package.json"), "utf8")).version,
    managed: () => managedInstall(root(), stateDir(), run),
    fetch: globalThis.fetch, run, now: Date.now, manifests,
    tempDir: () => fs.mkdtemp(path.join(tmpdir(), "yorozu-update-")),
    write: (file: string, bytes: Buffer) => fs.writeFile(file, bytes, { mode: 0o600, flag: "wx" }),
    remove: (dir: string) => fs.rm(dir, { recursive: true, force: true }),
  };
}

export type UpdateAttempt = { at: number; notified: boolean };
type UpdateContext = {
  log?: { warn(message: string): void };
  lookup: (version: string) => Promise<UpdateAttempt | undefined>;
  record: (version: string, marker: UpdateAttempt) => Promise<unknown>;
  post: (text: string) => Promise<boolean>;
};

export function createPluginUpdater(io: ReturnType<typeof hostUpdateIO>) {
  let queue = Promise.resolve();
  let installed: string | undefined;
  let needsRestart = false;

  async function check(required: string, ctx: UpdateContext) {
    let recorded = false;
    let failure = "could not check the installed plugin";
    const at = io.now();
    try {
      const previous = await ctx.lookup(required);
      if (previous && at - previous.at < sixHours) return;
      const current = installed ?? await io.currentVersion();
      if (!isPluginVersion(current)) throw new Error("invalid installed version");
      const needsInstall = comparePluginVersions(current, required) < 0;
      if (!needsInstall && !needsRestart) return;
      await ctx.record(required, { at, notified: previous?.notified === true });
      recorded = true;

      if (needsInstall) {
        const unmanaged = "Yorozu does not manage this install. Update it the way it was installed. For a checkout, run `git pull`, then `openclaw gateway restart --safe`";
        if (!await io.managed()) {
          failure = unmanaged;
          throw new Error("unmanaged install");
        }
        failure = "could not download and verify a compatible GitHub Release";
        const { bytes, version, name } = await verifiedDownload(required, io.fetch);
        const dir = await io.tempDir();
        try {
          const file = path.join(dir, name);
          await io.write(file, bytes);
          const { pkg, plugin } = await io.manifests(file);
          if (pkg.name !== "openclaw-yorozu" || pkg.version !== version || plugin.id !== "yorozu") throw new Error("package identity mismatch");
          if (!await io.managed()) {
            failure = unmanaged;
            throw new Error("install ownership changed");
          }
          const onDisk = await io.currentVersion();
          if (!isPluginVersion(onDisk)) throw new Error("invalid installed version");
          if (comparePluginVersions(onDisk, required) >= 0) return;
          failure = "OpenClaw could not install the verified package";
          await io.run(["plugins", "install", file, "--accept-capabilities", "--force"]);
          installed = version;
          needsRestart = true;
          failure = "the package was installed, but its temporary directory could not be removed";
        } finally {
          await io.remove(dir);
        }
      }
      failure = "the package was installed, but the Gateway could not restart safely";
      await io.run(["gateway", "restart", "--safe"], 30 * 60_000);
      needsRestart = false;
    } catch (error) {
      const warn = (stage: string, err: unknown) => {
        const reason = err instanceof SyntaxError ? "invalid JSON" : err instanceof Error ? err.message.split("\n")[0] : "unknown error";
        ctx.log?.warn(`yorozu: ${stage}: ${reason}`);
      };
      warn("plugin update failed", error);
      let previous: UpdateAttempt | undefined;
      try {
        previous = await ctx.lookup(required);
      } catch (lookupError) {
        warn("plugin update marker unreadable", lookupError);
        return;
      }
      if (!recorded && previous && at - previous.at < sixHours) return;
      if (!recorded || !previous?.notified) await ctx.record(required, { at, notified: true });
      if (previous?.notified) return;
      let posted = false;
      try {
        posted = await ctx.post(`Yorozu needs host plugin >= ${required}: ${failure}.`);
      } catch (postError) {
        warn("plugin update notice failed", postError);
      }
      if (!posted) await ctx.record(required, { at, notified: false });
    }
  }

  return (minimum: string, ctx: UpdateContext) => {
    if (!isPluginVersion(minimum)) return Promise.resolve();
    const required = minimum.split("+")[0]!;
    const work = queue.then(() => check(required, ctx));
    queue = work.catch(() => {});
    return work;
  };
}
