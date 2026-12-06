import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

const checkout = (t: TestContext) => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "verify-ownership-")));
  t.after(() => rmSync(top, { recursive: true, force: true }));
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
  writeFileSync(preload, `
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
os.userInfo = () => ({ homedir: ${JSON.stringify(home)} });
syncBuiltinESMExports();
`);
  const marker = join(root, ".build/verify-yorozu/run.json");
  const profile = join(home, ".openclaw-yorozu-verify");
  const runs = join(temp, "yorozu-verify");
  const record = (id: string, owner = root) => JSON.stringify({ id, root: owner, starter: { pid: 0, started: "" } });
  return {
    marker, profile, runs, record,
    fakeRun(id: string) {
      mkdirSync(join(runs, id, "evidence"), { recursive: true });
      mkdirSync(join(root, ".build/verify-yorozu"), { recursive: true });
      writeFileSync(marker, record(id));
    },
    gatewayRun(id: string, owner = root) {
      mkdirSync(profile);
      writeFileSync(join(profile, "verify-run.json"), record(id, owner));
    },
    invoke: (...args: string[]) => spawnSync(process.execPath, ["--import", preload, join(bin, "verify.ts"), ...args], {
      cwd: root, encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, TMPDIR: temp },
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
