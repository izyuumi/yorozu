import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { limits, readLimits } from "../bin/verify.ts";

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
  for (const name of ["ci", "verify.ts", "services.ts", "replay.ts"]) copyFileSync(resolve(import.meta.dirname, "../bin", name), join(bin, name));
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
  if (process.env.BLOCK_READY_OUTPUT && String(args[0]).startsWith("Ready. Evidence: ")) {
    process.stdout.write(Buffer.alloc(2 * 1024 * 1024, 32));
    let turns = 10;
    const signalAfterFinalCheck = () => {
      if (--turns) return setImmediate(signalAfterFinalCheck);
      if (!process.stdout.writableNeedDrain) throw new Error("fixture stdout did not block");
      process.once("SIGTERM", () => fs.writeFileSync(${JSON.stringify(parked)}, ""));
      process.kill(process.pid, "SIGTERM");
    };
    setImmediate(signalAfterFinalCheck);
  }
};
const rm = fs.rmSync;
fs.rmSync = (path, options) => {
  if (process.env.PARK === "removing" && path === ${JSON.stringify(marker)}) park();
  if (process.env.DRAFT_UNLINK_ERROR && String(path).startsWith(${JSON.stringify(marker + ".")}) && fs.existsSync(${JSON.stringify(marker)})) {
    throw Object.assign(new Error("EIO: could not remove run record draft"), { code: "EIO" });
  }
  return rm(path, options);
};
const read = fs.readFileSync;
let reads = 0;
fs.readFileSync = (path, ...rest) => {
  const text = read(path, ...rest);
  return process.env.TORN && path === ${JSON.stringify(join(profile, "verify-run.json"))} && ++reads === 2 ? text.slice(0, 9) : text;
};
const write = fs.writeFileSync;
fs.writeFileSync = (path, ...rest) => {
  if (process.env.FULL && String(path).startsWith(${JSON.stringify(marker)})) {
    fs.closeSync(fs.openSync(path, "wx"));
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  }
  return write(path, ...rest);
};
syncBuiltinESMExports();
`);
  const record = (id: string, owner = root) => JSON.stringify({ id, root: owner, starter: { pid: 0, started: "" } });
  const environment = (extra: NodeJS.ProcessEnv = {}) => ({ PATH: stub + ":" + process.env.PATH, TMPDIR: temp, ...extra });
  return {
    top, bin, preload, marker, profile, runs, record, parked, go, stub, lock: join(root, ".build/verify-yorozu/lock"),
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
      const traces = join(root, "testdata/chat-turn");
      for (const dir of [host, wire, stub, traces]) mkdirSync(dir, { recursive: true });
      const [conversation, sent, reply] = ["c001", "00a1", "00b1"].map((tail) => "00000000-0000-4000-8000-00000000" + tail);
      writeFileSync(join(traces, "final-reply-typing-stop-dropped.json"), JSON.stringify({
        version: 1, start: { convId: conversation }, end: { state: { typing: false } },
        steps: [
          { op: "send", message: { convId: conversation, messageId: sent, text: "Fixture message." } },
          { op: "wire", event: { kind: "typing", data: { convId: conversation, active: true } } },
          { op: "expect", state: { typing: true } },
          { op: "wire", event: { kind: "reply", data: { convId: conversation, messageId: reply, text: "Fixture reply." } } },
          { op: "advance", ms: 100 },
          { op: "expect", state: { typing: false } },
        ],
      }));
      writeFileSync(join(wire, "wire.ts"), `export const fingerprint = () => "";\n`);
      writeFileSync(join(host, "fake-host.ts"), `
import { randomUUID } from "node:crypto";
import { connect, createServer } from "node:net";
export async function fakeHost() {
  const hub = { opts: { onMessage() {} } };
  const server = createServer((socket) => socket.on("error", () => {}).on("data", (text) => {
    hub.opts.onMessage({ convId: randomUUID(), messageId: randomUUID(), text: String(text) });
  }));
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  const { port } = server.address();
  const registered = connect(port, "127.0.0.1");
  return {
    hub, store: new Map(), relay: { port }, broadcast: () => 1, hostInfo: () => ({ hostKey: "" }),
    link: async () => {
      for (const line of ["peer_info received", "session open over relay (1 device)"]) hub.opts.log.info(line);
      return "yorozu://pair?relay=" + encodeURIComponent("ws://127.0.0.1:" + port);
    },
    stop: async () => {
      registered.destroy();
      server.close();
    },
  };
}
`);
      writeFileSync(join(stub, "tool.mjs"), `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
const here = import.meta.dirname;
const inventory = join(here, "inventory");
const foreign = join(here, "foreign.json");
const [tool, ...args] = process.argv.slice(2);
const stage = tool === "xcrun" ? args[args[0] === "simctl" ? 1 : 0] : tool === "xcodebuild" ? args[0] : tool;
const value = (flag) => args[args.indexOf(flag) + 1];
const device = join(here, "device");
const blocked = join(here, "blocked");
const udid = "00000000-0000-0000-0000-000000000000";
const living = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const [mode, where] = existsSync(join(here, "block")) ? readFileSync(join(here, "block"), "utf8").split(" ") : [];
if (where === stage && mode === "fail") process.exit(65);
if (where === stage && mode === "pause") {
  writeFileSync(blocked, "[]");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
}
if (where === stage && mode === "hold") {
  rmSync(join(here, "block"));
  const sleeper = spawn("sleep", ["120"], { stdio: "ignore" });
  writeFileSync(blocked, JSON.stringify([process.pid, sleeper.pid]));
  await new Promise((exited) => sleeper.once("exit", exited));
}
if (where === stage && mode === "stubborn") {
  rmSync(join(here, "block"));
  process.on("SIGTERM", () => setTimeout(() => process.exit(143), 4000));
  const deaf = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 120000);"
    + "require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.ppid, process.pid]));";
  const descendant = spawn(process.execPath, ["-e", deaf, blocked], { stdio: "ignore" });
  await new Promise((exited) => descendant.once("exit", exited));
}
if (tool === "git") console.log("0".repeat(40));
if (stage === "openurl") writeFileSync(join(here, "opened"), "");
if (stage === "install") writeFileSync(join(here, "installed"), args[3]);
if (stage === "get_app_container") console.log(readFileSync(join(here, "installed"), "utf8"));
if (stage === "delete" && existsSync(blocked)) {
  writeFileSync(join(here, "alive-at-delete"), JSON.stringify(JSON.parse(readFileSync(blocked, "utf8")).filter(living)));
}
if (stage === "list" && args[2] === "runtimes") {
  console.log(JSON.stringify({ runtimes: [{ platform: "iOS", version: "1.0", identifier: "stub",
    supportedDeviceTypes: [{ identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro-Max" }] }] }));
} else if (stage === "list" && existsSync(inventory)) {
  const answer = readFileSync(inventory, "utf8");
  if (answer === "fail") process.exit(1);
  process.stdout.write(answer);
} else if (stage === "list") {
  const devices = existsSync(device) ? [{ name: readFileSync(device, "utf8"), udid, state: "Booted" }] : [];
  if (existsSync(foreign)) devices.push(...JSON.parse(readFileSync(foreign, "utf8")));
  console.log(JSON.stringify({ devices: { stub: devices } }));
}
if (stage === "create") {
  writeFileSync(device, args[2]);
  console.log(udid);
}
if (stage === "delete") {
  appendFileSync(join(here, "deletes"), args[2] + "\\n");
  if (args[2] === udid) rmSync(device);
}
if (where === stage && mode === "linger") {
  writeFileSync(blocked, JSON.stringify([process.pid]));
  await new Promise((never) => setTimeout(never, 120000));
}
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
if (stage === "test-without-building") {
  mkdirSync(value("-resultBundlePath"));
  const plist = readFileSync(value("-xctestrun"), "utf8");
  const setting = (key) => plist.split("<key>" + key + "</key>")[1].split("<string>")[1].split("</string>")[0]
    .replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  writeFileSync(setting("YOROZU_VERIFY_UI_READY"), "");
  const [step] = JSON.parse(setting("YOROZU_VERIFY_STEPS"));
  if (step.action === "pair") {
    const opened = () => existsSync(join(here, "opened")) || existsSync(blocked);
    for (const deadline = Date.now() + 5000; !opened() && Date.now() < deadline;) await new Promise((later) => setTimeout(later, 50));
  }
  if (step.action === "turn") {
    const runs = join(process.env.TMPDIR, "yorozu-verify");
    const { port } = JSON.parse(readFileSync(join(runs, readdirSync(runs)[0], "host.json"), "utf8"));
    await new Promise((sent) => connect(port, "127.0.0.1").end(step.text, sent));
  }
}
if (stage === "xcresulttool") {
  const exported = value("--output-path");
  mkdirSync(exported);
  const names = ["ui.json", "screen.png", "delivered.png", "typing.png", "reply.png", "typing-gone.png", "quiet.png"];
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
        device: join(stub, "device"), blocked: join(stub, "blocked"), aliveAtDelete: join(stub, "alive-at-delete"),
        block: (mode: "hold" | "pause" | "fail" | "stubborn" | "linger", stage: string) => writeFileSync(join(stub, "block"), mode + " " + stage),
        udid: "00000000-0000-0000-0000-000000000000",
        deletes: () => existsSync(join(stub, "deletes")) ? readFileSync(join(stub, "deletes"), "utf8").trim().split("\n") : [],
        foreign: (devices: { name: string; udid: string; state: string }[]) => writeFileSync(join(stub, "foreign.json"), JSON.stringify(devices)),
        inventory: (answer?: string) => answer === undefined
          ? rmSync(join(stub, "inventory"), { force: true })
          : writeFileSync(join(stub, "inventory"), answer),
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

test("a failed draft removal does not strand the next up", async (t) => {
  const { marker, invoke, start } = checkout(t);
  const failed = await start(["up", "--fake-host"], { DRAFT_UNLINK_ERROR: "1" }).done;
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /EIO: could not remove run record draft/);
  assert.doesNotMatch(failed.stdout, /run id=/);
  assert.ok(!existsSync(marker));
  assert.match(invoke("up", "--fake-host").stdout, /^run id=run-/m);
});

const zones = { holder: "UTC", waiter: "America/New_York" };

test("a waiter in another time zone does not take a live holder's lock", async (t) => {
  const { marker, record, parked, go, lock, fakeRun, start } = checkout(t);
  fakeRun("run-AAAAAA");
  const holder = start(["down", "run-AAAAAA"], { PARK: "removing", TZ: zones.holder });
  await eventually(() => existsSync(parked), "the holder never reached the removal");
  const waiter = start(["down", "run-AAAAAA"], { TZ: zones.waiter });
  await eventually(() => readdirSync(join(lock, "..")).some((name) => name.startsWith("lock-")), "the waiter never queued for the lock");
  await delay(500);
  assert.deepEqual(readdirSync(lock).map((name) => name.split("-")[0]), [String(holder.child.pid)]);
  assert.equal(waiter.child.exitCode, null);
  assert.equal(readFileSync(marker, "utf8"), record("run-AAAAAA"));
  writeFileSync(go, "");
  assert.equal((await holder.done).status, 0);
  const late = await waiter.done;
  assert.equal(late.status, 0, late.stderr);
  assert.match(late.stdout, /Run run-AAAAAA was already released\. Nothing removed/);
});

test("a lock whose holder was killed is taken over by a waiter in another time zone", async (t) => {
  const { marker, parked, lock, fakeRun, start } = checkout(t);
  fakeRun("run-AAAAAA");
  const holder = start(["down", "run-AAAAAA"], { PARK: "removing", TZ: zones.holder });
  await eventually(() => existsSync(parked), "the holder never reached the removal");
  assert.equal(readdirSync(lock).length, 1);
  holder.child.kill("SIGKILL");
  await holder.done;
  const result = await start(["down", "run-AAAAAA"], { TZ: zones.waiter }).done;
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(marker));
  assert.deepEqual(readdirSync(lock), []);
});

test("a signal while waiting for the worktree lock aborts before a run or a host is started", async (t) => {
  const { runs, parked, go, lock, fakeRun, start } = checkout(t);
  fakeRun("run-AAAAAA");
  const holder = start(["down", "run-AAAAAA"], { PARK: "removing" });
  await eventually(() => existsSync(parked), "the holder never reached the removal");
  const waiter = start(["up", "--fake-host"]);
  const offers = () => readdirSync(join(lock, "..")).filter((name) => name.startsWith("lock-"));
  await eventually(() => offers().length === 1, "up never queued for the lock");
  waiter.child.kill("SIGTERM");
  const early = await Promise.race([waiter.done, delay(3_000, undefined, { ref: false })]);
  writeFileSync(go, "");
  assert.equal((await holder.done).status, 0);
  const result = await waiter.done;
  assert.ok(early, "up was still waiting for the lock 3 s after SIGTERM");
  assert.equal(result.status, 143, result.stdout + result.stderr);
  assert.match(result.stderr, /Interrupted by SIGTERM/);
  assert.doesNotMatch(result.stdout, /run id=/);
  assert.deepEqual(readdirSync(runs), ["run-AAAAAA"]);
  assert.deepEqual(offers(), []);
});

test("a record whose write fails is not published and the next up takes the worktree", async (t) => {
  const { marker, invoke, start } = checkout(t);
  const full = await start(["up", "--fake-host"], { FULL: "1" }).done;
  assert.equal(full.status, 1);
  assert.match(full.stderr, /ENOSPC/);
  assert.doesNotMatch(full.stdout, /run id=/);
  assert.deepEqual(readdirSync(join(marker, "..")).filter((name) => name.startsWith("run.json")), []);
  assert.match(invoke("up", "--fake-host").stdout, /^run id=run-/m);
});

const cancellations = [
  ["SIGTERM during a blocked build stops the build's process group and releases the run", "up", "SIGTERM", 143, "hold", "tuist"],
  ["SIGINT during up before the build stops the boot wait and releases the run", "up", "SIGINT", 130, "hold", "bootstatus"],
  ["SIGTERM during a stalled simulator shutdown stops it and releases the run", "up", "SIGTERM", 143, "hold", "shutdown"],
  ["SIGINT during a stalled app install stops it and releases the run", "up", "SIGINT", 130, "hold", "install"],
  ["SIGHUP during a stalled XCTest attachment export stops it and releases the run", "up", "SIGHUP", 129, "hold", "xcresulttool"],
  ["SIGTERM while ci's pair step opens the pairing link stops that command and releases the run", "ci", "SIGTERM", 143, "hold", "openurl"],
  ["SIGHUP that arrives while a short synchronous probe blocks the driver is acted on at the next step", "up", "SIGHUP", 129, "pause", "git"],
] as const;

for (const [name, action, signal, status, mode, stage] of cancellations) {
  test(name, async (t) => {
    const { marker, runs, start, stubTools } = checkout(t);
    const tools = stubTools();
    tools.block(mode, stage);
    const driver = start(action === "ci" ? ["ci"] : ["up", "--fake-host"]);
    await eventually(() => existsSync(tools.blocked), action + " never reached " + stage);
    const [id] = readdirSync(runs);
    const host = JSON.parse(readFileSync(join(runs, id, "host.json"), "utf8")) as { pid: number; port: number; control: number };
    const children = JSON.parse(readFileSync(tools.blocked, "utf8")) as number[];
    assert.ok(existsSync(tools.device) && existsSync(marker) && !exited(host.pid) && !(await closed(host.port)));
    driver.child.kill(signal);
    const result = await Promise.race([driver.done, delay(15_000, undefined, { ref: false })]);
    assert.ok(result, "the driver was still running 15 s after " + signal);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.match(result.stderr, new RegExp("Interrupted by " + signal));
    assert.match(result.stderr, new RegExp("Released run " + id));
    assert.deepEqual(JSON.parse(readFileSync(tools.aliveAtDelete, "utf8")), []);
    assert.ok(exited(host.pid) && children.every(exited), "a child outlived the cancelled " + action);
    assert.ok(await closed(host.port) && await closed(host.control));
    assert.ok(!existsSync(tools.device) && !existsSync(marker));
    assert.ok(existsSync(join(runs, id, "evidence")) && existsSync(join(runs, id, "host.log")));
  });
}

test("a child's group is killed at the first deadline and the release starts only after the whole group is gone", async (t) => {
  const { marker, runs, start, stubTools } = checkout(t);
  const tools = stubTools();
  tools.block("stubborn", "tuist");
  const up = start(["up", "--fake-host"]);
  await eventually(() => existsSync(tools.blocked), "up never reached the build");
  const [id] = readdirSync(runs);
  const host = JSON.parse(readFileSync(join(runs, id, "host.json"), "utf8")) as { pid: number };
  const [leader, descendant] = JSON.parse(readFileSync(tools.blocked, "utf8")) as number[];
  up.child.kill("SIGTERM");
  const signalled = Date.now();
  await eventually(() => exited(leader), "the leader never exited on SIGTERM");
  assert.ok(!exited(descendant), "the descendant was meant to ignore SIGTERM");
  while (!exited(descendant)) {
    assert.ok(!exited(host.pid) && existsSync(marker) && existsSync(tools.device), "the release began while the descendant was alive");
    assert.ok(Date.now() - signalled < 12_500, "the descendant outlived the 10 s deadline counted from the signal");
    await delay(20);
  }
  assert.ok(Date.now() - signalled >= 9_000, "the descendant was not given its 10 s");
  const result = await up.done;
  assert.equal(result.status, 143, result.stdout + result.stderr);
  assert.match(result.stderr, new RegExp("Released run " + id));
  assert.deepEqual(JSON.parse(readFileSync(tools.aliveAtDelete, "utf8")), []);
  assert.ok(exited(host.pid) && !existsSync(marker) && !existsSync(tools.device));
});

function collectAttempt(tmp: string, root: string, id: string) {
  const output = join(tmp, "collector-output");
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../bin/ci-evidence.ts")], {
    encoding: "utf8", timeout: 5000, env: { RUNNER_TEMP: tmp, GITHUB_RUN_ID: "17", GITHUB_RUN_ATTEMPT: "2",
      VERIFY_DRIVE_ROOT: root, DRIVE_ID: id, GITHUB_OUTPUT: output },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(output, "utf8").trim(), "path=" + join(root, "artifact"));
}

for (const loseIdentity of [false, true]) {
  test("bound CI publishes its owned run and " + (loseIdentity ? "defers unverifiable cleanup" : "kills its TERM-resistant host"), async t => {
    const { top, bin, preload, marker, stubTools } = checkout(t);
    stubTools();
    const root = join(top, "verify-ios-17-2");
    mkdirSync(root, { mode: 0o700 });
    const output = join(top, "drive-output");
    const ready = join(top, "host-started");
    const term = join(top, "host-received-term");
    const survived = join(top, "host-survived");
    writeFileSync(join(top, "worktree/apps/windows/conformance/host/fake-host.ts"), `
import fs from "node:fs";
export async function fakeHost() {
  process.on("SIGTERM", () => fs.writeFileSync(${JSON.stringify(term)}, ""));
  fs.writeFileSync(${JSON.stringify(ready)}, "");
  await new Promise(() => setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(survived)}, "");
    process.exit(0);
  }, 4000));
}
`);
    const ps = join(top, "fixture-ps.mjs");
    writeFileSync(ps, `
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { spawn, spawnSync } = cp;
let host;
let delayed = false;
cp.spawn = (file, args, opts) => {
  const child = spawn(file, args, opts);
  if (file === process.execPath && args[0] === ${JSON.stringify(join(bin, "services.ts"))}) host = child;
  return child;
};
cp.spawnSync = (file, args, opts) => {
  if (file !== "/bin/ps") return spawnSync(file, args, opts);
  const pid = Number(args[1]);
  if (pid !== process.pid && pid !== host?.pid) throw Error("Unexpected fixture PID");
  if (pid === host?.pid && fs.existsSync(${JSON.stringify(term)})) {
    if (${loseIdentity}) return { status: 2, stderr: "fixture ps unavailable" };
    if (!delayed) {
      delayed = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, opts.timeout);
      return { status: null, error: Object.assign(new Error("fixture ps timed out"), { code: "ETIMEDOUT" }) };
    }
  }
  if (pid === host?.pid && (host.exitCode !== null || host.signalCode !== null)) return { status: 1 };
  return { status: 0, stdout: "fixture-" + pid + " S" };
};
syncBuiltinESMExports();
`);
    const env = {
      PATH: process.env.PATH, TMPDIR: root, VERIFY_YOROZU_OUTPUT: output, GITHUB_SHA: "a".repeat(40),
      NODE_OPTIONS: '--import="' + preload + '" --import="' + ps + '"',
      VERIFY_YOROZU_COMMAND_TIMEOUT_S: "2", VERIFY_YOROZU_CI_WORK_TIMEOUT_S: "20",
    };
    const drive = spawn("/bin/bash", ["-o", "pipefail", "-c", '"$1" 2>&1 | tee -i -a "$2"', "drive", join(bin, "ci"), join(root, "drive.log")], {
      detached: true, env, stdio: "ignore",
    });
    const done = new Promise(resolve => drive.once("close", resolve));
    await eventually(() => existsSync(ready), "stub host never started");
    const outputs = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map(line => line.split("=")));
    assert.match(outputs.run_id, /^run-[a-zA-Z0-9]{6}$/);
    assert.equal(outputs.run, join(root, "yorozu-verify", outputs.run_id));
    assert.equal(outputs.evidence, join(outputs.run, "evidence"));
    assert.ok(existsSync(outputs.evidence));
    assert.equal(JSON.parse(readFileSync(marker, "utf8")).id, outputs.run_id);
    writeFileSync(join(outputs.evidence, "ui.json"), JSON.stringify({ id: outputs.run_id }));
    process.kill(-drive.pid!, "SIGINT");
    await done;
    const log = readFileSync(join(root, "drive.log"), "utf8");
    assert.match(log, /Interrupted by SIGINT/);
    assert.ok(existsSync(term), log);
    if (loseIdentity) {
      assert.match(log, /leaving record for workflow fallback.*ps failed/);
      assert.ok(existsSync(marker));
      await eventually(() => existsSync(survived), "host received an unverified SIGKILL");
    } else {
      assert.match(log, /finished ps elapsed=\d+ms status=ETIMEDOUT/);
      assert.match(log, /finished host KILL wait elapsed=\d+ms status=0/);
      assert.ok(log.includes("Released run " + outputs.run_id), log);
      assert.ok(!existsSync(marker));
    }
    collectAttempt(top, root, outputs.run_id);
    assert.equal(readFileSync(join(root, "artifact/drive.log"), "utf8"), log);
    assert.equal(JSON.parse(readFileSync(join(root, "artifact/evidence/ui.json"), "utf8")).id, outputs.run_id);
  });
}

test("ci against the stubs runs up, doctor, pair and turn, exits 0 and releases its run", async (t) => {
  const { top, marker, start, stubTools } = checkout(t);
  const tools = stubTools();
  tools.block("fail", "git");
  const root = join(top, "verify-ios-17-2");
  mkdirSync(root, { mode: 0o700 });
  const runs = join(root, "yorozu-verify");
  const output = join(top, "drive-output");
  const sha = "a".repeat(40);
  const ci = await start(["ci"], { TMPDIR: root, VERIFY_YOROZU_OUTPUT: output, GITHUB_SHA: sha,
    VERIFY_YOROZU_CI_INSTALL_TIMEOUT_S: "180",
    VERIFY_YOROZU_COMMAND_TIMEOUT_S: "120", VERIFY_YOROZU_CI_WORK_TIMEOUT_S: "1800" }).done;
  assert.equal(ci.status, 0, ci.stdout + ci.stderr);
  const id = readFileSync(output, "utf8").match(/^run_id=(run-[a-zA-Z0-9]{6})$/m)?.[1];
  assert.ok(id);
  writeFileSync(join(root, "drive.log"), ci.stdout + ci.stderr);
  collectAttempt(top, root, id);
  assert.deepEqual(readdirSync(join(root, "artifact")).sort(), ["build.log", "drive.log", "evidence", "runner.log"]);
  assert.equal(JSON.parse(readFileSync(join(runs, id, "app.json"), "utf8")).head, sha);
  assert.doesNotMatch(ci.stdout + ci.stderr, /git rev-parse|yorozu:\/\/pair\?|"text":/);
  assert.doesNotMatch(ci.stderr, /simulator locale restart|simctl spawn defaults write/);
  const phases = ci.stderr.split("\n").filter(line => /^(?:xcrun simctl (?:create|boot|bootstatus|install|launch) |xcodebuild build(?:-for-testing)? )/.test(line));
  assert.deepEqual(phases.map(line => line.split(" (")[0]), [
    "xcrun simctl create", "xcodebuild build generic/platform=iOS Simulator",
    "xcodebuild build-for-testing generic/platform=iOS Simulator", "xcrun simctl boot",
    "xcrun simctl bootstatus", "xcrun simctl install", "xcrun simctl launch",
  ]);
  assert.match(ci.stderr, /^xcrun simctl install \(180 s\)$/m);
  assert.match(ci.stderr, /^xcrun simctl launch \(60 s\)$/m);
  assert.match(ci.stderr, /tuist \(480 s\)/);
  assert.match(ci.stderr, new RegExp("xcodebuild test-without-building platform=iOS Simulator,id=" + tools.udid));
  assert.equal(ci.stdout.match(/^OK /gm)?.length, 3, ci.stdout);
  assert.match(ci.stdout, /"action":"pair"/);
  assert.match(ci.stdout, /"action":"turn"/);
  assert.match(readFileSync(join(runs, id, "runner.log"), "utf8"), /openurl status=0/);
  assert.match(ci.stderr, new RegExp("Released run " + id));
  assert.ok(!existsSync(tools.device) && !existsSync(marker));
});

test("SIGTERM during the teardown of a successful ci lets the release finish and exits 143", async (t) => {
  const { marker, runs, start, stubTools } = checkout(t);
  const tools = stubTools();
  tools.block("pause", "delete");
  const ci = start(["ci"]);
  await eventually(() => existsSync(tools.blocked), "ci never reached its teardown");
  const [id] = readdirSync(runs);
  ci.child.kill("SIGTERM");
  const result = await ci.done;
  assert.match(result.stdout, /"action":"turn"/);
  assert.doesNotMatch(result.stdout + result.stderr, /"ok":false|Cleanup of run/);
  assert.match(result.stderr, new RegExp("Released run " + id));
  assert.ok(!existsSync(tools.device) && !existsSync(marker));
  assert.equal(result.status, 143, result.stdout + result.stderr);
});

test("SIGTERM while standalone up is still flushing ready output releases its run", async (t) => {
  const { marker, parked, runs, start, stubTools } = checkout(t);
  const tools = stubTools();
  const up = start(["up", "--fake-host"], { BLOCK_READY_OUTPUT: "1" });
  up.child.stdout.pause();
  await eventually(() => existsSync(parked), "up never received SIGTERM with stdout blocked");
  up.child.stdout.resume();
  const result = await up.done;
  assert.equal(result.status, 143, result.stderr);
  const [id] = readdirSync(runs);
  assert.match(result.stderr, new RegExp("Released run " + id));
  assert.ok(!existsSync(marker) && !existsSync(tools.device));
});

test("a second down whose simulator delete loses to the first still reaches the released check", async (t) => {
  const { marker, runs, invoke, start, stubTools } = checkout(t);
  const tools = stubTools();
  assert.equal(invoke("up", "--fake-host").status, 0);
  const [id] = readdirSync(runs);
  tools.block("pause", "shutdown");
  const first = start(["down", id]);
  const second = start(["down", id]);
  const results = [await first.done, await second.done];
  for (const result of results) assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(!existsSync(tools.device) && !existsSync(marker));
});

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
  assert.doesNotMatch(ci.stderr, /^xcrun simctl (boot|install) /m);
  assert.match(ci.stderr, /xcodebuild \(see .*build\.log\) failed: exit 65/);
  assert.match(ci.stderr, new RegExp("Released run " + id));
  assert.ok(!existsSync(tools.device) && !existsSync(marker) && existsSync(join(runs, id, "evidence")));
});

const limitNames = ["VERIFY_YOROZU_BOOT_TIMEOUT_S", "VERIFY_YOROZU_SIMCTL_TIMEOUT_S", "VERIFY_YOROZU_SPAWN_TIMEOUT_S"] as const;

test("limit variables validate and preserve independent defaults for boot, spawn, simctl and openurl", (t) => {
  const saved = { ...limits };
  const env = limitNames.map((name) => process.env[name]);
  const restore = () => {
    Object.assign(limits, saved);
    limitNames.forEach((name, index) => env[index] === undefined ? delete process.env[name] : process.env[name] = env[index]);
  };
  t.after(restore);
  for (const name of limitNames) delete process.env[name];
  readLimits();
  assert.deepEqual(limits, { spawn: 300_000, boot: 180_000, simctl: 60_000, openurl: 30_000 });
  process.env.VERIFY_YOROZU_BOOT_TIMEOUT_S = "600";
  readLimits();
  assert.deepEqual(limits, { spawn: 300_000, boot: 600_000, simctl: 60_000, openurl: 30_000 });
  process.env.VERIFY_YOROZU_SIMCTL_TIMEOUT_S = "180";
  readLimits();
  assert.deepEqual(limits, { spawn: 300_000, boot: 600_000, simctl: 180_000, openurl: 180_000 });
  Object.assign(limits, saved);
  process.env.VERIFY_YOROZU_SIMCTL_TIMEOUT_S = "20";
  readLimits();
  assert.deepEqual(limits, { spawn: 300_000, boot: 600_000, simctl: 20_000, openurl: 30_000 });
  for (const [name, most] of [[limitNames[0], 1800], [limitNames[1], 600], [limitNames[2], 1800]] as const) {
    restore();
    process.env[name] = String(most);
    readLimits();
    for (const bad of ["", "0", "-5", "1.5", "60s", " 60", "1e2", String(most + 1), "99999999999"]) {
      process.env[name] = bad;
      assert.throws(readLimits, new RegExp(name + " must be a whole number of seconds from 1 to " + most), bad);
    }
  }
});

for (const [name, stage, message] of [
  [limitNames[0], "bootstatus", /simulator bootstatus failed: timed out after 2 s/],
  [limitNames[2], "spawn", /xcrun simctl spawn failed: timed out after 2 s/],
  [limitNames[1], "boot", /xcrun simctl boot failed: timed out after 2 s/],
] as const) {
  test(name + " bounds a stalled simctl " + stage + " and the run is released", async (t) => {
    const { marker, runs, start, stubTools } = checkout(t);
    const tools = stubTools();
    tools.block("hold", stage);
    const began = Date.now();
    const up = await start(["up", "--fake-host"], { [name]: "2" }).done;
    assert.equal(up.status, 1, up.stdout + up.stderr);
    assert.match(up.stderr, message);
    assert.ok(Date.now() - began < 30_000, "the default limit applied, not the variable's");
    const [id] = readdirSync(runs);
    assert.match(up.stderr, new RegExp("Released run " + id));
    assert.deepEqual(tools.deletes(), [tools.udid]);
    assert.ok(!existsSync(tools.device) && !existsSync(marker));
  });
}

test("ci clamps install to the remaining work budget and releases its device afterwards", async (t) => {
  const { marker, start, stubTools } = checkout(t);
  const tools = stubTools();
  tools.block("hold", "install");
  const ci = await start(["ci"], { VERIFY_YOROZU_CI_WORK_TIMEOUT_S: "10", VERIFY_YOROZU_CI_DRIVE_TIMEOUT_S: "30",
    VERIFY_YOROZU_SIMCTL_TIMEOUT_S: "15" }).done;
  assert.equal(ci.status, 1, ci.stderr);
  assert.match(ci.stderr, /xcrun simctl install failed: timed out after [0-9](?:\.\d+)? s/);
  assert.match(ci.stderr, /Released run /);
  assert.deepEqual(tools.deletes(), [tools.udid]);
  assert.ok(!existsSync(marker));
});

test("ci starts the drive cap after build and boot, then times out install and releases its device", async (t) => {
  const { marker, start, stub, stubTools } = checkout(t);
  const tools = stubTools();
  writeFileSync(join(stub, "tuist"), "#!/bin/sh\nexec sleep 2\n");
  tools.block("hold", "install");
  const ci = await start(["ci"], { GITHUB_SHA: "a".repeat(40), VERIFY_YOROZU_CI_WORK_TIMEOUT_S: "60",
    VERIFY_YOROZU_BOOT_TIMEOUT_S: "10", VERIFY_YOROZU_SIMCTL_TIMEOUT_S: "10", VERIFY_YOROZU_CI_DRIVE_TIMEOUT_S: "1" }).done;
  assert.equal(ci.status, 1, ci.stderr);
  const built = /finished tuist elapsed=(\d+)ms status=0/.exec(ci.stderr);
  assert.ok(built && Number(built[1]) > 1000, ci.stderr);
  assert.match(ci.stderr, /^xcrun simctl bootstatus \(10 s\)$/m);
  assert.match(ci.stderr, /xcrun simctl install failed: timed out after (?:1|0\.\d+) s/);
  assert.match(ci.stderr, /Released run /);
  assert.deepEqual(tools.deletes(), [tools.udid]);
  assert.ok(!existsSync(marker));
});

test("a bad limit value is refused before a run, a host or a simulator exists", async (t) => {
  const { marker, runs, start, stubTools } = checkout(t);
  const tools = stubTools();
  for (const [action, name, value] of [
    ["ci", "VERIFY_YOROZU_CI_INSTALL_TIMEOUT_S", "601"],
    ["ci", "VERIFY_YOROZU_CI_DRIVE_TIMEOUT_S", "0"], ["ci", limitNames[0], "0"], ["up", limitNames[1], "ten"], ["ci", limitNames[1], "601"], ["down", limitNames[0], "1801"],
  ]) {
    const result = await start([action], { [name]: value }).done;
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, new RegExp(name + " must be a whole number of seconds from 1 to \\d+, not " + JSON.stringify(value)));
    assert.doesNotMatch(result.stdout, /run id=/);
  }
  assert.ok(!existsSync(runs) && !existsSync(marker) && !existsSync(tools.device));
});

const lookalike = (name: string, digit: string) => ({ name, udid: tools36(digit), state: "Shutdown" });
const tools36 = (digit: string) => [8, 4, 4, 4, 12].map((length) => digit.repeat(length)).join("-");

test("down deletes the recorded UDID and leaves simulators with look-alike names alone", async (t) => {
  const { marker, runs, invoke, stubTools } = checkout(t);
  const tools = stubTools();
  assert.equal(invoke("up", "--fake-host").status, 0);
  const [id] = readdirSync(runs);
  const name = readFileSync(tools.device, "utf8");
  assert.equal(name, "yorozu-verify-" + id);
  assert.equal(readFileSync(join(runs, id, "simulators/1"), "utf8").trim(), tools.udid);
  const others = [
    lookalike(name + "-copy", "1"), lookalike("Backup-" + name, "2"), lookalike("yorozu-verify-run-AAAAAA", "3"),
    lookalike("yorozu-verify-warm", "4"), lookalike(name.toUpperCase(), "5"),
  ];
  tools.foreign(others);
  const down = invoke("down", id);
  assert.equal(down.status, 0, down.stdout + down.stderr);
  assert.deepEqual(tools.deletes(), [tools.udid]);
  assert.ok(!existsSync(tools.device) && !existsSync(marker));
});

test("a foreign simulator with the run's exact name does not confuse doctor or down and is not deleted", async (t) => {
  const { marker, runs, invoke, stubTools } = checkout(t);
  const tools = stubTools();
  assert.equal(invoke("up", "--fake-host").status, 0);
  const [id] = readdirSync(runs);
  const twin = { ...lookalike(readFileSync(tools.device, "utf8"), "1"), state: "Booted" };
  tools.foreign([twin, { ...twin, udid: tools36("2") }]);
  const doctor = invoke("doctor");
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  const down = invoke("down", id);
  assert.equal(down.status, 0, down.stdout + down.stderr);
  assert.deepEqual(tools.deletes(), [tools.udid]);
  assert.ok(!existsSync(tools.device) && !existsSync(marker));
});

test("down after a driver killed inside simctl create deletes the simulator from the UDID the create left on disk", async (t) => {
  const { marker, runs, invoke, start, stubTools } = checkout(t);
  const tools = stubTools();
  tools.block("linger", "create");
  const up = start(["up", "--fake-host"]);
  await eventually(() => existsSync(tools.blocked), "up never reached simctl create");
  const [id] = readdirSync(runs);
  const [creating] = JSON.parse(readFileSync(tools.blocked, "utf8")) as number[];
  t.after(() => exited(creating) || process.kill(creating, "SIGKILL"));
  const host = JSON.parse(readFileSync(join(runs, id, "host.json"), "utf8")) as { pid: number; port: number };
  up.child.kill("SIGKILL");
  await up.done;
  assert.ok(existsSync(tools.device) && existsSync(marker) && !exited(host.pid));
  assert.ok(!existsSync(join(runs, id, "simulator.json")), "the driver was meant to die before it read the create's answer");
  assert.equal(readFileSync(join(runs, id, "simulators/1"), "utf8").trim(), tools.udid);
  tools.foreign([lookalike("yorozu-verify-" + id + "-warm", "1")]);
  const down = invoke("down", id);
  assert.equal(down.status, 0, down.stdout + down.stderr);
  assert.deepEqual(tools.deletes(), [tools.udid]);
  assert.ok(!existsSync(tools.device) && !existsSync(marker) && exited(host.pid) && await closed(host.port));
  assert.ok(existsSync(join(runs, id, "evidence")));
});

test("a simulator whose create left no UDID on disk is reported, never deleted, and keeps the run record", async (t) => {
  const { marker, runs, invoke, stubTools } = checkout(t);
  const tools = stubTools();
  assert.equal(invoke("up", "--fake-host").status, 0);
  const [id] = readdirSync(runs);
  writeFileSync(join(runs, id, "simulators/2"), "");
  const stray = lookalike("yorozu-verify-" + id, "1");
  tools.foreign([stray]);
  const refused = invoke("down", id);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, new RegExp("without a recorded UDID, and " + stray.udid + " carries this run's simulator name"));
  assert.deepEqual(tools.deletes(), [tools.udid]);
  assert.ok(existsSync(marker));
  tools.foreign([]);
  const down = invoke("down", id);
  assert.equal(down.status, 0, down.stdout + down.stderr);
  assert.deepEqual(tools.deletes(), [tools.udid]);
  assert.ok(!existsSync(marker));
});

for (const [kind, answer, message] of [
  ["empty", "", /list devices -j printed nothing, so no simulator was checked or deleted/],
  ["failing", "fail", /xcrun simctl list failed: exit 1/],
  ["non-JSON", "== Devices ==\n", /list devices -j printed no device inventory/],
  ["JSON without a device map", "{}\n", /list devices -j printed no device inventory/],
  ["JSON with a device list in place of the map", '{"devices":[]}\n', /list devices -j printed no device inventory/],
] as const) {
  test("down fails on " + kind + " simulator inventory output, deletes nothing and keeps the run record", async (t) => {
    const { marker, runs, invoke, stubTools } = checkout(t);
    const tools = stubTools();
    assert.equal(invoke("up", "--fake-host").status, 0);
    const [id] = readdirSync(runs);
    tools.inventory(answer);
    const refused = invoke("down", id);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, message);
    assert.deepEqual(tools.deletes(), []);
    assert.ok(existsSync(tools.device) && existsSync(marker));
    tools.inventory();
    const down = invoke("down", id);
    assert.equal(down.status, 0, down.stdout + down.stderr);
    assert.deepEqual(tools.deletes(), [tools.udid]);
    assert.ok(!existsSync(tools.device) && !existsSync(marker));
  });
}

test("an interrupted ci whose release meets an empty inventory reports the failed cleanup and leaves the record for down", async (t) => {
  const { marker, runs, invoke, start, stubTools } = checkout(t);
  const tools = stubTools();
  tools.block("hold", "tuist");
  const ci = start(["ci"]);
  await eventually(() => existsSync(tools.blocked), "ci never reached the build");
  tools.inventory("");
  ci.child.kill("SIGTERM");
  const result = await ci.done;
  assert.equal(result.status, 143, result.stdout + result.stderr);
  const [id] = readdirSync(runs);
  assert.match(result.stderr, new RegExp("Cleanup of run " + id + " failed: .*printed nothing"));
  assert.deepEqual(tools.deletes(), []);
  assert.ok(existsSync(tools.device) && existsSync(marker));
  tools.inventory();
  assert.equal(invoke("down", id).status, 0);
  assert.deepEqual(tools.deletes(), [tools.udid]);
  assert.ok(!existsSync(tools.device) && !existsSync(marker));
});

const outputs = (path: string) => Object.fromEntries(readFileSync(path, "utf8").trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));

for (const [kind, prepare, code] of [
  ["an existing directory", (path: string) => mkdirSync(join(path, "yorozu-verify/run-OLDOLD/evidence"), { recursive: true }), "EEXIST"],
  ["a symbolic link to a directory", (path: string) => {
    mkdirSync(path + "-target/yorozu-verify/run-OLDOLD/evidence", { recursive: true });
    symlinkSync(path + "-target", path);
  }, "EEXIST"],
  ["a dangling symbolic link", (path: string) => symlinkSync(path + "-nowhere", path), "EEXIST"],
  ["a path whose parent is missing", () => {}, "ENOENT"],
] as const) {
  test("VERIFY_YOROZU_ROOT naming " + kind + " is refused before anything is started and nothing is reported", async (t) => {
    const { top, marker, runs, start, stubTools } = checkout(t);
    const tools = stubTools();
    const wanted = code === "ENOENT" ? join(top, "missing/root") : join(top, "root");
    const report = join(top, "outputs");
    prepare(wanted);
    for (const action of ["ci", "up"]) {
      const result = await start([action], { VERIFY_YOROZU_ROOT: wanted, VERIFY_YOROZU_OUTPUT: report }).done;
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, new RegExp("VERIFY_YOROZU_ROOT must name a directory that does not exist yet.*failed \\(" + code + "\\)\\. Nothing was started"));
      assert.doesNotMatch(result.stdout + result.stderr, /run id=|Evidence|run-OLDOLD/);
    }
    assert.ok(!existsSync(report) && !existsSync(runs) && !existsSync(marker) && !existsSync(tools.device));
    assert.deepEqual(tools.deletes(), []);
    if (code === "EEXIST" && existsSync(wanted)) assert.deepEqual(readdirSync(join(wanted, "yorozu-verify")), ["run-OLDOLD"]);
  });
}

test("a relative VERIFY_YOROZU_ROOT or VERIFY_YOROZU_OUTPUT is refused before anything is started", async (t) => {
  const { top, marker, start } = checkout(t);
  for (const env of [{ VERIFY_YOROZU_ROOT: "root" }, { VERIFY_YOROZU_ROOT: "" }, { VERIFY_YOROZU_ROOT: join(top, "root"), VERIFY_YOROZU_OUTPUT: "" }]) {
    const result = await start(["ci"], env).done;
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /VERIFY_YOROZU_(ROOT|OUTPUT) must be an absolute/);
    assert.doesNotMatch(result.stdout, /run id=/);
  }
  assert.ok(!existsSync(join(top, "root")) && !existsSync(marker));
});

test("a failed ci under a fresh VERIFY_YOROZU_ROOT reports its own run and evidence and no other tree", async (t) => {
  const { top, marker, runs, start, stubTools } = checkout(t);
  const tools = stubTools();
  mkdirSync(join(runs, "run-OLDOLD/evidence"), { recursive: true, mode: 0o700 });
  mkdirSync(join(top, "root-old/yorozu-verify/run-OLDOLD/evidence"), { recursive: true });
  tools.block("fail", "build");
  const wanted = join(top, "root");
  const report = join(top, "outputs");
  const ci = await start(["ci"], { VERIFY_YOROZU_ROOT: wanted, VERIFY_YOROZU_OUTPUT: report }).done;
  assert.equal(ci.status, 65, ci.stdout + ci.stderr);
  const [id, ...more] = readdirSync(join(wanted, "yorozu-verify"));
  assert.deepEqual(more, []);
  assert.notEqual(id, "run-OLDOLD");
  assert.deepEqual(outputs(report), {
    run_id: id, run: join(wanted, "yorozu-verify", id), evidence: join(wanted, "yorozu-verify", id, "evidence"),
  });
  assert.match(ci.stdout, new RegExp("^RUN=" + join(wanted, "yorozu-verify", id) + "$", "m"));
  assert.match(ci.stderr, new RegExp("Released run " + id));
  assert.ok(existsSync(join(wanted, "yorozu-verify", id, "build.log")) && existsSync(outputs(report).evidence));
  assert.deepEqual(readdirSync(runs), ["run-OLDOLD"]);
  assert.deepEqual(tools.deletes(), [tools.udid]);
  assert.ok(!existsSync(tools.device) && !existsSync(marker));
  const second = await start(["ci"], { VERIFY_YOROZU_ROOT: wanted, VERIFY_YOROZU_OUTPUT: report }).done;
  assert.equal(second.status, 1);
  assert.match(second.stderr, /failed \(EEXIST\)/);
  assert.equal(outputs(report).run_id, id);
  assert.equal(readFileSync(report, "utf8").trim().split("\n").length, 3);
});

test("doctor and down find a run under VERIFY_YOROZU_ROOT from the run record, without the variable", async (t) => {
  const { top, marker, runs, invoke, start, stubTools } = checkout(t);
  const tools = stubTools();
  const wanted = join(top, "root");
  const up = await start(["up", "--fake-host"], { VERIFY_YOROZU_ROOT: wanted }).done;
  assert.equal(up.status, 0, up.stdout + up.stderr);
  const [id] = readdirSync(join(wanted, "yorozu-verify"));
  assert.ok(!existsSync(runs) && existsSync(join(wanted, "yorozu-verify", id, "ready.json")));
  const doctor = invoke("doctor");
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  const down = invoke("down", id);
  assert.equal(down.status, 0, down.stdout + down.stderr);
  assert.match(down.stdout, new RegExp("^Evidence: " + join(wanted, "yorozu-verify", id, "evidence") + "$", "m"));
  assert.deepEqual(tools.deletes(), [tools.udid]);
  assert.ok(!existsSync(tools.device) && !existsSync(marker));
});
