import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding, type StdioOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { constants, tmpdir, userInfo } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaultTrace, fixedReply, loopback, model, turnPlan } from "./services.ts";
import { type DriveStep as Step, attachmentMissing, reactionBothWays, readTrace, renameArchive, replaySteps, replyWithAttachment, reportBytes, traceIds } from "./replay.ts";

const root = realpathSync(resolve(import.meta.dirname, "../../../.."));
const runner = resolve(import.meta.dirname, "../runner");
const fakeBuilds = join(root, ".build/verify-yorozu");
const fakeOwner = join(fakeBuilds, "run.json");
const lock = join(fakeBuilds, "lock");
const fakeActions = new Set([
  "pair-paste-code", "resend-after-reconnect", "offline-banner", "conversations", "pair", "turn", "relaunch", "tap", "press", "type", "wait", "absent", "background", "foreground", "fast-flips", "screenshot",
]);
const plugin = join(root, "plugins/openclaw-yorozu");
const profile = "yorozu-verify";
const state = join(userInfo().homedir, ".openclaw-yorozu-verify");
const configPath = join(state, "openclaw.json");
const owner = join(state, "verify-run.json");
const port = 19422;
const bundle = "to.yumi.yorozu.ios";
const simulatorType = "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro-Max";
const udidShape = /^[\da-f-]{36}$/i;
export const limits = { boot: 180_000, simctl: 60_000, spawn: 300_000, openurl: 30_000 };
const features = new Set([
  "pair-a-device", "send-and-reply", "resend-after-reconnect", "offline-banner", "conversations", "sign-in",
  "approval-cards", "follow-up-and-steer",
]);
const signInModel = "openai/gpt-6.1-sol";

type Run = { id: string; root: string; starter: ProcessRecord; dir?: string };
type Owned = { id: string; fake: boolean };
type ProcessRecord = { pid: number; started: string };
type Service = "relay" | "reply" | "gateway" | "host";
type Endpoint = { port: number; pid: number; control?: number };
type Finished = { status: number | null; signal?: NodeJS.Signals | null; error?: Error; stdout?: string; stderr?: string };
type Device = { name: string; udid: string; state: string };
type History = {
  sessionKey: string;
  messages: { role: string; content: unknown; __openclaw?: { transport?: { messageId?: string } } }[];
};
type Attachment = { exportedFileName: string; suggestedHumanReadableName: string };
type VerificationConfig = {
  gateway?: { bind?: string; port?: number };
  channels?: { yorozu?: { relayUrl?: string; direct?: { enabled?: boolean } } };
  commands?: { ownerAllowFrom?: string[] };
  agents?: { defaults?: { model?: { primary?: string; fallbacks?: string[] } } };
};

let run = "";
let current: Run;
let acquired: Owned | undefined;
let released: Promise<void> | undefined;
let releasing = false;
let workDeadline = Infinity;
let operationDeadline = Infinity;
let commandTimeout: number | undefined;
let ciInstallTimeout: number | undefined;
let ci = false;
let interrupt: NodeJS.Signals | undefined;
const halts = new Set<() => void>();
let fake = false;
let simulatorPrefix = profile;
let freshRoot: string | undefined;

function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function diagnostic(error: unknown) {
  return ci && error instanceof SyntaxError ? "Invalid JSON in verification data" : String(error);
}

function boundedWait(ms: number) {
  const now = Date.now();
  const left = workDeadline + (releasing ? 90_000 : 0) - now;
  requireThat(left > 0, "CI time budget exhausted");
  requireThat(operationDeadline > now, "Operation timed out");
  return Math.min(ms, left, operationDeadline - now);
}

function seconds(name: string, most: number) {
  const text = process.env[name];
  if (text === undefined) return;
  requireThat(/^[1-9]\d{0,5}$/.test(text) && Number(text) <= most,
    name + " must be a whole number of seconds from 1 to " + most + ", not " + JSON.stringify(text) + ". Nothing was started");
  return Number(text) * 1000;
}

export function readLimits() {
  commandTimeout = seconds("VERIFY_YOROZU_COMMAND_TIMEOUT_S", 1800);
  limits.spawn = seconds("VERIFY_YOROZU_SPAWN_TIMEOUT_S", 1800) ?? limits.spawn;
  limits.boot = seconds("VERIFY_YOROZU_BOOT_TIMEOUT_S", 1800) ?? limits.boot;
  const simctl = seconds("VERIFY_YOROZU_SIMCTL_TIMEOUT_S", 600);
  if (!simctl) return;
  limits.simctl = simctl;
  limits.openurl = Math.max(limits.openurl, simctl);
}

function outputFile() {
  const path = process.env.VERIFY_YOROZU_OUTPUT;
  requireThat(path === undefined || isAbsolute(path), "VERIFY_YOROZU_OUTPUT must be an absolute file path. Nothing was started");
  return path;
}

function createRoot() {
  outputFile();
  const wanted = process.env.VERIFY_YOROZU_ROOT;
  if (wanted === undefined) return;
  requireThat(isAbsolute(wanted) && !/[\0-\x1f\x7f]/.test(wanted),
    "VERIFY_YOROZU_ROOT must be an absolute path without control characters. Nothing was started");
  try {
    mkdirSync(wanted, { mode: 0o700 });
  } catch (error) {
    throw new Error("VERIFY_YOROZU_ROOT must name a directory that does not exist yet; this command creates it. Creating "
      + wanted + " failed (" + ((error as NodeJS.ErrnoException).code ?? String(error)) + "). Nothing was started");
  }
  freshRoot = realpathSync(wanted);
}

function defaultBase() {
  return join(realpathSync(tmpdir()), profile);
}

function json<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8"));
}

function save(path: string, value: unknown) {
  writeFileSync(path + ".tmp", JSON.stringify(value, null, 2) + "\n");
  renameSync(path + ".tmp", path);
}

function file(name: string) {
  return join(run, name);
}

function buildDir(name: string) {
  return fake ? join(fakeBuilds, name) : file(name);
}

function readLog(name: string) {
  const path = file(name);
  return existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
}

function commandLabel(executable: string, args: string[]) {
  if (executable === "xcrun" && args[0] === "simctl") {
    if (args[1] === "list" && ["devices", "runtimes"].includes(args[2])) return "xcrun simctl list " + args[2];
    if (args[1] === "spawn" && ["AppleLanguages", "AppleLocale"].includes(args[6])) return "xcrun simctl spawn defaults write " + args[6];
  }
  if (executable === "xcrun") return "xcrun " + args.slice(0, 2).join(" ");
  if (executable === "xcodebuild") {
    const index = args.indexOf("-destination");
    return [executable, args[0], index >= 0 && args[index + 1]].filter(Boolean).join(" ");
  }
  if (executable === "git") return "git rev-parse HEAD";
  return basename(executable);
}

function timing(label: string, timeout: number) {
  const started = performance.now();
  console.error(label + " (" + timeout / 1000 + " s)");
  return (outcome: string) => console.error("finished " + label + " elapsed=" + Math.round(performance.now() - started) + "ms " + outcome);
}

async function timedOperation<T>(label: string, ms: number, operation: () => Promise<T>) {
  const previous = operationDeadline;
  const timeout = boundedWait(ms);
  operationDeadline = Date.now() + timeout;
  const finish = timing(label, timeout);
  try {
    const value = await operation();
    finish("status=0");
    return value;
  } catch (error) {
    finish("status=error");
    throw error;
  } finally {
    operationDeadline = previous;
  }
}

function outcome(result: Finished) {
  return "status=" + (result.error ? ((result.error as NodeJS.ErrnoException).code ?? "error") : result.signal ?? result.status);
}

function command(executable: string, args: string[], options: Pick<SpawnSyncOptionsWithStringEncoding, "env"> = {}) {
  const timeout = boundedWait(commandTimeout ?? 60_000);
  const finish = timing(commandLabel(executable, args), timeout);
  const result = spawnSync(executable, args, {
    cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...options, timeout, killSignal: "SIGKILL",
  });
  finish(outcome(result));
  return result;
}

function checked(result: Finished, label: string) {
  if (result.status !== 0) {
    const reason = result.error?.message || result.signal || ("exit " + String(result.status));
    throw Object.assign(new Error(label + " failed: " + reason), { status: result.status });
  }
  return result.stdout?.trim() ?? "";
}

function uninterrupted() {
  boundedWait(Infinity);
  requireThat(releasing || !interrupt, "Interrupted by " + interrupt);
}

async function pendingSignals() {
  for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setImmediate(resolve));
}

async function checkpoint() {
  await pendingSignals();
  uninterrupted();
}

function running(executable: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; stdio?: StdioOptions; input?: string } = {}) {
  const { input, timeout: requested = commandTimeout ?? 60_000, ...rest } = options;
  const timeout = boundedWait(requested);
  return new Promise<Finished>((resolve, reject) => {
    uninterrupted();
    const finish = timing(commandLabel(executable, args), timeout);
    const shielded = releasing;
    const child = spawn(executable, args, { cwd: root, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], ...rest, detached: true });
    let error: Error | undefined;
    if (input !== undefined) child.stdin!.once("error", failure => { error = failure; }).end(input);
    let escalation: NodeJS.Timeout | undefined;
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk) => stdout += chunk);
    child.stderr?.setEncoding("utf8").on("data", (chunk) => stderr += chunk);
    const group = (signal: NodeJS.Signals | 0) => {
      try {
        return process.kill(-child.pid!, signal);
      } catch {
        return false;
      }
    };
    const halt = () => {
      if (escalation) return;
      group("SIGTERM");
      escalation = setTimeout(group, 10_000, "SIGKILL");
    };
    const timer = setTimeout(() => {
      error = Object.assign(new Error("timed out after " + timeout / 1000 + " s"), { code: "ETIMEDOUT" });
      halt();
    }, timeout);
    if (!shielded) halts.add(halt);
    child.once("error", (failure) => {
      error = failure;
    });
    child.once("close", async (status, signal) => {
      clearTimeout(timer);
      if (escalation) {
        for (const lost = Date.now() + 15_000; group(0) && Date.now() < lost;) await delay(50);
        clearTimeout(escalation);
        if (group(0)) error = new Error("its process group outlived SIGKILL");
      }
      finish(outcome({ status, signal, error }));
      halts.delete(halt);
      if (interrupt && !shielded) reject(new Error("Interrupted by " + interrupt));
      else resolve({ status: error ? null : status, signal, error, stdout, stderr });
    });
  });
}

function exec(executable: string, ...args: string[]) {
  return checked(command(executable, args), executable + " " + args.slice(0, 2).join(" "));
}

async function logged(name: string, executable: string, args: string[], options: Parameters<typeof running>[2] = {}) {
  const fd = openSync(file(name), "a");
  try {
    checked(await running(executable, args, { ...options, stdio: ["ignore", fd, fd] }), executable + " (see " + file(name) + ")");
  } finally {
    closeSync(fd);
  }
}

function clayEnv() {
  const home = file("home");
  return {
    PATH: process.env.PATH,
    HOME: home,
    OPENCLAW_HOME: home,
    OPENCLAW_PROFILE: profile,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_GATEWAY_PORT: String(port),
    OPENCLAW_NO_RESPAWN: "1",
    OPENCLAW_DISABLE_BONJOUR: "1",
    OPENCLAW_DISABLE_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    TMPDIR: file("tmp"),
  };
}

async function openclaw(...args: string[]) {
  return checked(await running("openclaw", ["--profile", profile, ...args], {
    env: clayEnv(), cwd: run,
  }), "openclaw " + args.slice(0, 2).join(" "));
}

async function gatewayCall<T>(method: string, params: object = {}): Promise<T> {
  assertGateway();
  return JSON.parse(await openclaw("gateway", "call", method, "--params", JSON.stringify(params), "--json", "--timeout", "5000"));
}

function processStart(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return "";
  const result = command("/bin/ps", ["-p", String(pid), "-o", "lstart=", "-o", "stat="], {
    env: { TZ: "UTC", LC_ALL: "C" },
  });
  if (result.status === 1 && !result.error && !result.stderr?.trim()) return "";
  const match = checked(result, "ps").match(/^(.*\S)\s+(\S+)$/);
  requireThat(match, "ps returned no process identity");
  return match[2].startsWith("Z") ? "" : match[1];
}

function processListing(pid: number) {
  const match = exec("pgrep", "-lf", "openclaw-gateway").split("\n")
    .find((line) => line === String(pid) || line.startsWith(String(pid) + " "));
  requireThat(match, "Gateway process listing is missing");
  return " " + match + " ";
}

function alive(record: ProcessRecord) {
  return Boolean(record.started) && processStart(record.pid) === record.started;
}

function serviceRecord(name: Service) {
  const path = file(name + ".process.json");
  return existsSync(path) ? json<ProcessRecord>(path) : undefined;
}

function start(name: Service, executable: string, args: string[], env: NodeJS.ProcessEnv) {
  const known = serviceRecord(name);
  requireThat(!known || !alive(known), name + " is already running");
  const offset = readLog(name + ".log").length;
  const fd = openSync(file(name + ".log"), "a");
  try {
    const child = spawn(executable, args, {
      cwd: run, env, detached: true, stdio: ["ignore", fd, fd],
    });
    child.on("error", (error) => console.error(error.message));
    requireThat(child.pid, "Could not start " + name);
    try {
      const started = processStart(child.pid);
      requireThat(started, "Could not identify " + name + " process");
      save(file(name + ".process.json"), { pid: child.pid, started });
    } catch (error) {
      child.kill("SIGKILL");
      throw error;
    }
    child.unref();
    return { pid: child.pid, offset };
  } finally {
    closeSync(fd);
  }
}

async function stop(name: Service) {
  const record = serviceRecord(name);
  if (!record) return;
  try {
    await timedOperation(name + " stop", commandTimeout ?? 60_000, async () => {
      requireThat(Number.isSafeInteger(record.pid) && record.pid > 1 && record.started, "Incomplete process identity");
      const signalOwned = (signal: NodeJS.Signals) => {
        if (!alive(record)) return false;
        try {
          process.kill(record.pid, signal);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
          throw error;
        }
      };
      const waitForExit = async () => {
        while (true) {
          await delay(boundedWait(100));
          if (!alive(record)) return;
        }
      };
      if (!signalOwned("SIGTERM")) return;
      const grace = Math.min(10_000, Math.floor(boundedWait(Infinity) / 2));
      try {
        await timedOperation(name + " TERM grace", grace, waitForExit);
        return;
      } catch {
      }
      if (signalOwned("SIGKILL")) await timedOperation(name + " KILL wait", 3_000, waitForExit);
    });
  } catch (error) {
    throw new Error("Could not confirm stop of recorded " + name + " pid " + record.pid
      + (ci ? "; leaving record for workflow fallback" : "; leaving record for bin/down") + ": " + diagnostic(error));
  }
}

async function until(check: () => boolean | Promise<boolean>, message: string, seconds = 30) {
  const deadline = Date.now() + seconds * 1000;
  while (true) {
    uninterrupted();
    if (await check()) return;
    requireThat(Date.now() < deadline, message);
    await delay(250);
  }
}

function listeners(listenPort: number) {
  const result = command("/usr/sbin/lsof", ["-nP", "-iTCP:" + listenPort, "-sTCP:LISTEN", "-Fp"]);
  if (result.status === 1 && !result.stderr?.trim()) return [];
  const output = checked(result, "lsof");
  return [...new Set([...output.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1])))];
}

function ownsPort(record: ProcessRecord | undefined, listenPort: number) {
  if (!record || !alive(record)) return false;
  const pids = listeners(listenPort);
  return pids.length === 1 && pids[0] === record.pid;
}

function relayURL() {
  return "ws://" + loopback + ":" + json<Endpoint>(file("relay.json")).port;
}

async function startEndpoint(name: "relay" | "reply" | "host", preferred = 0) {
  return timedOperation(name + " start", commandTimeout ?? 60_000, async () => {
    const receipt = file(name + ".json");
    const ready = file(name + ".ready.json");
    rmSync(ready, { force: true });
    const recorded = start(name, process.execPath, [join(import.meta.dirname, "services.ts"), name, ready, String(preferred)], {
      PATH: process.env.PATH, HOME: file("home"), TMPDIR: file("tmp"),
    });
    await until(() => {
      requireThat(alive(serviceRecord(name)!), name + " exited. See " + file(name + ".log"));
      return existsSync(ready);
    }, name + " never bound its port. See " + file(name + ".log"), Infinity);
    const endpoint = json<Endpoint>(ready);
    requireThat(endpoint.pid === recorded.pid && (!preferred || endpoint.port === preferred)
      && ownsPort(serviceRecord(name), endpoint.port), name + " receipt does not match its listener");
    renameSync(ready, receipt);
    return endpoint;
  });
}

function hostEndpoint() {
  const endpoint = json<Endpoint>(file("host.json"));
  const record = serviceRecord("host");
  requireThat(record?.pid === endpoint.pid && endpoint.control && ownsPort(record, endpoint.port)
    && ownsPort(record, endpoint.control), "The fake host is not the one this run started");
  return { port: endpoint.port, control: endpoint.control, pid: endpoint.pid };
}

async function hostCall<T>(path: string, body: object = {}): Promise<T> {
  const response = await fetch("http://" + loopback + ":" + hostEndpoint().control + path, {
    method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(boundedWait(10_000)),
  });
  const answer = await response.text();
  requireThat(response.ok, "Fake host refused " + path + (ci ? " (HTTP " + response.status + ")" : ": " + answer));
  return JSON.parse(answer) as T;
}

function hostEvents(log: string) {
  return log.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { ev: string; [key: string]: unknown });
}

async function hostPairCode() {
  const { link, fingerprint } = await hostCall<{ link: string; fingerprint: string }>("/pair");
  requireThat(new URL(link).searchParams.get("relay") === "ws://" + loopback + ":" + hostEndpoint().port,
    "Pairing link does not point to this run's relay");
  return { link, fingerprint };
}

function assertGateway() {
  requireThat(ownsPort(serviceRecord("gateway"), port), "Port 19422 is not owned by this run's gateway");
}

function registration() {
  const log = readLog("gateway.log");
  const { relayOffset, gatewayOffset } = json<{ relayOffset: number; gatewayOffset: number }>(file("registration.json"));
  const gatewayLines = log.subarray(gatewayOffset).toString().split("\n");
  const relayLog = readLog("relay.log").subarray(relayOffset).toString();
  const relay = json<Endpoint>(file("relay.json"));
  const gateway = serviceRecord("gateway");
  if (!gateway || !ownsPort(serviceRecord("relay"), relay.port)) return false;
  const sockets = command("/usr/sbin/lsof", ["-nP", "-a", "-p", String(gateway.pid), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"]);
  const remote = "->" + loopback + ":" + relay.port;
  return Boolean(gatewayLines.findLast((line) => line.includes("registered at relay")))
    && !log.includes("relay.yumi.to")
    && relayLog.includes('"ev":"registered"')
    && (sockets.stdout ?? "").split("\n").some((line) => line.endsWith(remote));
}

async function waitForGateway() {
  await until(() => {
    requireThat(alive(serviceRecord("gateway")!), "Gateway exited. See " + file("gateway.log"));
    return ownsPort(serviceRecord("gateway"), port) && registration();
  }, "Gateway did not register at the local relay. See " + file("gateway.log"), (commandTimeout ?? 90_000) / 1000);
  assertGateway();
  const status = JSON.parse(await openclaw("channels", "status", "--json", "--timeout", "10000"));
  requireThat(status.channelAccounts?.yorozu?.some((account: { running: boolean }) => account.running),
    "channels status did not report Yorozu running");
}

async function startGateway() {
  return timedOperation("gateway start", commandTimeout ?? 90_000, async () => {
    requireThat(listeners(port).length === 0, "Port 19422 is already in use");
    isolatedGatewayConfig();
    const relayOffset = readLog("relay.log").length;
    const result = start("gateway", "openclaw", ["--profile", profile, "gateway", "run", "--port", String(port)], clayEnv());
    save(file("registration.json"), {
      gatewayOffset: result.offset,
      relayOffset,
    });
    await waitForGateway();
  });
}

function initialConfig(reply: Endpoint) {
  return {
    gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token: randomBytes(32).toString("hex") } },
    agents: { defaults: {
      workspace: file("workspace"), model: { primary: model, fallbacks: [] }, models: { [model]: {} },
      skipBootstrap: true, typingMode: "instant",
    } },
    models: {
      mode: "replace",
      providers: {
        "yorozu-fixed": {
          api: "openai-completions", apiKey: "yorozu-verify-fixture", baseUrl: "http://" + loopback + ":" + reply.port + "/v1",
          request: { allowPrivateNetwork: true },
          models: [{ id: "reply", name: "Yorozu fixed reply", contextWindow: 32768, maxTokens: 4096, compat: { supportsTools: false } }],
        },
      },
    },
    plugins: { slots: { memory: "none" } },
    discovery: { mdns: { mode: "off" } },
    tools: { profile: "minimal" },
    update: { checkOnStart: false },
  };
}

function isolatedGatewayConfig() {
  const config = json<VerificationConfig>(configPath);
  const channel = config.channels?.yorozu;
  requireThat(config.gateway?.bind === "loopback" && config.gateway.port === port
    && channel?.relayUrl === relayURL() && channel.direct?.enabled === false, "Gateway config is not isolated");
  return config;
}

function signInConfig() {
  assertGateway();
  requireThat(lstatSync(configPath).isFile() && !lstatSync(configPath + ".tmp", { throwIfNoEntry: false }),
    "Verification config is not a regular file or has a pending write");
  return isolatedGatewayConfig();
}

async function saveAndReload(config: VerificationConfig, field: RegExp) {
  const offset = readLog("gateway.log").length;
  save(configPath, config);
  await until(() => readLog("gateway.log").subarray(offset).toString().split("\n").some((line) => {
    const applied = /config hot reload applied \(([^)]+)\)/.exec(line);
    return applied?.[1].split(", ").some((path) => field.test(path));
  }), "Gateway did not confirm the sign-in config hot reload");
}

async function setSignInOwner(enabled: boolean) {
  const config = signInConfig();
  const previous = config.commands?.ownerAllowFrom ?? [];
  const owners = previous.filter((entry) => entry.trim().replace(/^yorozu:/i, "") !== "owner");
  if (!owners.some((entry) => entry.includes(":") && !/^yorozu:/i.test(entry.trim()))) {
    owners.push("telegram:verify-fixture");
  }
  if (enabled) owners.push("yorozu:owner");
  if (JSON.stringify(owners) === JSON.stringify(previous)) return;
  config.commands = { ...config.commands, ownerAllowFrom: owners };
  await saveAndReload(config, /^commands(?:\.ownerAllowFrom(?:\.|$)|$)/);
}

async function setSignInAuth(broken: boolean) {
  const config = signInConfig();
  const chain = config.agents?.defaults?.model;
  requireThat(chain?.primary === model && Array.isArray(chain.fallbacks), "Verification model chain is not isolated");
  for (const path of [
    "state", "state/openclaw.sqlite", "agents", "agents/main", "agents/main/agent", "agents/main/agent/openclaw-agent.sqlite",
  ]) {
    requireThat(!lstatSync(join(state, path), { throwIfNoEntry: false })?.isSymbolicLink(),
      "Verification auth store path contains a symbolic link");
  }
  const entry = realpathSync(exec("which", "openclaw"));
  const sdk = createRequire(entry).resolve("openclaw/plugin-sdk/provider-auth");
  const result = await running(process.execPath, ["--input-type=module", "-e", `
const { updateAuthProfileStoreWithLock } = await import(process.argv[1]);
const profileId = "openai:yorozu-verify";
const marker = (kind) => "openclaw-oauth-refresh-fence:v1:" + "0".repeat(32) + ":failed:" + kind + ":" + "0".repeat(64);
const store = await updateAuthProfileStoreWithLock({
  stateDir: process.env.OPENCLAW_STATE_DIR,
  profileId,
  sharedStoreWrite: true,
  updater: ({ profiles }) => {
    if (process.argv[2] === "broken-openai") {
      profiles[profileId] = { type: "oauth", provider: "openai", access: marker("access"), refresh: marker("refresh"), expires: 1 };
      return true;
    }
    if (!Object.hasOwn(profiles, profileId)) return false;
    delete profiles[profileId];
    return true;
  },
});
if (!store) process.exitCode = 1;
`, sdk, broken ? "broken-openai" : "clear"], { env: clayEnv(), cwd: run });
  requireThat(result.status === 0, "OpenClaw SDK could not update the verification auth store");
  const fallbacks = chain.fallbacks.filter((ref) => ref !== signInModel);
  if (broken) fallbacks.push(signInModel);
  if (JSON.stringify(fallbacks) === JSON.stringify(chain.fallbacks)) return;
  chain.fallbacks = fallbacks;
  await saveAndReload(config, /^agents\.defaults\.model\.fallbacks(?:\.|$)/);
}

function simctl(args: string[], timeout = args[0] === "spawn" ? limits.spawn : limits.simctl) {
  return running("xcrun", ["simctl", ...args], { timeout });
}

async function sim(...args: string[]) {
  if (!ci && (args[0] === "install" || args[0] === "launch")) await bootStatus(args[1]);
  return checked(await simctl(args, args[0] === "install" ? ciInstallTimeout : undefined), "xcrun simctl " + args[0]);
}

async function devices(): Promise<Device[]> {
  const output = await sim("list", "devices", "-j");
  let groups: unknown;
  try {
    groups = (JSON.parse(output) as { devices?: unknown } | null)?.devices;
  } catch {
    groups = undefined;
  }
  requireThat(groups && typeof groups === "object" && !Array.isArray(groups) && Object.values(groups).every(Array.isArray),
    "xcrun simctl list devices -j printed " + (output ? "no device inventory" : "nothing") + ", so no simulator was checked or deleted");
  return Object.values(groups).flat() as Device[];
}

function simulatorName() {
  const receipt = file("create-simulator.json");
  const recorded = existsSync(receipt) ? json<{ name?: string }>(receipt).name : undefined;
  return recorded ?? simulatorPrefix + "-" + current.id;
}

async function runDevice() {
  const receipt = file("simulator.json");
  if (!existsSync(receipt)) return;
  const { udid } = json<Device>(receipt);
  return (await devices()).find((device) => device.udid === udid);
}

async function createSimulator(name: string, runtime: string) {
  const receipts = file("simulators");
  mkdirSync(receipts, { recursive: true });
  const receipt = join(receipts, String(readdirSync(receipts).length + 1));
  const fd = openSync(receipt, "wx");
  try {
    checked(await running("xcrun", ["simctl", "create", name, simulatorType, runtime], {
      timeout: limits.simctl, stdio: ["ignore", fd, "pipe"],
    }), "xcrun simctl create");
  } finally {
    closeSync(fd);
  }
  const udid = readFileSync(receipt, "utf8").trim();
  requireThat(udidShape.test(udid), "simctl create did not return a UDID");
  return udid;
}

function recordedSimulators() {
  const receipts = file("simulators");
  const created = existsSync(receipts)
    ? readdirSync(receipts).map((name) => readFileSync(join(receipts, name), "utf8").trim())
    : [];
  if (existsSync(file("simulator.json"))) created.push(json<Device>(file("simulator.json")).udid);
  return {
    udids: [...new Set(created.filter((text) => udidShape.test(text)))],
    unrecorded: created.some((text) => !udidShape.test(text)) || (!created.length && existsSync(file("create-simulator.json"))),
  };
}

async function bootedDevice() {
  const target = await runDevice();
  requireThat(target?.state === "Booted" && existsSync(file("simulator.json")), "Recorded simulator is not booted");
  return target;
}

async function bootStatus(udid: string) {
  checked(await simctl(["bootstatus", udid, "-b"], limits.boot), "simulator bootstatus");
}

async function prepareSimulator() {
  type Runtime = { platform: string; version: string; identifier: string; supportedDeviceTypes: { identifier: string }[] };
  const { runtimes } = JSON.parse(await sim("list", "runtimes", "available", "-j")) as { runtimes: Runtime[] };
  const runtime = runtimes.filter((entry) => entry.platform === "iOS"
    && entry.supportedDeviceTypes?.some((device) => device.identifier === simulatorType))
    .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }))[0];
  requireThat(runtime, "No installed iOS simulator runtime supports iPhone 17 Pro Max");
  const name = simulatorName();
  requireThat(!(await devices()).some((device) => device.name === name), "Simulator name already exists");
  save(file("create-simulator.json"), { name });
  const udid = await createSimulator(name, runtime.identifier);
  save(file("simulator.json"), { name, udid });
  return udid;
}

async function bootSimulator(udid: string) {
  await sim("boot", udid);
  await bootStatus(udid);
  if (ci) return;
  await sim("spawn", udid, "defaults", "write", "-g", "AppleLanguages", "-array", "en-US");
  await sim("spawn", udid, "defaults", "write", "-g", "AppleLocale", "-string", "en_US");
  console.error("Restarting fresh simulator to apply device-wide en-US language and en_US locale for system prompts");
  await timedOperation("simulator locale restart", 2 * limits.simctl + limits.boot, async () => {
    await sim("shutdown", udid);
    await sim("boot", udid);
    await bootStatus(udid);
  });
}

function hash(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function appBuild(path: string) {
  const info = JSON.parse(exec("plutil", "-convert", "json", "-o", "-", join(path, "Info.plist")));
  requireThat(info.CFBundleIdentifier === bundle && typeof info.CFBundleExecutable === "string", "Wrong iOS app bundle");
  return {
    executable: hash(join(path, info.CFBundleExecutable)),
    info: hash(join(path, "Info.plist")),
  };
}

function commitSHA(value: string, source: string) {
  requireThat(/^[0-9a-f]{40}$/i.test(value), source + " must be a full 40-digit hexadecimal commit SHA");
  return value.toLowerCase();
}

function workflowSHA({ VERIFY_SHA, GITHUB_SHA }: NodeJS.ProcessEnv) {
  const explicit = VERIFY_SHA === undefined ? undefined : commitSHA(VERIFY_SHA, "VERIFY_SHA");
  const github = GITHUB_SHA === undefined ? undefined : commitSHA(GITHUB_SHA, "GITHUB_SHA");
  requireThat(!explicit || !github || explicit === github, "VERIFY_SHA and GITHUB_SHA disagree");
  return explicit ?? github;
}

export function head(env: NodeJS.ProcessEnv = ci ? process.env : {}) {
  return workflowSHA(env) ?? commitSHA(exec("git", "rev-parse", "HEAD"), "git HEAD");
}

function appPath() {
  return buildDir("app-build/Build/Products/Debug-iphonesimulator/Yorozu.app");
}

async function launch(udid: string) {
  await sim("launch", udid, bundle, "-AppleLanguages", "(en)", "-AppleLocale", "en_US");
}

async function deleteSimulators() {
  const { udids, unrecorded } = recordedSimulators();
  if (!udids.length && !unrecorded) return;
  const refusals: string[] = [];
  for (const device of (await devices()).filter(({ udid }) => udids.includes(udid))) {
    if (device.state !== "Shutdown") await simctl(["shutdown", device.udid]);
    const removal = await simctl(["delete", device.udid]);
    if (removal.status !== 0) refusals.push(removal.error?.message || removal.signal || "exit " + String(removal.status));
  }
  const after = await devices();
  const left = after.filter(({ udid }) => udids.includes(udid)).map(({ udid }) => udid);
  requireThat(!left.length, "Could not delete this run's simulator " + left.join(", ") + ": " + refusals.join("; "));
  if (!unrecorded) return;
  const name = simulatorName();
  const strays = after.filter((device) => device.name === name).map(({ udid }) => udid);
  requireThat(!strays.length, "A simulator create of this run ended without a recorded UDID, and " + strays.join(", ")
    + " carries this run's simulator name " + name + ". Not deleted, because this run has no record of it."
    + " If it is this run's, delete it by that UDID and run bin/down again");
}

async function install(udid: string, builtHead: string) {
  requireThat(head() === builtHead, "HEAD changed during the simulator build");
  await sim("install", udid, appPath());
  save(file("app.json"), { head: builtHead, ...appBuild(appPath()) });
}

async function build(udid: string) {
  const builtHead = head();
  const env = { ...process.env, TUIST_VOICE_INPUT: "0" };
  delete (env as NodeJS.ProcessEnv).SDKROOT;
  const signing = ["CODE_SIGN_IDENTITY=-", "CODE_SIGN_STYLE=Manual", "DEVELOPMENT_TEAM="];
  const destination = ["-destination", ci ? "generic/platform=iOS Simulator" : "platform=iOS Simulator,id=" + udid];
  const tuistTimeout = ci ? 480_000 : 300_000;
  await logged("build.log", "tuist", ["generate", "--no-open", "--path", "apps/ios"], { env, timeout: tuistTimeout });
  await logged("build.log", "xcodebuild", [
    "build", "-workspace", "apps/ios/Yorozu.xcworkspace", "-scheme", "YorozuIOS", "-configuration", "Debug",
    "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", buildDir("app-build"),
    "-clonedSourcePackagesDirPath", buildDir("packages"), "-skipPackagePluginValidation", "-quiet", ...signing,
  ], { env, timeout: 1_200_000 });
  if (!ci) await install(udid, builtHead);
  const products = buildDir("runner-build/Build/Products");
  if (existsSync(products)) {
    for (const name of readdirSync(products)) if (name.endsWith(".xctestrun")) rmSync(join(products, name));
  }
  await logged("build.log", "tuist", ["generate", "--no-open", "--path", runner], { env, timeout: tuistTimeout });
  await logged("build.log", "xcodebuild", [
    "build-for-testing", "-workspace", join(runner, "VerifyYorozu.xcworkspace"), "-scheme", "VerifyYorozu", "-configuration", "Debug",
    ...destination, "-derivedDataPath", buildDir("runner-build"), "-parallel-testing-enabled", "NO", "-quiet", ...signing,
  ], { env, timeout: 600_000 });
  return builtHead;
}

function ownerOf(fakeRun: boolean) {
  const path = fakeRun ? fakeOwner : owner;
  return existsSync(path) ? json<Run>(path) : undefined;
}

function gatewayRunHere() {
  return existsSync(state) && (ownerOf(false)?.root ?? root) === root;
}

function publish(path: string, record: Run) {
  const draft = path + "." + record.id;
  let published = false;
  try {
    writeFileSync(draft, JSON.stringify(record), { flag: "wx" });
    linkSync(draft, path);
    published = true;
  } finally {
    try {
      rmSync(draft, { force: true });
    } catch (error) {
      if (published) rmSync(path, { force: true });
      throw error;
    }
  }
}

async function locked<T>(body: () => T) {
  mkdirSync(fakeBuilds, { recursive: true });
  const name = process.pid + "-" + randomBytes(6).toString("hex");
  const offer = lock + "-" + name;
  mkdirSync(offer);
  try {
    const self = { pid: process.pid, started: processStart(process.pid) };
    requireThat(self.started, "Could not identify this process for the worktree lock");
    save(join(offer, name), self);
    for (const deadline = Date.now() + 30_000; ; await delay(50)) {
      uninterrupted();
      try {
        renameSync(offer, lock);
        break;
      } catch (error) {
        if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      for (const holder of readdirSync(lock)) {
        const path = join(lock, holder);
        let holding = true;
        try {
          holding = alive(json<ProcessRecord>(path));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (!holding) rmSync(path, { force: true });
      }
      requireThat(Date.now() < deadline, "Another verify-yorozu command holds this worktree's lock (" + lock + ")");
    }
    try {
      return body();
    } finally {
      rmSync(join(lock, name), { force: true });
    }
  } finally {
    rmSync(offer, { recursive: true, force: true });
  }
}

function prepareRun() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  requireThat(major === 26 || (fake && major === 24 && minor >= 2), "Node 26 is required (a fake-host run also takes Node 24.2 or later 24)");
  requireThat(!existsSync(fakeOwner), "This worktree already has a fake-host run. Nothing was started; leave that run to its owner");
  requireThat(!fake || !gatewayRunHere(), "This worktree already has a gateway run. Nothing was started; leave that run to its owner");
  if (!fake) {
    requireThat(!existsSync(state), "Verification profile already exists. Use its worktree and bin/down");
    requireThat(listeners(port).length === 0, "Port 19422 is already in use");
  }
  createRequire(join(root, "apps/relay/package.json")).resolve("ws");
  const base = freshRoot ? join(freshRoot, profile) : defaultBase();
  mkdirSync(base, { recursive: !freshRoot, mode: 0o700 });
  const dir = lstatSync(base);
  requireThat(dir.isDirectory() && dir.uid === process.getuid?.() && !(dir.mode & 0o077), "Run base must be a private directory");
  run = mkdtempSync(join(base, "run-"));
  current = { id: basename(run), root, starter: { pid: process.pid, started: processStart(process.pid) }, dir: run };
  requireThat(current.starter.started, "Could not identify bin/up process");
  mkdirSync(file("evidence"));
  if (fake) {
    mkdirSync(fakeBuilds, { recursive: true });
    publish(fakeOwner, current);
    try {
      requireThat(!gatewayRunHere(), "A gateway run started in this worktree at the same time. Nothing was started");
    } catch (error) {
      rmSync(fakeOwner);
      throw error;
    }
  } else {
    mkdirSync(state, { mode: 0o700 });
    try {
      publish(owner, current);
      requireThat(!existsSync(fakeOwner), "A fake-host run started in this worktree at the same time. Nothing was started");
    } catch (error) {
      rmSync(owner, { force: true });
      rmdirSync(state);
      throw error;
    }
  }
  acquired = { id: current.id, fake };
  console.log("run id=" + current.id + "\nRUN=" + run);
  const report = outputFile();
  if (report) appendFileSync(report, "run_id=" + current.id + "\nrun=" + run + "\nevidence=" + file("evidence") + "\n");
  for (const dir of ["home", "tmp", "workspace"]) mkdirSync(file(dir));
}

async function up() {
  const driveLimit = ci ? seconds("VERIFY_YOROZU_CI_DRIVE_TIMEOUT_S", 1800) : undefined;
  await locked(prepareRun);
  await checkpoint();
  if (fake) {
    await startEndpoint("host");
  } else {
    await startEndpoint("relay");
    const reply = await startEndpoint("reply");
    save(configPath, initialConfig(reply));
    await logged("setup.log", "openclaw", ["--profile", profile, "plugins", "install", "--link", plugin, "--force", "--accept-capabilities"],
      { env: clayEnv(), cwd: run, timeout: 300_000 });
    await openclaw("config", "set", "channels.yorozu", JSON.stringify({ enabled: true, relayUrl: relayURL(), direct: { enabled: false } }), "--strict-json");
    await startGateway();
  }
  const udid = await prepareSimulator();
  if (ci) {
    const builtHead = await build(udid);
    await bootSimulator(udid);
    if (driveLimit) workDeadline = Math.min(workDeadline, Date.now() + driveLimit);
    await install(udid, builtHead);
  } else {
    await bootSimulator(udid);
    await build(udid);
  }
  await launch(udid);
  await runUI(udid, [{ action: "ready" }], file("evidence"), "ready");
  save(file("ready.json"), { udid });
  console.log("Ready. Evidence: " + file("evidence"));
}

function loadRun(want = acquired) {
  fake = want ? want.fake : existsSync(fakeOwner);
  if (!fake) {
    requireThat(existsSync(state), "No active verification profile. Run bin/up");
    requireThat(lstatSync(state).isDirectory() && realpathSync(state) === state, "Verification profile is not a regular directory");
  }
  const record = ownerOf(fake);
  requireThat(record, "No active verification run. Run bin/up");
  current = record;
  requireThat(current.root === root && /^run-[a-zA-Z0-9]{6}$/.test(current.id), "Verification profile belongs to another worktree or run");
  requireThat(!want || current.id === want.id, "Run " + want?.id + " no longer owns this worktree's verification record");
  run = current.dir ?? join(defaultBase(), current.id);
  requireThat(basename(run) === current.id && realpathSync(run) === run, "Run directory moved");
}

async function doctor() {
  loadRun();
  type Check = [string, () => boolean | Promise<boolean>];
  const simulatorCheck: Check = ["booted simulator and installed app built from current HEAD", async () => {
    const device = await bootedDevice();
    const built = json<{ head: string; executable: string; info: string }>(file("app.json"));
    const installed = appBuild(await sim("get_app_container", device.udid, bundle, "app"));
    return built.head === head() && built.executable === installed.executable && built.info === installed.info;
  }];
  const checks: Check[] = fake ? [
    ["fake host pid owns its loopback relay and control ports", () => {
      const { port: relayPort } = hostEndpoint();
      return command("/usr/bin/nc", ["-z", "-w", "2", loopback, String(relayPort)]).status === 0;
    }],
    ["fake host is registered at its own loopback relay and no gateway belongs to this run", () => {
      const { port: relayPort, pid } = hostEndpoint();
      const sockets = command("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"]);
      const log = readLog("host.log").toString();
      return (sockets.stdout ?? "").split("\n").some((line) => line.endsWith("->" + loopback + ":" + relayPort))
        && hostEvents(log).some(({ ev }) => ev === "listening") && !log.includes("relay.yumi.to")
        && !serviceRecord("gateway") && !serviceRecord("relay");
    }],
    simulatorCheck,
  ] : [
    ["recorded relay pid and port", () => {
      const relay = json<Endpoint>(file("relay.json"));
      const record = serviceRecord("relay");
      return record?.pid === relay.pid && ownsPort(record, relay.port)
        && command("/usr/bin/nc", ["-z", "-w", "2", loopback, String(relay.port)]).status === 0;
    }],
    ["port 19422 and isolated gateway profile", () => {
      assertGateway();
      const info = processListing(serviceRecord("gateway")!.pid);
      return info.includes(" OPENCLAW_PROFILE=" + profile + " ")
        && info.includes(" OPENCLAW_STATE_DIR=" + state + " ");
    }],
    ["Yorozu plugin linked from this worktree", () => {
      const config = json<{ plugins?: { load?: { paths?: string[] } } }>(configPath);
      return Boolean(config.plugins?.load?.paths?.includes(plugin))
        && readLog("gateway.log").includes("yorozu started");
    }],
    ["latest gateway registration is on the local relay", () => {
      const config = json<{ channels?: { yorozu?: { relayUrl?: string } } }>(configPath);
      return config.channels?.yorozu?.relayUrl === relayURL() && registration();
    }],
    simulatorCheck,
  ];
  for (const [label, condition] of checks) {
    try {
      if (!(await condition())) {
        console.log("FAIL " + label);
        process.exitCode = 1;
        return;
      }
    } catch (error) {
      console.log("FAIL " + label + " (" + diagnostic(error).replace(/\s+/g, " ") + ")");
      process.exitCode = 1;
      return;
    }
    console.log("OK " + label);
  }
}


async function openURLOnceTestingStarts(udid: string, link: string, over: () => boolean) {
  const note = (line: string) => appendFileSync(file("runner.log"), "\n" + line + "\n");
  const ready = file("ui-ready");
  rmSync(ready, { force: true });
  for (const deadline = Date.now() + 120_000; !existsSync(ready); await delay(200)) {
    if (over() || interrupt || Date.now() >= Math.min(deadline, workDeadline)) return note("openurl skipped");
  }
  await delay(500);
  try {
    const result = await simctl(["openurl", udid, link], limits.openurl);
    note("openurl status=" + (result.error?.message ?? result.status));
  } catch (error) {
    note("openurl " + String(error));
  }
}

type TestTarget = {
  EnvironmentVariables?: Record<string, string>;
  TestingEnvironmentVariables?: Record<string, string>;
};

function testTargets(config: Record<string, unknown>): TestTarget[] {
  const configurations = config.TestConfigurations;
  if (Array.isArray(configurations)) {
    return configurations.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const listed = (entry as { TestTargets?: unknown }).TestTargets;
      return Array.isArray(listed) ? listed as TestTarget[] : [];
    });
  }
  return Object.entries(config)
    .filter(([name]) => name !== "__xctestrun_metadata__")
    .map(([, target]) => target)
    .filter((target): target is TestTarget => !!target && typeof target === "object");
}

function attachmentEvidence(step: Step, trees: unknown[], screenshots: number) {
  requireThat(trees.length === 1 && screenshots === 1, "XCUITest did not export one attachment checkpoint tree and screenshot");
  const proof = trees[0] as { tree?: { role?: string; children?: unknown[] }; missing?: string } | undefined;
  const expected = step.dropReplyAttachment ? "Missing attachment " + step.fileName : undefined;
  requireThat(proof?.tree?.role === "scrollView" && Array.isArray(proof.tree.children) && proof.tree.children.length > 0
    && proof.missing === expected, "Invalid attachment checkpoint evidence");
  return proof.missing;
}

export function collectDriveEvidence(exported: string | undefined, steps: Step[], evidence: string, prefix: string, testError?: unknown) {
  const screenshots: Attachment[] = [];
  let clipboardCode: string | undefined;
  let driveFailure: string | undefined;
  const attachmentStep = steps.find(({ action }) => action === "trace-attachment-state");
  let attachmentTestFailed = false;
  const attachmentTrees: unknown[] = [];
  let attachmentScreens = 0;
  let reactionIndex = 0;
  let uploadIndex = 0;
  const timed = steps.some(step => step.typingAnchor);
  let timingFiles = 0;
  if (exported) {
    const results = json<{ attachments: Attachment[] }[]>(join(exported, "manifest.json"));
    let index = 0;
    for (const attachment of results.flatMap((entry) => entry.attachments)) {
      const source = join(exported, attachment.exportedFileName);
      const label = attachment.suggestedHumanReadableName.split(/[_\.]/)[0];
      if (label === "drive-failure" && attachmentStep?.dropReplyAttachment) {
        attachmentTestFailed = true;
      } else if (label === "drive-failure" && steps.some(({ action }) =>
        ["host-step", "offline-banner", "fast-flips", "resend-after-reconnect", "conversations"].includes(action))) {
        driveFailure = readFileSync(source, "utf8");
      } else if (label === "ui") {
        copyFileSync(source, join(evidence, prefix + "-ui.json"));
        copyFileSync(source, join(evidence, "ui.json"));
      } else if (label === "typing-samples" && timed) {
        copyFileSync(source, join(evidence, prefix + "-typing-samples.json"));
        timingFiles++;
      } else if (label === "reaction-ui") {
        const name = prefix + "-" + String(++reactionIndex).padStart(2, "0") + "-reaction-ui.json";
        copyFileSync(source, join(evidence, name));
      } else if (label === "upload-ui") {
        copyFileSync(source, join(evidence, prefix + "-" + ++uploadIndex + "-upload-ui.json"));
      } else if (label === "attachment-ui" && attachmentStep) {
        attachmentTrees.push(json<unknown>(source));
        copyFileSync(source, join(evidence, prefix + "-attachment-ui.json"));
      } else if (label === "attachment-screen" && attachmentStep) {
        const png = readFileSync(source);
        requireThat(png.length > 8 && png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
          "Invalid attachment checkpoint screenshot");
        attachmentScreens++;
        const name = prefix + "-" + String(++index).padStart(2, "0") + "-attachment-screen.png";
        writeFileSync(join(evidence, name), png);
        screenshots.push({ ...attachment, exportedFileName: name });
      } else if (label === "clipboard-code" && steps.some(({ action }) => action === "clipboard-code")) {
        clipboardCode = readFileSync(source, "utf8");
      } else if (["screen", "pairing-prompt", "delivered", "typing", "reply", "typing-gone", "quiet"].includes(label)) {
        const name = prefix + "-" + String(++index).padStart(2, "0") + "-" + label + ".png";
        copyFileSync(source, join(evidence, name));
        screenshots.push({ ...attachment, exportedFileName: name });
      }
    }
  }
  if (testError && driveFailure && screenshots.length) throw new Error(driveFailure);
  if (testError) throw testError;
  if (timed) {
    requireThat(timingFiles === 1, "Expected one session-reopen timing record");
    type Sample = { index: number; expected: boolean; visible: boolean; earliestMs: number; latestMs: number };
    const samples = json<Sample[]>(join(evidence, prefix + "-typing-samples.json"));
    const checks = steps.filter(step => step.typingAtMs !== undefined);
    requireThat(checks.length === 2, "Expected both session-reopen checks before the typing deadline");
    for (const [i, { index, typingAtMs }] of checks.entries()) {
      const beforeMs = checks[i + 1]?.typingAtMs ?? 30_000;
      const matches = samples.filter(sample => sample.index === index);
      requireThat(matches.length === 1, "Expected one typing observation at step " + index);
      const { expected, visible, earliestMs, latestMs } = matches[0];
      requireThat(expected === true && visible === true && Number.isFinite(earliestMs) && Number.isFinite(latestMs)
        && earliestMs >= typingAtMs! && earliestMs <= latestMs && latestMs < beforeMs,
        `Trace step ${index} requires visible typing within [${typingAtMs}, ${beforeMs}) ms, saw ${visible} at [${earliestMs}, ${latestMs}] ms`);
    }
  }
  requireThat(!attachmentTestFailed, "XCUITest reported a failure during the attachment control");
  requireThat(screenshots.length > 0 && existsSync(join(evidence, prefix + "-ui.json")), "XCUITest did not export drive evidence");
  requireThat(reactionIndex === steps.filter(({ action }) => action === "trace-reaction-state").length,
    "XCUITest did not export every reaction checkpoint tree");
  const uploadChecks = steps.filter(step => step.action === "trace-state" && step.fileLabel).length;
  requireThat(uploadIndex === uploadChecks && (!uploadChecks || screenshots.length >= uploadChecks + 2),
    "XCUITest did not export both upload checkpoints");
  const missingAttachment = attachmentStep && attachmentEvidence(attachmentStep, attachmentTrees, attachmentScreens);
  return { screenshots, clipboardCode, missingAttachment };
}

async function runUI(udid: string, steps: Step[], evidence: string, prefix: string, openURL?: string) {
  const products = buildDir("runner-build/Build/Products");
  const templates = readdirSync(products).filter((name) => name.endsWith(".xctestrun") && name !== "Drive.xctestrun");
  requireThat(templates.length === 1, "Expected the one XCUITest run configuration this run's build produced");
  const config = JSON.parse(exec("plutil", "-convert", "json", "-o", "-", join(products, templates[0])));
  const targets = testTargets(config);
  requireThat(targets.length === 1, "Expected one XCUITest target in the run configuration");
  const variables = { YOROZU_VERIFY_STEPS: JSON.stringify(steps), YOROZU_VERIFY_UI_READY: file("ui-ready") };
  targets[0].EnvironmentVariables = { ...targets[0].EnvironmentVariables, ...variables };
  targets[0].TestingEnvironmentVariables = { ...targets[0].TestingEnvironmentVariables, ...variables };
  const testRun = join(products, "Drive.xctestrun");
  save(testRun, config);
  exec("plutil", "-convert", "xml1", testRun);

  let tested = false;
  const opener = openURL ? openURLOnceTestingStarts(udid, openURL, () => tested) : undefined;
  const temp = mkdtempSync(file("xcresult-"));
  const result = join(temp, "Drive.xcresult");
  const exported = join(temp, "attachments");
  let testError: unknown;
  try {
    try {
      await logged("runner.log", "xcodebuild", [
        "test-without-building", "-xctestrun", testRun, "-destination", "platform=iOS Simulator,id=" + udid,
        "-parallel-testing-enabled", "NO", "-resultBundlePath", result, "-quiet",
      ], { timeout: 300_000 });
    } catch (error) {
      testError = error;
    }
    const hasResult = existsSync(result);
    if (hasResult) {
      const exportResult = await running("xcrun", ["xcresulttool", "export", "attachments", "--path", result, "--output-path", exported]);
      if (exportResult.status !== 0 && testError) throw testError;
      checked(exportResult, "xcresulttool export");
    }
    return collectDriveEvidence(hasResult ? exported : undefined, steps, evidence, prefix, testError);
  } finally {
    tested = true;
    await opener;
    rmSync(temp, { recursive: true, force: true });
  }
}

async function transcript() {
  const { sessions } = await gatewayCall<{ sessions: { key: string }[] }>("sessions.list", { limit: 100 });
  const history: History[] = [];
  for (const { key } of sessions.filter(({ key }) => /:yorozu:.*:thread:/.test(key))) {
    const { messages } = await gatewayCall<History>("chat.history", { sessionKey: key, limit: 100 });
    history.push({ sessionKey: key, messages });
  }
  return history;
}

function hasText(content: unknown, text: string): boolean {
  if (typeof content === "string") {
    const actual = content.trim();
    return actual === text.trim() || actual.endsWith("\n" + text.trim());
  }
  if (Array.isArray(content)) {
    return content.some((block) => block?.type === "text" && hasText(block.text, text));
  }
  return false;
}

function sendProof(text: string, history: History[], gateway: string, allLogs: string) {
  const starts = [...gateway.matchAll(/(?:yorozu: |\[yorozu\] )run started (\S+)/g)].map((match) => match[1]);
  const messageId = starts[0];
  requireThat(starts.length === 1
    && [...allLogs.matchAll(/(?:yorozu: |\[yorozu\] )run started (\S+)/g)].filter((match) => match[1] === messageId).length === 1,
    "Expected exactly one host run for the sent message");
  const turns = history.flatMap(({ sessionKey, messages }) => messages.flatMap((row, index) => {
    if (row.role !== "user" || row.__openclaw?.transport?.messageId !== messageId) return [];
    const reply = messages.slice(index + 1).find(({ role }) => role === "user" || role === "assistant");
    return [{ sessionKey, row, reply }];
  }));
  requireThat(turns.length === 1 && hasText(turns[0].row.content, text)
    && turns[0].reply?.role === "assistant" && hasText(turns[0].reply.content, fixedReply),
    "Expected one user row and the fixed reply in the Yorozu transcript");
  return { messageId, sessionKey: turns[0].sessionKey };
}

async function pairCode() {
  assertGateway();
  const output = await openclaw("yorozu", "pair");
  const link = output.match(/\bopen:\s+(yorozu:\/\/pair\?\S+)/)?.[1];
  const fingerprint = output.match(/Host fingerprint: ([\dA-F]{4}(?: [\dA-F]{4}){3})/)?.[1];
  requireThat(link && fingerprint && !output.includes("this code pairs only over the direct path"), "Missing relay pairing link or fingerprint");
  const payload = new URL(link);
  requireThat(payload.searchParams.get("relay") === relayURL(), "Pairing link does not point to this run's relay");
  return { link, fingerprint };
}

async function drive([action, ...args]: string[]) {
  const subaction = args[0];
  const dropAgentReaction = action === "turn" && subaction === reactionBothWays && args.length === 2 && args[1] === "--drop-agent-reaction";
  if (action === "turn" && args.includes("--drop-agent-reaction")) {
    requireThat(dropAgentReaction, "Usage: drive turn " + reactionBothWays + " --drop-agent-reaction");
  }
  const dropReplyAttachment = action === "turn" && subaction === replyWithAttachment &&
    args.length === 2 && args[1] === "--drop-reply-attachment";
  if (args.includes("--drop-reply-attachment")) {
    requireThat(dropReplyAttachment, "Usage: drive turn " + replyWithAttachment + " --drop-reply-attachment");
  }
  if (action === "owner" || action === "auth") {
    requireThat((process.env.OPENCLAW_STATE_DIR ?? state) === state,
      "Sign-in drive requires the isolated verification state directory");
  }
  loadRun();
  requireThat(existsSync(file("ready.json")), "Run is not ready");
  let { udid } = await bootedDevice();
  const name = action === "relay" || action === "gateway" ? action + "-" + subaction : action;
  requireThat(!fake || fakeActions.has(action), "drive " + action + " needs the isolated gateway; a fake-host run cannot do it");
  const feature = process.env.YOROZU_VERIFY_FEATURE ?? ({
    "pair-paste-code": "pair-a-device", "resend-after-reconnect": "resend-after-reconnect", "offline-banner": "offline-banner",
    pair: "pair-a-device", "pair-code": "pair-a-device", devices: "pair-a-device", "fresh-device": "pair-a-device",
    send: subaction === "--queued" ? "resend-after-reconnect" : "send-and-reply", turn: "send-and-reply",
    relay: "offline-banner", background: "offline-banner", foreground: "offline-banner",
    "fast-flips": "offline-banner", gateway: "resend-after-reconnect",
    owner: "sign-in", auth: "sign-in", "clipboard-matches": "sign-in",
  } as Record<string, string>)[action] ?? "conversations";
  requireThat(features.has(feature), "Unknown YOROZU_VERIFY_FEATURE");
  requireThat(/^[a-z-]+$/.test(name), "Unknown drive action");
  const evidence = file("evidence/" + feature);
  mkdirSync(evidence, { recursive: true });
  const index = readdirSync(evidence).filter((name) => /^\d+-.*-action\.json$/.test(name)).length + 1;
  const prefix = String(index).padStart(2, "0") + "-" + name;
  const hostLog = fake ? "host.log" : "gateway.log";
  const gatewayOffset = readLog(hostLog).length;
  const gatewayExcerpt = () => readLog(hostLog).subarray(gatewayOffset).toString();
  const actionFile = join(evidence, prefix + "-action.json");
  const details: Record<string, unknown> = { action, args, feature, udid };
  let steps: Step[] = [{ action: "observe" }];
  let openURL: string | undefined;
  let handout = {};

  try {
    switch (action) {
      case "pair-paste-code":
      case "pair":
      case "pair-code": {
        requireThat(args.length === 0, "Usage: drive " + action);
        requireThat(action !== "pair-paste-code" || fake, "Paste recipe needs the fake host");
        const code = fake ? await hostPairCode() : await pairCode();
        const saved = { ...code, link: "[pairing link redacted]" };
        save(join(evidence, prefix + "-code.json"), saved);
        if (action === "pair-paste-code") {
          checked(await running("xcrun", ["simctl", "pbcopy", udid], { input: code.link, timeout: limits.simctl }), "simctl pbcopy");
          steps = [{ action, target: loopback, text: code.fingerprint }];
        } else if (action === "pair") {
          openURL = code.link;
          steps = [{ action, target: loopback, text: code.fingerprint }];
        } else {
          Object.assign(details, saved);
          handout = code;
        }
        break;
      }
      case "devices":
        requireThat(args.length === 0, "Usage: drive devices");
        assertGateway();
        details.devices = await openclaw("yorozu", "devices");
        break;
      case "fresh-device":
        requireThat(args.length === 0, "Usage: drive fresh-device");
        await deleteSimulators();
        rmSync(file("simulator.json"), { force: true });
        udid = await prepareSimulator();
        await bootSimulator(udid);
        await sim("install", udid, appPath());
        await launch(udid);
        details.udid = udid;
        steps = [{ action: "ready" }];
        break;
      case "relaunch":
        requireThat(args.length === 0, "Usage: drive relaunch");
        await sim("terminate", udid, bundle);
        await launch(udid);
        steps = [{ action: "wait", target: "conversations.new", seconds: 30 }];
        break;
      case "send": {
        const queued = subaction === "--queued";
        requireThat(args.length === (queued ? 2 : 1) && args.at(-1)?.trim(), "Usage: drive send [--queued] <text>");
        if (queued) requireThat(!ownsPort(serviceRecord("relay"), json<Endpoint>(file("relay.json")).port), "Stop the relay before queueing a message");
        const text = args.at(-1)!;
        steps = [{ action: queued ? "queue" : "send", text, target: fixedReply }];
        break;
      }
      case "offline-banner":
      case "conversations":
      case "resend-after-reconnect": {
        requireThat(fake && !args.length, "Recipe requires the fake host and no arguments");
        const target = "http://" + loopback + ":" + hostEndpoint().control;
        if (action === "conversations") await hostCall("/turn", { trace: "plain-turn-host-stop" });
        if (action === "resend-after-reconnect") await hostCall("/resend");
        const text = action === "conversations" ? "Verify archive search " + index : undefined;
        steps = [{ action, target, text: action === "resend-after-reconnect" ? fixedReply : text, index }];
        break;
      }
      case "turn": {
        const dropRenameConfirmation = subaction === renameArchive && args[1] === "--drop-rename-confirmation";
        requireThat(fake && (args.length <= 1 || (args.length === 2 && dropRenameConfirmation) || dropAgentReaction || dropReplyAttachment),
          "Usage: drive turn [trace id] in a fake-host run. Use --drop-rename-confirmation with " + renameArchive +
          ", --drop-agent-reaction with " + reactionBothWays + " or --drop-reply-attachment with " + replyWithAttachment);
        const trace = subaction ?? defaultTrace;
        if (subaction) {
          const fixture = readTrace(trace);
          const { title, retiredTitle, restoredUpload } = await hostCall<{
            title: string; retiredTitle?: string; restoredUpload?: { previousTitle: string; title: string };
          }>("/replay", {
            trace, dropReply: ci && trace === process.env.VERIFY_YOROZU_DROP_REPLY, dropRenameConfirmation, dropAgentReaction, dropReplyAttachment,
          });
          const target = "http://" + loopback + ":" + hostEndpoint().control;
          details.trace = trace;
          steps = replaySteps(fixture, title, target, dropReplyAttachment);
          const upload = steps.find(step => step.action === "trace-upload");
          if (upload) {
            const container = await sim("get_app_container", udid, bundle, "data");
            requireThat(isAbsolute(container) && container.includes("/" + udid + "/") && upload.fileName === "report.txt",
              "Expected the owned simulator's app container and synthetic report");
            const folder = mkdtempSync(join(container, "tmp", "yorozu-upload-"));
            upload.target = join(folder, upload.fileName);
            writeFileSync(upload.target, reportBytes, { flag: "wx", mode: 0o600 });
          }
          if (retiredTitle !== undefined) steps.unshift({ action: "trace-retired", target: retiredTitle });
          if (restoredUpload) steps.unshift(
            { action: "trace-retired", target: restoredUpload.previousTitle },
            { action: "trace-conversation", text: restoredUpload.title, archived: false },
          );
          break;
        }
        const plan = turnPlan(trace);
        requireThat(plan.holdSeconds <= 60, "Trace " + trace + " stays quiet longer than one drive can watch");
        await hostCall("/turn", { trace });
        Object.assign(details, { trace, text: plan.text, reply: plan.reply, holdSeconds: plan.holdSeconds });
        steps = [{ action: "turn", text: plan.text, target: plan.reply, seconds: plan.holdSeconds }];
        break;
      }
      case "tap":
      case "press":
        requireThat(args.length === 1 && subaction, "Usage: drive " + action + " <selector>");
        steps = [{ action, target: subaction }];
        break;
      case "type":
        requireThat(args.length === 2 && subaction && args[1], "Usage: drive type <selector> <text>");
        steps = [{ action, target: subaction, text: args[1] }];
        break;
      case "wait":
      case "absent": {
        const seconds = args[1] === undefined ? 15 : Number(args[1]);
        requireThat(args.length <= 2 && subaction && seconds > 0 && seconds <= 120,
          "Usage: drive " + action + " <selector> [seconds, up to 120]");
        steps = [{ action, target: subaction, seconds }];
        break;
      }
      case "background":
      case "foreground":
      case "fast-flips":
        requireThat(args.length === 0, "Usage: drive " + action);
        steps = [{ action }];
        break;
      case "relay":
        requireThat(args.length === 1 && ["down", "up"].includes(subaction), "Usage: drive relay down|up");
        if (subaction === "down") {
          await stop("relay");
        } else {
          const start = readLog("relay.log").length;
          await startEndpoint("relay", json<Endpoint>(file("relay.json")).port);
          save(file("registration.json"), { gatewayOffset, relayOffset: start });
          await waitForGateway();
        }
        break;
      case "gateway":
        requireThat(args.length === 1 && subaction === "restart", "Usage: drive gateway restart");
        await stop("gateway");
        await startGateway();
        break;
      case "owner":
        requireThat(args.length === 1 && ["on", "off"].includes(subaction), "Usage: drive owner on|off");
        await setSignInOwner(subaction === "on");
        break;
      case "auth":
        requireThat(args.length === 1 && ["broken-openai", "clear"].includes(subaction), "Usage: drive auth broken-openai|clear");
        await setSignInAuth(subaction === "broken-openai");
        break;
      case "clipboard-matches":
        requireThat(args.length === 1 && subaction, "Usage: drive clipboard-matches <accessibility id>");
        steps = [{ action: "clipboard-code", target: subaction }];
        break;
      case "screenshot":
        requireThat(args.length === 1 && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(subaction), "Usage: drive screenshot <name>");
        details.screenshot = file("evidence/" + subaction + ".png");
        await sim("io", udid, "screenshot", String(details.screenshot));
        copyFileSync(String(details.screenshot), join(evidence, prefix + "-" + subaction + ".png"));
        break;
      default:
        throw new Error("Unknown drive action " + action);
    }

    const ui = await runUI(udid, steps, evidence, prefix, openURL);
    details.screenshots = ui.screenshots.map(({ exportedFileName }) => exportedFileName);
    if (action === "clipboard-matches") {
      requireThat(ui.clipboardCode && /^[A-Z0-9][A-Z0-9-]{3,15}$/.test(ui.clipboardCode), "Expected a sign-in code on screen");
      const paste = await simctl(["pbpaste", udid]);
      requireThat(paste.status === 0, "Could not read the simulator clipboard");
      const match = paste.stdout === ui.clipboardCode;
      save(actionFile, { ok: match, ...details });
      console.log(match ? "match" : "mismatch");
      if (!match) process.exitCode = 1;
      return;
    }
    if (fake) {
      const events = () => hostEvents(gatewayExcerpt());
      if (action === "pair" || action === "pair-paste-code") {
        await until(() => events().some(({ ev, line }) => ev === "hub" && String(line).includes("peer_info received")),
          "Fake host did not open the paired session");
        requireThat(events().some(({ ev, line }) => ev === "hub" && String(line).includes("session open over relay (1 device)")),
          "Expected exactly one device on the fake host");
      }
      if (action === "offline-banner") {
        const log = events();
        const down = log.findIndex(event => event.ev === "relay-down");
        const up = log.findIndex(event => event.ev === "relay-up");
        requireThat(down >= 0 && up > down && log[down].port === log[up].port &&
          log.slice(up + 1).some(event => event.ev === "hub" && String(event.line).includes("peer_info received")),
          "Expected a new paired session after restoring the relay on its original port");
      }
      if (action === "conversations") {
        const row = await hostCall<{ convId?: string; title?: string; archived?: boolean }>("/conversation", { text: steps[0].text });
        requireThat(row.convId && row.title === "Archived verification " + index && row.archived, "Missing renamed and archived host conversation");
        const log = events();
        const archive = log.findIndex(event => event.ev === "archive" && event.convId === row.convId);
        const reopened = log.findIndex((event, i) => i > archive && event.ev === "hub" && String(event.line).includes("peer_info received"));
        requireThat(archive >= 0 && reopened > archive && log.slice(reopened + 1).some(event =>
          event.ev === "archived-list" && event.convId === row.convId && event.title === row.title),
          "Simulator did not fetch the archived conversation from the host");
        details.conversation = row;
      }
      if (action === "resend-after-reconnect") {
        const receipts = events().filter(row => row.ev === "receipt");
        const messages = events().filter(row => row.ev === "message");
        requireThat(messages.length === 1 && messages[0].text === "Verify resend" && receipts.length === 2 && receipts.every(row => row.messageId === messages[0].messageId)
          && events().filter(row => row.ev === "resend-reply" && row.sessions === 1).length === 1,
          "Expected one execution, two receipts for the same message and one delivered reply");
      }
      if (action === "turn" && subaction) {
        Object.assign(details, await hostCall("/finish"));
        if (ui.missingAttachment) throw new Error(ui.missingAttachment);
      } else if (action === "turn") {
        await until(() => events().some(({ ev }) => ev === "turn-done" || ev === "turn-failed"), "Fake host did not finish the trace");
        const messages = events().filter(({ ev }) => ev === "message");
        const wire = events().filter(({ ev }) => ev === "wire");
        requireThat(messages.length === 1 && messages[0].text === details.text && messages[0].trace === details.trace
          && events().some(({ ev }) => ev === "turn-done"), "Expected the fake host to take the message once and finish the trace");
        requireThat(wire.every(({ sessions }) => sessions === 1), "A host event did not reach exactly one session");
        const shots = ui.screenshots.map(({ exportedFileName }) => exportedFileName.replace(/^.*?-\d\d-/, ""));
        requireThat(["delivered.png", "typing.png", "reply.png", "typing-gone.png", "quiet.png"].every((name) => shots.includes(name)),
          "XCUITest did not capture every stage of the turn");
        Object.assign(details, {
          messageId: messages[0].messageId, convId: messages[0].convId,
          hostSent: wire.map(({ kind, active, status }) => [kind, active ?? status].filter((part) => part !== undefined).join(" ")),
        });
      }
      const result = { ok: true, evidence, ...details };
      save(actionFile, result);
      console.log(JSON.stringify(ci ? { ok: true, action } : result));
      return;
    }
    if (action === "pair") {
      let devices: { devices: unknown[] } = { devices: [] };
      await until(async () => {
        devices = await gatewayCall<typeof devices>("yorozu.devices.list");
        return devices.devices.length > 0;
      }, "Gateway did not record the paired device");
      save(join(evidence, prefix + "-devices.json"), devices);
      requireThat(devices.devices.length === 1, "Expected exactly one device on a fresh run");
      requireThat(/\[(?:yorozu)\] session open over relay/.test(gatewayExcerpt()) || gatewayExcerpt().includes("yorozu: session open over relay"), "Gateway did not log the paired relay session");
    }

    const history = await transcript();
    save(join(evidence, prefix + "-transcript.json"), history);
    save(join(evidence, "transcript.json"), history);
    if (action === "send" && subaction !== "--queued") {
      Object.assign(details, sendProof(subaction, history, gatewayExcerpt(), readLog("gateway.log").toString()));
    }
    const result = { ok: true, evidence, ...details };
    save(actionFile, result);
    console.log(JSON.stringify({ ...result, ...handout }));
  } catch (error) {
    save(actionFile, { ok: false, ...details, error: diagnostic(error) });
    throw error;
  } finally {
    const excerpt = gatewayExcerpt();
    writeFileSync(join(evidence, prefix + "-" + hostLog), excerpt);
    writeFileSync(join(evidence, hostLog), excerpt);
    if (!fake) writeFileSync(join(evidence, "relay.log"), readLog("relay.log"));
  }
}

async function down(want?: Owned) {
  if (!want && !existsSync(fakeOwner) && !existsSync(state)) {
    console.log("No active verification profile");
    return;
  }
  releasing = true;
  loadRun(want);
  const held = { id: current.id, fake };
  requireThat(current.starter.pid === process.pid || !alive(current.starter), "Wait for bin/up to finish before running bin/down");
  const failures: unknown[] = [];
  for (const name of ["gateway", "relay", "reply", "host"] as const) {
    try {
      await stop(name);
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await deleteSimulators();
  } catch (error) {
    failures.push(error);
  }
  console.log("Evidence: " + file("evidence"));
  if (failures.length) throw new Error(failures.map(diagnostic).join("\n"));
  await locked(() => {
    if (ownerOf(held.fake)?.id !== held.id) {
      console.log("Run " + held.id + " was already released. Nothing removed.");
      return;
    }
    loadRun(held);
    rmSync(fake ? fakeOwner : state, { recursive: true });
  });
}

function release() {
  return released ??= (async () => {
    if (!acquired) return;
    try {
      await down(acquired);
      console.error("Released run " + acquired.id + ". Logs: " + run);
    } catch (error) {
      console.error("Cleanup of run " + acquired.id + " failed: " + diagnostic(error));
      process.exitCode = 1;
    }
  })();
}

if (import.meta.main) {
  process.umask(0o077);
  const [action, ...args] = process.argv.slice(2);
  let finishOutputWait: (() => void) | undefined;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      interrupt ??= signal;
      finishOutputWait?.();
      if (!releasing) for (const halt of halts) halt();
    });
  }
  try {
    readLimits();
    ci = action === "ci";
    if (ci) {
      ciInstallTimeout = seconds("VERIFY_YOROZU_CI_INSTALL_TIMEOUT_S", 600);
      workDeadline = Date.now() + (seconds("VERIFY_YOROZU_CI_WORK_TIMEOUT_S", 3600) ?? Infinity);
      workflowSHA(process.env);
    }
    switch (action) {
      case "up":
      case "ci":
        fake = action === "ci" || args[0] === "--fake-host";
        if (args[0] === "--fake-host") args.shift();
        let allTraces = ci && args[0] === "--all-traces";
        if (allTraces) args.shift();
        if (args[0] === "--simulator-prefix") simulatorPrefix = args.splice(0, 2)[1] ?? "";
        if (ci && !allTraces && args[0] === "--all-traces") {
          args.shift();
          allTraces = true;
        }
        requireThat(!args.length && /^[a-z][a-z0-9-]*$/.test(simulatorPrefix),
          "Usage: bin/up [--fake-host] [--simulator-prefix <lowercase letters, digits, hyphens>], or bin/ci [--all-traces] [--simulator-prefix <prefix>]");
        const traces = allTraces ? traceIds() : undefined;
        if (traces) {
          console.log(`Skipped ${traces.skipped.length} v2 trace${traces.skipped.length === 1 ? "" : "s"} (https://github.com/izyuumi/yorozu/issues/955): ${traces.skipped.join(", ")}`);
          console.log("Skipping fast-flips: XCUITest transition latency over 1s");
        }
        if (process.env.VERIFY_YOROZU_DROP_REPLY !== undefined) {
          const trace = process.env.VERIFY_YOROZU_DROP_REPLY;
          requireThat(traces?.runnable.includes(trace) && trace !== replyWithAttachment && trace !== attachmentMissing &&
            readTrace(trace).steps.some(step => step.event?.kind === "reply"),
            "VERIFY_YOROZU_DROP_REPLY requires ci --all-traces and a trace with a wire reply");
        }
        createRoot();
        await up();
        if (action === "ci") {
          await checkpoint();
          await doctor();
          requireThat(!process.exitCode, "bin/doctor failed");
          await checkpoint();
          if (traces) {
            await drive(["pair-paste-code"]);
            for (const trace of traces.runnable) {
              console.log("drive turn " + trace);
              await drive(["turn", trace]);
            }
            for (const recipe of ["offline-banner", "resend-after-reconnect", "conversations"]) await drive([recipe]);
          } else {
            await drive(["pair"]);
            await drive(["turn"]);
          }
        }
        break;
      case "doctor":
        requireThat(!args.length, "Usage: bin/doctor");
        await doctor();
        break;
      case "drive":
        await drive(args);
        break;
      case "down": {
        requireThat(!args.length || (args.length === 1 && /^run-[a-zA-Z0-9]{6}$/.test(args[0])), "Usage: bin/down [run id]");
        const mode = args.length ? [true, false].find((fakeRun) => ownerOf(fakeRun)?.id === args[0]) : undefined;
        if (args.length && mode === undefined) {
          console.log("Run " + args[0] + " is not this worktree's active run. Nothing stopped.");
          break;
        }
        await down(mode === undefined ? undefined : { id: args[0], fake: mode });
        break;
      }
      default:
        throw new Error("Use bin/up, bin/ci, bin/doctor, bin/drive or bin/down");
    }
    await checkpoint();
  } catch (error) {
    if (action === "drive" && args[0] !== "clipboard-matches") console.log(JSON.stringify({ ok: false, error: String(error) }));
    else console.error(diagnostic(error));
    process.exitCode = (action === "ci" && (error as { status?: number }).status) || 1;
  }
  if (action === "ci" || (action === "up" && process.exitCode)) await release();
  if (action === "up" && !interrupt && process.stdout.writableLength > 0) {
    await new Promise<void>((resolve) => {
      finishOutputWait = resolve;
      process.stdout.write("", () => resolve());
    });
    finishOutputWait = undefined;
  }
  await pendingSignals();
  if (interrupt) {
    await release();
    process.exit(128 + constants.signals[interrupt]);
  }
}
