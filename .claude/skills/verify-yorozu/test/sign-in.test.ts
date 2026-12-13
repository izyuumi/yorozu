import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

const root = resolve(import.meta.dirname, "../../../..");
const verify = resolve(import.meta.dirname, "../bin/verify.ts");
const scenario = (t: TestContext, extraEnv: NodeJS.ProcessEnv = {}) => {
  const home = mkdtempSync(join(root, ".verify-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, ".openclaw-yorozu-verify");
  const run = join(home, "yorozu-verify/run-abc123");
  const config = join(state, "openclaw.json");
  const products = join(run, "runner-build/Build/Products");
  mkdirSync(state);
  mkdirSync(products, { recursive: true });
  mkdirSync(join(run, "home"));
  mkdirSync(join(run, "tmp"));
  const simulator = { name: "yorozu-verify-run-abc123", udid: "TEST-SIMULATOR", state: "Booted" };
  const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
  write(join(state, "verify-run.json"), { id: "run-abc123", root });
  write(config, {
    gateway: { bind: "loopback", port: 19422 },
    channels: { yorozu: { relayUrl: "ws://127.0.0.1:12345", direct: { enabled: false } } },
    agents: { defaults: { model: { primary: "yorozu-fixed/reply", fallbacks: ["other/fixture"] } } },
    commands: { ownerAllowFrom: ["telegram:verify-fixture"] },
  });
  write(join(run, "relay.json"), { port: 12345 });
  write(join(run, "gateway.process.json"), { pid: 42, started: "fixture" });
  write(join(run, "ready.json"), {});
  write(join(run, "create-simulator.json"), {});
  write(join(run, "simulator.json"), simulator);
  write(join(products, "Fixture.xctestrun"), {});
  const fixtureSdk = join(home, "fixture-sdk");
  mkdirSync(fixtureSdk);
  write(join(fixtureSdk, "package.json"), {
    name: "openclaw", exports: { "./plugin-sdk/provider-auth": "./auth.mjs" },
  });
  writeFileSync(join(fixtureSdk, "openclaw.mjs"), "");
  write(join(state, "fixture-auth.json"), { profiles: {
    "openai:unrelated-fixture": { type: "api_key", provider: "openai", key: "FAKE-UNRELATED-KEY" },
  } });
  writeFileSync(join(fixtureSdk, "auth.mjs"), `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export async function updateAuthProfileStoreWithLock({ stateDir, updater }) {
  const path = join(stateDir, "fixture-auth.json");
  const store = JSON.parse(readFileSync(path, "utf8"));
  if (updater(store)) writeFileSync(path, JSON.stringify(store));
  return store;
}
`);
  const preload = join(home, "preload.mjs");
  writeFileSync(preload, `
import child from "node:child_process";
import { EventEmitter } from "node:events";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import fs, { appendFileSync, mkdirSync, readFileSync, watchFile, unwatchFile, writeFileSync } from "node:fs";
import { join } from "node:path";

const home = ${JSON.stringify(home)};
const exists = fs.existsSync;
fs.existsSync = (path) => path !== ${JSON.stringify(join(realpathSync(root), ".build/verify-yorozu/run.json"))} && exists(path);
const config = ${JSON.stringify(config)};
const run = ${JSON.stringify(run)};
os.userInfo = () => ({ homedir: home });
const original = child.spawnSync;
const quick = (exe, args) => {
  if (exe === "/bin/ps") return "fixture S";
  if (exe === "/usr/sbin/lsof") return "p42";
  if (exe === "which" && args[0] === "openclaw") return ${JSON.stringify(join(fixtureSdk, "openclaw.mjs"))};
  if (exe === "plutil") return '{"TestConfigurations":[{"TestTargets":[{}]}]}';
};
const slow = (exe, args) => {
  if (exe === "openclaw") return '{"sessions":[]}';
  if (exe === "xcodebuild") {
    mkdirSync(args[args.indexOf("-resultBundlePath") + 1]);
    return "";
  }
  if (exe !== "xcrun") return;
  if (args[1] === "list") return ${JSON.stringify(JSON.stringify({ devices: { fixture: [simulator] } }))};
  if (args[1] === "pbpaste") return process.env.TEST_CLIPBOARD ?? "FAKE-123";
  if (args[0] === "xcresulttool") {
    const exported = args[args.indexOf("--output-path") + 1];
    mkdirSync(exported);
    const contents = { "ui.json": "{}", "screen.png": "", "clipboard-code.txt": "FAKE-123" };
    for (const [name, value] of Object.entries(contents)) writeFileSync(join(exported, name), value);
    writeFileSync(join(exported, "manifest.json"), JSON.stringify([{ attachments: Object.keys(contents).map(name => ({
      exportedFileName: name, suggestedHumanReadableName: name
    })) }]));
    return "";
  }
  throw new Error("Unexpected xcrun command");
};
child.spawnSync = (exe, args, options) => {
  const stdout = quick(exe, args);
  return stdout === undefined ? original(exe, args, options) : { status: 0, stdout, stderr: "" };
};
const spawn = child.spawn;
child.spawn = (exe, args, options) => {
  const stdout = slow(exe, args);
  if (stdout === undefined) return spawn(exe, args, options);
  const done = new EventEmitter();
  done.stdout = new EventEmitter();
  done.stdout.setEncoding = () => done.stdout;
  done.stderr = new EventEmitter();
  done.stderr.setEncoding = () => done.stderr;
  setImmediate(() => {
    done.stdout.emit("data", stdout);
    done.emit("close", 0, null);
  });
  return done;
};
syncBuiltinESMExports();
watchFile(config, { interval: 50, persistent: false }, () => {
  appendFileSync(join(run, "gateway.log"),
    "config hot reload applied (commands.ownerAllowFrom, agents.defaults.model.fallbacks)\\n");
  unwatchFile(config);
});
`);
  const invoke = (...args: string[]) => spawnSync(process.execPath, ["--import", preload, verify, "drive", ...args], {
    cwd: root, encoding: "utf8", timeout: 15_000,
    env: { PATH: process.env.PATH, TMPDIR: home, YOROZU_VERIFY_FEATURE: "sign-in", ...extraEnv },
  });
  return { invoke, config: () => JSON.parse(readFileSync(config, "utf8")), state, run };
};

function succeeded(result: ReturnType<ReturnType<typeof scenario>["invoke"]>) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

test("sign-in recipe and feature accept the isolated drive", (t) => {
  const recipe = readFileSync(resolve(import.meta.dirname, "../features/sign-in.md"), "utf8");
  assert.match(recipe, /\[login URL redacted\]/);
  assert.match(recipe, /\[login code redacted\]/);
  assert.match(recipe, /Agent was aborted/);
  const { invoke } = scenario(t);
  succeeded(invoke("wait", "fixture"));
});

test("owner toggle preserves the other owner and waits for hot reload", (t) => {
  const { invoke, config } = scenario(t);
  const enabled = invoke("owner", "on");
  succeeded(enabled);
  const evidence = JSON.parse(enabled.stdout).evidence;
  assert.match(readFileSync(join(evidence, "gateway.log"), "utf8"), /config hot reload applied/);
  assert.deepEqual(config().commands.ownerAllowFrom, ["telegram:verify-fixture", "yorozu:owner"]);
  succeeded(invoke("owner", "on"));
  succeeded(invoke("owner", "off"));
  assert.deepEqual(config().commands.ownerAllowFrom, ["telegram:verify-fixture"]);
});

test("owner and auth drives reject an explicit non-verification state directory", (t) => {
  const { invoke, config } = scenario(t, { OPENCLAW_STATE_DIR: "/non-verification-state" });
  for (const args of [["owner", "on"], ["owner", "off"], ["auth", "broken-openai"], ["auth", "clear"]]) {
    const result = invoke(...args);
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /requires the isolated verification state directory/);
  }
  assert.deepEqual(config().commands.ownerAllowFrom, ["telegram:verify-fixture"]);
});

test("auth drive persists an OpenClaw failed refresh fence and clears only the fixture", (t) => {
  const { invoke, config, state, run } = scenario(t);
  const entry = realpathSync(execFileSync("which", ["openclaw"], { encoding: "utf8" }).trim());
  const fromOpenClaw = createRequire(entry);
  const runtime = fromOpenClaw.resolve("openclaw/plugin-sdk/agent-runtime");
  const inspect = (code: string) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    const runtime = await import(${JSON.stringify(runtime)});
    ${code}
  `], {
    encoding: "utf8", cwd: run, env: {
      PATH: process.env.PATH, HOME: join(run, "home"), OPENCLAW_HOME: join(run, "home"),
      OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: join(state, "openclaw.json"), OPENCLAW_PROFILE: "yorozu-verify",
    },
  }));
  const eligibility = () => inspect(`
    import { readFileSync } from "node:fs";
    const store = JSON.parse(readFileSync(${JSON.stringify(join(state, "fixture-auth.json"))}, "utf8"));
    console.log(JSON.stringify(Object.keys(store.profiles).sort().map(profileId => [profileId,
      runtime.resolveAuthProfileEligibility({ store, provider: "openai", profileId }).reasonCode])));
  `);
  succeeded(invoke("auth", "broken-openai"));
  assert.deepEqual(config().agents.defaults.model, {
    primary: "yorozu-fixed/reply", fallbacks: ["other/fixture", "openai/gpt-6.1-sol"],
  });
  assert.deepEqual(eligibility(), [["openai:unrelated-fixture", "ok"], ["openai:yorozu-verify", "refresh_failed"]]);
  succeeded(invoke("auth", "broken-openai"));
  succeeded(invoke("auth", "clear"));
  assert.deepEqual(config().agents.defaults.model.fallbacks, ["other/fixture"]);
  assert.deepEqual(eligibility(), [["openai:unrelated-fixture", "ok"]]);
});

test("clipboard comparison prints only its match result", (t) => {
  const matching = scenario(t).invoke("clipboard-matches", "sign-in.code");
  assert.equal(matching.status, 0, matching.stderr);
  assert.equal(matching.stdout, "match\n");
  const mismatch = scenario(t, { TEST_CLIPBOARD: "FAKE-123 " }).invoke("clipboard-matches", "sign-in.code");
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.stdout, "mismatch\n");
});
