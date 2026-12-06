import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

async function eventually(check: () => boolean | Promise<boolean>, message: string) {
  for (const deadline = Date.now() + 20_000; !(await check()); await delay(50)) assert.ok(Date.now() < deadline, message);
}

function exited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

function closed(port: number) {
  return new Promise<boolean>((answer) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("error", () => answer(true)).once("connect", () => {
      socket.destroy();
      answer(false);
    });
  });
}

const checkout = (t: TestContext) => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "verify-ownership-")));
  t.after(() => {
    spawnSync(process.execPath, ["--import", preload, join(bin, "verify.ts"), "down"], { cwd: root, env: environment() });
    rmSync(top, { recursive: true, force: true });
  });
  const root = join(top, "worktree");
  const bin = join(root, ".claude/skills/verify-yorozu/bin");
  const ws = join(root, "apps/relay/node_modules/ws");
  const home = join(top, "home");
  const temp = join(top, "tmp");
  for (const dir of [bin, ws, home, temp]) mkdirSync(dir, { recursive: true });
  for (const name of ["verify.ts", "services.ts"]) copyFileSync(resolve(import.meta.dirname, "../bin", name), join(bin, name));
  writeFileSync(join(root, "apps/relay/package.json"), "{}");
  writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "ws", main: "index.js" }));
  writeFileSync(join(ws, "index.js"), "");
  const preload = join(top, "preload.mjs");
  const marker = join(root, ".build/verify-yorozu/run.json");
  const profile = join(home, ".openclaw-yorozu-verify");
  const runs = join(temp, "yorozu-verify");
  const [parked, go, stub] = ["parked", "go", "stub"].map((name) => join(top, name));
  writeFileSync(preload, `
import fs from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
os.userInfo = () => ({ homedir: ${JSON.stringify(home)} });
const park = () => {
  fs.writeFileSync(${JSON.stringify(parked)}, "");
  while (!fs.existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
};
const log = console.log;
console.log = (...args) => {
  if (process.env.PARK === "validated" && String(args[0]).startsWith("Evidence: ")) park();
  log(...args);
};
const rm = fs.rmSync;
fs.rmSync = (path, options) => {
  if (process.env.PARK === "removing" && path === ${JSON.stringify(marker)}) park();
  return rm(path, options);
};
const read = fs.readFileSync;
let reads = 0;
fs.readFileSync = (path, ...rest) => {
  const text = read(path, ...rest);
  return process.env.TORN && path === ${JSON.stringify(join(profile, "verify-run.json"))} && ++reads === 2 ? text.slice(0, 9) : text;
};
syncBuiltinESMExports();
`);
  const record = (id: string, owner = root) => JSON.stringify({ id, root: owner, starter: { pid: 0, started: "" } });
  const environment = (extra: NodeJS.ProcessEnv = {}) => ({ PATH: stub + ":" + process.env.PATH, TMPDIR: temp, ...extra });
  return {
    marker, profile, runs, record, parked, go, stub, lock: join(root, ".build/verify-yorozu/lock"),
    start(args: string[], extra?: NodeJS.ProcessEnv) {
      const child = spawn(process.execPath, ["--import", preload, join(bin, "verify.ts"), ...args], { cwd: root, env: environment(extra) });
      t.after(() => child.kill("SIGKILL"));
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => stdout += chunk);
      child.stderr.on("data", (chunk) => stderr += chunk);
      const done = new Promise<{ status: number | null; stdout: string; stderr: string }>((finish) => {
        child.once("close", (status) => finish({ status, stdout, stderr }));
      });
      return { child, done };
    },
    stubTools() {
      const host = join(root, "apps/windows/conformance/host");
      const wire = join(root, "plugins/openclaw-yorozu/src");
      for (const dir of [host, wire, stub]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(wire, "wire.ts"), `export const fingerprint = () => "";\n`);
      writeFileSync(join(host, "fake-host.ts"), `
import { createServer } from "node:net";
export async function fakeHost() {
  const server = createServer();
  await new Promise((listening) => server.listen(0, listening));
  return { hub: { opts: { onMessage() {} } }, relay: { port: server.address().port }, stop: async () => void server.close() };
}
`);
      writeFileSync(join(stub, "tool.mjs"), `
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const here = import.meta.dirname;
const [tool, ...args] = process.argv.slice(2);
const stage = tool === "xcrun" ? args[args[0] === "simctl" ? 1 : 0] : tool === "xcodebuild" ? args[0] : tool;
const value = (flag) => args[args.indexOf(flag) + 1];
const device = join(here, "device");
const udid = "00000000-0000-0000-0000-000000000000";
const [mode, where] = existsSync(join(here, "block")) ? readFileSync(join(here, "block"), "utf8").split(" ") : [];
if (where === stage && mode === "fail") process.exit(65);
if (where === stage && mode === "pause") {
  writeFileSync(join(here, "blocked"), "[]");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
}
if (where === stage && mode === "hold") {
  const sleeper = spawn("sleep", ["600"], { stdio: "ignore" });
  writeFileSync(join(here, "blocked"), JSON.stringify([process.pid, sleeper.pid]));
  await new Promise((exited) => sleeper.once("exit", exited));
}
if (tool === "git") console.log("0".repeat(40));
if (stage === "list" && args[2] === "runtimes") {
  console.log(JSON.stringify({ runtimes: [{ platform: "iOS", version: "1.0", identifier: "stub",
    supportedDeviceTypes: [{ identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro-Max" }] }] }));
} else if (stage === "list") {
  const devices = existsSync(device) ? [{ name: readFileSync(device, "utf8"), udid, state: "Booted" }] : [];
  console.log(JSON.stringify({ devices: { stub: devices } }));
}
if (stage === "create") {
  writeFileSync(device, args[2]);
  console.log(udid);
}
if (stage === "delete") rmSync(device);
if (stage === "build") {
  const app = join(value("-derivedDataPath"), "Build/Products/Debug-iphonesimulator/Yorozu.app");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "Info.plist"), JSON.stringify({ CFBundleIdentifier: "to.yumi.yorozu.ios", CFBundleExecutable: "Yorozu" }));
  writeFileSync(join(app, "Yorozu"), "");
}
if (stage === "build-for-testing") {
  const products = join(value("-derivedDataPath"), "Build/Products");
  mkdirSync(products, { recursive: true });
  writeFileSync(join(products, "Stub.xctestrun"), JSON.stringify({ TestConfigurations: [{ TestTargets: [{}] }] }));
}
if (stage === "test-without-building") mkdirSync(value("-resultBundlePath"));
if (stage === "xcresulttool") {
  const exported = value("--output-path");
  mkdirSync(exported);
  const names = ["ui.json", "screen.png"];
  for (const name of names) writeFileSync(join(exported, name), "{}");
  writeFileSync(join(exported, "manifest.json"), JSON.stringify([{
    attachments: names.map((name) => ({ exportedFileName: name, suggestedHumanReadableName: name })),
  }]));
}
`);
      for (const tool of ["xcrun", "tuist", "xcodebuild", "git"]) {
        writeFileSync(join(stub, tool), `#!/bin/sh\nexec node "$(dirname "$0")/tool.mjs" ${tool} "$@"\n`, { mode: 0o755 });
      }
      return {
        device: join(stub, "device"), blocked: join(stub, "blocked"),
        block: (mode: "hold" | "pause" | "fail", stage: string) => writeFileSync(join(stub, "block"), mode + " " + stage),
      };
    },
    fakeRun(id: string) {
      mkdirSync(runs, { recursive: true, mode: 0o700 });
      mkdirSync(join(runs, id, "evidence"), { recursive: true });
      mkdirSync(join(root, ".build/verify-yorozu"), { recursive: true });
      writeFileSync(marker, record(id));
    },
    gatewayRun(id: string, owner = root) {
      mkdirSync(profile);
      writeFileSync(join(profile, "verify-run.json"), record(id, owner));
    },
    invoke: (...args: string[]) => spawnSync(process.execPath, ["--import", preload, join(bin, "verify.ts"), ...args], {
      cwd: root, encoding: "utf8", timeout: 60_000, env: environment(),
    }),
  };
};

test("a second up and its caller's down leave the incumbent run alone", (t) => {
  const { marker, runs, record, fakeRun, invoke } = checkout(t);
  fakeRun("run-AAAAAA");
  const second = invoke("up", "--fake-host");
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already has a fake-host run\. Nothing was started/);
  assert.doesNotMatch(second.stdout, /run id=/);
  const unnamed = invoke("down", "");
  assert.equal(unnamed.status, 1);
  assert.match(unnamed.stderr, /Usage: bin\/down \[run id\]/);
  const other = invoke("down", "run-BBBBBB");
  assert.equal(other.status, 0, other.stderr);
  assert.match(other.stdout, /run-BBBBBB is not this worktree's active run\. Nothing stopped/);
  assert.equal(readFileSync(marker, "utf8"), record("run-AAAAAA"));
  assert.deepEqual(readdirSync(runs), ["run-AAAAAA"]);
});

test("down with the run's id removes that run's record and keeps its evidence", (t) => {
  const { marker, runs, fakeRun, invoke } = checkout(t);
  fakeRun("run-AAAAAA");
  const result = invoke("down", "run-AAAAAA");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(marker));
  assert.ok(existsSync(join(runs, "run-AAAAAA/evidence")));
});

test("down for one host's run never removes the other host's record", (t) => {
  const { marker, profile, record, fakeRun, gatewayRun, invoke } = checkout(t);
  fakeRun("run-AAAAAA");
  gatewayRun("run-GGGGGG", "/another/worktree");
  const result = invoke("down", "run-GGGGGG");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /belongs to another worktree or run/);
  assert.equal(readFileSync(marker, "utf8"), record("run-AAAAAA"));
  assert.equal(invoke("down", "run-AAAAAA").status, 0);
  assert.ok(!existsSync(marker));
  assert.equal(readFileSync(join(profile, "verify-run.json"), "utf8"), record("run-GGGGGG", "/another/worktree"));
});

test("a fake-host run does not start beside this worktree's gateway run", (t) => {
  const { marker, profile, record, gatewayRun, invoke } = checkout(t);
  gatewayRun("run-GGGGGG");
  const result = invoke("up", "--fake-host");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /already has a gateway run\. Nothing was started/);
  assert.ok(!existsSync(marker));
  assert.equal(readFileSync(join(profile, "verify-run.json"), "utf8"), record("run-GGGGGG"));
});

test("an up that fails after taking the worktree releases its own run and keeps its logs", (t) => {
  const { marker, profile, runs, record, gatewayRun, invoke } = checkout(t);
  gatewayRun("run-GGGGGG", "/another/worktree");
  const result = invoke("up", "--fake-host");
  assert.equal(result.status, 1);
  const id = result.stdout.match(/^run id=(run-[a-zA-Z0-9]{6})$/m)?.[1];
  assert.ok(id, result.stdout + result.stderr);
  assert.match(result.stderr, /host exited/);
  assert.match(result.stderr, new RegExp("Released run " + id));
  assert.ok(!existsSync(marker));
  assert.ok(existsSync(join(runs, id, "host.log")) && existsSync(join(runs, id, "evidence")));
  assert.equal(readFileSync(join(profile, "verify-run.json"), "utf8"), record("run-GGGGGG", "/another/worktree"));
  const again = invoke("down", id);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /Nothing stopped/);
});

test("a down that validated a run another caller then released leaves the next run's record alone", async (t) => {
  const { marker, record, parked, go, fakeRun, invoke, start } = checkout(t);
  fakeRun("run-AAAAAA");
  const second = start(["down", "run-AAAAAA"], { PARK: "validated" });
  await eventually(() => existsSync(parked), "the second down never validated the run");
  const first = invoke("down", "run-AAAAAA");
  assert.equal(first.status, 0, first.stderr);
  assert.ok(!existsSync(marker));
  fakeRun("run-BBBBBB");
  writeFileSync(go, "");
  const result = await second.done;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Run run-AAAAAA was already released\. Nothing removed/);
  assert.equal(readFileSync(marker, "utf8"), record("run-BBBBBB"));
});

test("while one down removes its record under the lock, another down and a new up wait and the new run keeps its record", async (t) => {
  const { marker, record, parked, go, lock, fakeRun, start } = checkout(t);
  fakeRun("run-AAAAAA");
  const holder = start(["down", "run-AAAAAA"], { PARK: "removing" });
  await eventually(() => existsSync(parked), "the first down never reached the removal");
  const other = start(["down", "run-AAAAAA"]);
  const next = start(["up", "--fake-host"]);
  await eventually(() => readdirSync(join(lock, "..")).filter((name) => name.startsWith("lock-")).length === 2,
    "the other callers never queued for the lock");
  await delay(500);
  assert.equal(other.child.exitCode, null);
  assert.equal(next.child.exitCode, null);
  assert.equal(readFileSync(marker, "utf8"), record("run-AAAAAA"));
  assert.equal(readdirSync(lock).length, 1);
  writeFileSync(go, "");
  assert.equal((await holder.done).status, 0);
  const late = await other.done;
  assert.equal(late.status, 0, late.stderr);
  assert.match(late.stdout, /Run run-AAAAAA was already released\. Nothing removed/);
  const started = await next.done;
  const id = started.stdout.match(/^run id=(run-[a-zA-Z0-9]{6})$/m)?.[1];
  assert.ok(id, started.stdout + started.stderr);
  assert.match(started.stderr, new RegExp("Released run " + id));
  assert.doesNotMatch(started.stderr, /Cleanup of run/);
  assert.ok(!existsSync(marker));
  assert.deepEqual(readdirSync(lock), []);
});

test("a lock left by a process that is gone is taken over", (t) => {
  const { marker, lock, fakeRun, invoke } = checkout(t);
  fakeRun("run-AAAAAA");
  mkdirSync(lock);
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(join(lock, gone + "-stale"), JSON.stringify({ pid: gone, started: "Thu Jan  1 00:00:00 1970" }));
  const result = invoke("down", "run-AAAAAA");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(marker));
  assert.deepEqual(readdirSync(lock), []);
});

test("an up that fails between publishing its record and owning it takes the record back", async (t) => {
  const { marker, profile, record, gatewayRun, invoke, start } = checkout(t);
  gatewayRun("run-GGGGGG", "/another/worktree");
  const torn = await start(["up", "--fake-host"], { TORN: "1" }).done;
  assert.equal(torn.status, 1);
  assert.match(torn.stderr, /SyntaxError/);
  assert.doesNotMatch(torn.stdout, /run id=/);
  assert.ok(!existsSync(marker));
  assert.equal(readFileSync(join(profile, "verify-run.json"), "utf8"), record("run-GGGGGG", "/another/worktree"));
  assert.match(invoke("up", "--fake-host").stdout, /^run id=run-/m);
});

const cancellations = [
  ["SIGTERM during a blocked build stops the build's process group and releases the run", "SIGTERM", 143, "hold", "tuist"],
  ["SIGINT during up before the build stops the boot wait and releases the run", "SIGINT", 130, "hold", "bootstatus"],
  ["SIGHUP that arrives while a synchronous child blocks the driver is not lost on the way to a normal exit", "SIGHUP", 129, "pause", "xcresulttool"],
] as const;

for (const [name, signal, status, mode, stage] of cancellations) {
  test(name, async (t) => {
    const { marker, runs, start, stubTools } = checkout(t);
    const tools = stubTools();
    tools.block(mode, stage);
    const up = start(["up", "--fake-host"]);
    await eventually(() => existsSync(tools.blocked), "up never reached " + stage);
    const [id] = readdirSync(runs);
    const host = JSON.parse(readFileSync(join(runs, id, "host.json"), "utf8")) as { pid: number; port: number; control: number };
    const children = JSON.parse(readFileSync(tools.blocked, "utf8")) as number[];
    assert.ok(existsSync(tools.device) && existsSync(marker) && !exited(host.pid) && !(await closed(host.port)));
    up.child.kill(signal);
    const result = await up.done;
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.match(result.stderr, new RegExp("Interrupted by " + signal));
    assert.match(result.stderr, new RegExp("Released run " + id));
    await eventually(() => exited(host.pid) && children.every(exited), "a child outlived the cancelled up");
    assert.ok(await closed(host.port) && await closed(host.control));
    assert.ok(!existsSync(tools.device) && !existsSync(marker));
    assert.ok(existsSync(join(runs, id, "evidence")) && existsSync(join(runs, id, "host.log")));
  });
}

test("an uninterrupted up against the same stubs gets ready and keeps its run until down", (t) => {
  const { marker, runs, invoke, stubTools } = checkout(t);
  const tools = stubTools();
  const up = invoke("up", "--fake-host");
  assert.equal(up.status, 0, up.stdout + up.stderr);
  const [id] = readdirSync(runs);
  assert.ok(existsSync(join(runs, id, "ready.json")) && existsSync(tools.device) && existsSync(marker));
  assert.equal(invoke("down", id).status, 0);
  assert.ok(!existsSync(tools.device) && !existsSync(marker));
});

test("ci exits with the failing command's own status and releases its run", (t) => {
  const { marker, runs, invoke, stubTools } = checkout(t);
  const tools = stubTools();
  tools.block("fail", "build");
  const ci = invoke("ci");
  assert.equal(ci.status, 65, ci.stdout + ci.stderr);
  const [id] = readdirSync(runs);
  assert.match(ci.stderr, /xcodebuild \(see .*build\.log\) failed: exit 65/);
  assert.match(ci.stderr, new RegExp("Released run " + id));
  assert.ok(!existsSync(tools.device) && !existsSync(marker) && existsSync(join(runs, id, "evidence")));
});
