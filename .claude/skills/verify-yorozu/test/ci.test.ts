import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { collectDriveEvidence, head } from "../bin/verify.ts";
import { readTrace, replaySteps } from "../bin/replay.ts";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "verify-ci-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("workflow SHA bypasses git, rejects invalid input and local git observes HEAD changes", t => {
  const dir = temp(t);
  const previous = process.env.PATH;
  t.after(() => { process.env.PATH = previous; });
  process.env.PATH = dir;
  const sha = "a".repeat(40);
  for (const env of [{ GITHUB_SHA: sha }, { VERIFY_SHA: sha }, { GITHUB_SHA: sha, VERIFY_SHA: sha.toUpperCase() }]) {
    assert.equal(head(env), sha);
  }
  for (const bad of ["", "abc1234", sha + "\n", "g".repeat(40)]) {
    assert.throws(() => head({ GITHUB_SHA: bad }), /full 40-digit/);
    assert.throws(() => head({ VERIFY_SHA: bad, GITHUB_SHA: sha }), /full 40-digit/);
  }
  assert.throws(() => head({ GITHUB_SHA: sha, VERIFY_SHA: "b".repeat(40) }), /disagree/);
  const { VERIFY_SHA, GITHUB_SHA } = process.env;
  t.after(() => {
    for (const [name, value] of Object.entries({ VERIFY_SHA, GITHUB_SHA })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.VERIFY_SHA = process.env.GITHUB_SHA = "invalid";
  for (const revision of [sha, "b".repeat(40), "malformed"]) {
    writeFileSync(join(dir, "git"), '#!/bin/sh\n[ "$*" = "rev-parse HEAD" ] || exit 1\necho ' + revision + "\n", { mode: 0o700 });
    if (revision === "malformed") assert.throws(() => head({}), /git HEAD must be/);
    else assert.equal(head(), revision);
  }
});

test("fallback command reports its limit, measured delay and exit status", t => {
  const dir = temp(t);
  writeFileSync(join(dir, "git"), "#!/bin/sh\n/bin/sleep 0.25\nexit 42\n", { mode: 0o700 });
  const module = new URL("../bin/verify.ts", import.meta.url).href;
  const script = 'import { head, readLimits } from ' + JSON.stringify(module) + '; readLimits(); head({});';
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", timeout: 5000, env: { PATH: dir, VERIFY_YOROZU_COMMAND_TIMEOUT_S: "2" },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /git rev-parse HEAD \(2 s\)/);
  const elapsed = /finished git rev-parse HEAD elapsed=(\d+)ms status=42/.exec(result.stderr);
  assert.ok(elapsed && Number(elapsed[1]) >= 240, result.stderr);
  writeFileSync(join(dir, "git"), "#!/bin/sh\nexec /bin/sleep 20\n");
  const stalled = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", timeout: 5000, env: { PATH: dir, VERIFY_YOROZU_COMMAND_TIMEOUT_S: "1" },
  });
  assert.equal(stalled.status, 1, stalled.stderr);
  assert.match(stalled.stderr, /git rev-parse HEAD \(1 s\)\nfinished git rev-parse HEAD elapsed=\d+ms status=ETIMEDOUT/);
});

function attempt(t: TestContext) {
  const tmp = temp(t);
  const root = join(tmp, "verify-ios-17-2");
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(root, "drive.log"), "finished ps elapsed=17ms status=0\n");
  const run = join(root, "yorozu-verify/run-ABC123");
  const output = join(tmp, "outputs");
  const collect = (id?: string, options: string[] = []) => spawnSync(process.execPath, [...options, join(import.meta.dirname, "../bin/ci-evidence.ts")], {
    encoding: "utf8", timeout: 5000,
    env: { RUNNER_TEMP: tmp, GITHUB_RUN_ID: "17", GITHUB_RUN_ATTEMPT: "2", GITHUB_OUTPUT: output, VERIFY_DRIVE_ROOT: root, DRIVE_ID: id },
  });
  return { root, run, output, collect };
}

test("successful CI evidence includes timing, xcode output and attachments, excluding private run data", t => {
  const { root, run, output, collect } = attempt(t);
  const evidence = join(run, "evidence/pair-a-device");
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(run, "build.log"), "compiler output\n");
  writeFileSync(join(run, "runner.log"), "runner output\nyorozu://pair?secret=private\n");
  writeFileSync(join(run, "host.json"), "private");
  writeFileSync(join(evidence, "clipboard-code.txt"), "private");
  writeFileSync(join(evidence, "01-pair-01-screen.png"), "screenshot");
  const failure = "evidence/send-and-reply/09-turn-01-screen.png";
  const outage = "evidence/offline-banner/01-offline-banner-action.json";
  for (const [path, data] of [[failure, "missing reply"], [outage, '{"ok":true}']]) {
    mkdirSync(join(run, path, ".."), { recursive: true });
    writeFileSync(join(run, path), data);
  }
  const result = collect("run-ABC123");
  assert.equal(result.status, 0, result.stderr);
  const dest = join(root, "artifact");
  assert.equal(readFileSync(output, "utf8").trim(), "path=" + realpathSync(dest));
  assert.equal(readFileSync(join(dest, failure), "utf8"), "missing reply");
  assert.equal(JSON.parse(readFileSync(join(dest, outage), "utf8")).ok, true);
  assert.deepEqual(readdirSync(dest).sort(), ["build.log", "drive.log", "evidence", "runner.log"]);
  assert.match(readFileSync(join(dest, "drive.log"), "utf8"), /elapsed=17ms/);
  assert.equal(readFileSync(join(dest, "build.log"), "utf8"), "compiler output\n");
  assert.equal(readFileSync(join(dest, "runner.log"), "utf8"), "runner output\n[private diagnostic omitted]\n");
  assert.deepEqual(readdirSync(join(dest, "evidence/pair-a-device")), ["01-pair-01-screen.png"]);
});

test("a registered run whose evidence directory disappeared still publishes all available logs", t => {
  const { root, run, collect, output } = attempt(t);
  const evidence = join(run, "evidence");
  mkdirSync(evidence, { recursive: true });
  rmSync(evidence, { recursive: true });
  writeFileSync(join(run, "build.log"), "partial build");
  writeFileSync(join(run, "runner.log"), "partial test");
  const result = collect("run-ABC123");
  assert.equal(result.status, 0, result.stderr);
  const dest = join(root, "artifact");
  assert.equal(readFileSync(output, "utf8").trim(), "path=" + realpathSync(dest));
  assert.deepEqual(readdirSync(dest).sort(), ["build.log", "drive.log", "runner.log"]);
  for (const log of ["build.log", "runner.log"]) assert.deepEqual(readFileSync(join(dest, log)), readFileSync(join(run, log)));
});

test("early failure publishes drive.log without discovering another run", t => {
  const { root, run, collect, output } = attempt(t);
  mkdirSync(join(run, "evidence"), { recursive: true });
  const failed = spawnSync(process.execPath, [join(import.meta.dirname, "../bin/verify.ts"), "ci"], {
    encoding: "utf8", timeout: 5000, env: { TMPDIR: root, GITHUB_SHA: "invalid-checkout" },
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /GITHUB_SHA must be a full 40-digit/);
  writeFileSync(join(root, "drive.log"), failed.stdout + failed.stderr);
  const result = collect("");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(output));
  assert.deepEqual(readdirSync(join(root, "artifact")), ["drive.log"]);
  assert.equal(readFileSync(join(root, "artifact/drive.log"), "utf8"), failed.stderr);
});

test("artifact collection refuses substituted directories, linked files and a different attempt", t => {
  for (const kind of ["directory", "file", "dangling", "owner", "symlink", "hardlink", "attempt"]) {
    const { root, run, collect, output } = attempt(t);
    mkdirSync(join(run, "evidence"), { recursive: true });
    if (["directory", "file", "dangling"].includes(kind)) {
      rmSync(join(run, "evidence"), { recursive: true });
      if (kind === "file") writeFileSync(join(run, "evidence"), "");
      else symlinkSync(kind === "dangling" ? join(root, "absent") : root, join(run, "evidence"));
    }
    if (kind === "symlink") symlinkSync(join(root, "drive.log"), join(run, "build.log"));
    if (kind === "hardlink") linkSync(join(root, "drive.log"), join(run, "runner.log"));
    const options = [];
    if (kind === "owner") {
      const preload = join(root, "foreign-owner.mjs");
      writeFileSync(preload, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const lstat = fs.lstatSync;
fs.lstatSync = (path, options) => {
  const stat = lstat(path, options);
  if (path === ${JSON.stringify(realpathSync(join(run, "evidence")))}) stat.uid++;
  return stat;
};
syncBuiltinESMExports();
`);
      options.push("--import", preload);
    }
    const result = collect(kind === "attempt" ? "../verify-ios-17-1" : "run-ABC123", options);
    if (kind === "owner") assert.match(result.stderr, /Unsafe evidence directory/);
    assert.equal(result.status, 1);
    assert.ok(!existsSync(output));
  }
});

test("all-traces is CI-only and a negative run must name a trace carrying a reply", t => {
  const existing = temp(t);
  const invoke = (action: string, args: string[], trace?: string) => spawnSync(process.execPath,
    [join(import.meta.dirname, "../bin/verify.ts"), action, ...args], {
      encoding: "utf8", env: { ...process.env, VERIFY_YOROZU_ROOT: existing, VERIFY_YOROZU_DROP_REPLY: trace },
    });
  for (const args of [["--all-traces"], ["--simulator-prefix", "suite", "--all-traces"]]) {
    const result = invoke("ci", args, "final-reply-typing-stop-dropped");
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Skipped 1 v2 trace .*issues\/955\): delete-survives-stale-list-and-reply/);
    assert.match(result.stdout, /Skipping fast-flips: XCUITest transition latency over 1s/);
    assert.match(result.stderr, /root|EEXIST/i);
    assert.doesNotMatch(result.stderr, /Usage:/);
  }
  for (const trace of ["missing-trace", "attachment-missing", "overlapping-history-fills-earlier-gap", "rename-archive-round-trip", "reply-with-attachment"]) {
    assert.match(invoke("ci", ["--all-traces"], trace).stderr, /trace with a wire reply/);
  }
  assert.match(invoke("ci", [], "plain-turn-host-stop").stderr, /requires ci --all-traces/);
  assert.match(invoke("ci", ["--all-traces", "--all-traces"]).stderr, /Usage:/);
  assert.match(invoke("up", ["--all-traces"]).stderr, /Usage:/);
  assert.deepEqual(readdirSync(existing), []);
});

test("drop-reply-attachment accepts only the exact attachment turn syntax", () => {
  for (const args of [["turn"], ["turn", "attachment-missing"], ["turn", "reaction-both-ways"],
    ["turn", "reply-with-attachment", "--drop-agent-reaction"], ["tap"]]) {
    const result = spawnSync(process.execPath, [
      join(import.meta.dirname, "../bin/verify.ts"), "drive", ...args, "--drop-reply-attachment",
    ], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Usage: drive turn .* --drop-(reply-attachment|agent-reaction)/);
  }
});

function exportedDrive(t: TestContext) {
  const dir = temp(t);
  const evidence = join(dir, "evidence");
  mkdirSync(evidence);
  const manifest = (files: Record<string, string | Buffer>) => {
    for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify([{ attachments: Object.keys(files).map((name) => ({
      exportedFileName: name, suggestedHumanReadableName: name,
    })) }]));
  };
  return { dir, evidence, manifest };
}

test("fast-flips reports the failed check and keeps the original error without a message or screenshot", t => {
  const { dir, evidence, manifest } = exportedDrive(t);
  const failure = new Error("xcodebuild failed");
  const collect = () => collectDriveEvidence(dir, [{ action: "fast-flips" }], evidence, "01-fast-flips", failure);
  for (const detail of [
    "Two scene cycles took 1.000001 seconds, beyond the one-second window",
    "App did not enter the background (last state: runningForeground)",
    "Outage banner after two scene cycles",
  ]) {
    manifest({ "drive-failure.txt": detail, "screen.png": "synthetic", "ui.json": "{}" });
    assert.throws(collect, { message: detail });
  }
  assert.ok(existsSync(join(evidence, "01-fast-flips-01-screen.png")));
  assert.ok(existsSync(join(evidence, "01-fast-flips-ui.json")));
  manifest({ "screen.png": "synthetic" });
  assert.throws(collect, error => error === failure);
  manifest({ "drive-failure.txt": "Incomplete export" });
  assert.throws(collect, error => error === failure);
});

test("a missed typing check still fails and keeps the query interval and screenshot", t => {
  const { dir, evidence, manifest } = exportedDrive(t);
  const samples = [{ index: 29, expected: true, visible: false, earliestMs: 30200, latestMs: 30260 }];
  const failure = "Trace step 29 expected The agent is typing visible=true, saw false";
  manifest({ "typing-samples.json": JSON.stringify(samples), "drive-failure.txt": failure, "screen.png": "synthetic" });
  const steps = [{ action: "host-step", index: 5, typingAnchor: true }, { action: "trace-state", index: 29, typing: true }];
  assert.throws(() => collectDriveEvidence(dir, steps, evidence, "01-turn", new Error("xcodebuild failed")),
    { message: failure });
  assert.deepEqual(JSON.parse(readFileSync(join(evidence, "01-turn-typing-samples.json"), "utf8")), samples);
  assert.ok(existsSync(join(evidence, "01-turn-01-screen.png")));
});

test("session reopen requires a single in-window query even when typing is visible", t => {
  const { dir, evidence, manifest } = exportedDrive(t);
  const trace = readTrace("session-reopens-without-host-frames");
  const steps = replaySteps(trace, trace.id, "http://127.0.0.1");
  const observe = (earliestMs: number, latestMs: number, copies = 1, firstEnd = 28065) => {
    const first = { index: 27, expected: true, visible: true, earliestMs: 28032, latestMs: firstEnd };
    const last = { ...first, index: 29, earliestMs, latestMs };
    manifest({ "ui.json": "{}", "screen.png": "synthetic",
      "typing-samples.json": JSON.stringify([first, ...Array(copies).fill(last)]) });
    collectDriveEvidence(dir, steps, evidence, "01-turn");
  };
  observe(29000, 29038);
  assert.throws(() => observe(29000, 29038, 1, 29000), /step 27 requires visible typing within/);
  for (const [start, end] of [[28999, 29038], [29990, 30000], [30390.74, 30429.34]]) {
    assert.throws(() => observe(start, end), /step 29 requires visible typing within/);
  }
  for (const copies of [0, 2]) assert.throws(() => observe(29000, 29038, copies), /one typing observation at step 29/);
});

test("vanilla smoke keeps its five ordered screenshots and ignores attachment-only artifacts", t => {
  const { dir, evidence, manifest } = exportedDrive(t);
  const stages = ["delivered", "typing", "reply", "typing-gone", "quiet"];
  manifest({ "ui.json": '{"tree":"vanilla"}', "attachment-ui.json": "garbage", "attachment-screen.png": "garbage",
    "drive-failure.txt": "synthetic attachment failure", ...Object.fromEntries(stages.map(label => [label + ".png", label])) });
  const steps = [{ action: "turn" }];
  const result = collectDriveEvidence(dir, steps, evidence, "01-turn");
  assert.deepEqual(result.screenshots.map(item => item.exportedFileName), stages.map((stage, i) => `01-turn-0${i + 1}-${stage}.png`));
  assert.equal(result.missingAttachment, undefined);
  assert.equal(readFileSync(join(evidence, "ui.json"), "utf8"), '{"tree":"vanilla"}');
  assert.ok(!existsSync(join(evidence, "01-turn-attachment-ui.json")));
  const original = new Error("xcodebuild failed");
  assert.throws(() => collectDriveEvidence(dir, steps, evidence, "01-turn", original), error => error === original);
});

test("upload evidence retains separate warning and reply trees in order", t => {
  const { dir, evidence, manifest } = exportedDrive(t);
  const step = { action: "trace-state", fileLabel: "report.txt, 42 bytes" };
  manifest({ "ui.json": "{}", "upload-ui_1.json": '{"tree":"warning"}', "upload-ui_2.json": '{"tree":"reply"}',
    "screen_1.png": "draft", "screen_2.png": "warning", "screen_3.png": "reply", "screen_4.png": "final" });
  const result = collectDriveEvidence(dir, [step, step], evidence, "01-turn");
  assert.equal(result.screenshots.length, 4);
  assert.equal(readFileSync(join(evidence, "01-turn-1-upload-ui.json"), "utf8"), '{"tree":"warning"}');
  assert.equal(readFileSync(join(evidence, "01-turn-2-upload-ui.json"), "utf8"), '{"tree":"reply"}');
});

test("only exact missing-file evidence with one checkpoint tree and screenshot qualifies", t => {
  const { dir, evidence, manifest } = exportedDrive(t);
  const step = { action: "trace-attachment-state", fileName: "report.txt", dropReplyAttachment: true };
  const steps = [{ action: "host-step" }, step];
  const tree = { role: "scrollView", children: [{ role: "text", label: "See attached." }] };
  const proof = { tree, missing: "Missing attachment report.txt" };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8i8AAAAASUVORK5CYII=", "base64");
  const artifacts = { "ui.json": "{}", "attachment-ui.json": JSON.stringify(proof), "attachment-screen.png": png };
  const collect = (error?: Error) => collectDriveEvidence(dir, steps, evidence, "01-turn", error);
  manifest(artifacts);
  assert.equal(collect().missingAttachment, "Missing attachment report.txt");
  assert.ok(existsSync(join(evidence, "01-turn-attachment-ui.json")));
  assert.ok(existsSync(join(evidence, "01-turn-01-attachment-screen.png")));
  manifest({ ...artifacts, "drive-failure.txt": proof.missing });
  assert.throws(() => collect(), /reported a failure/);
  for (const error of [new Error("setup failed"), new Error("Missing reply See attached."), new Error("XCUITest failed")]) {
    assert.throws(() => collect(error), actual => actual === error);
  }
  for (const missing of [undefined, "Missing reply See attached.", "Missing attachment report.txt\n", "Missing attachment other.txt"]) {
    manifest({ ...artifacts, "attachment-ui.json": JSON.stringify({ tree, missing }) });
    assert.throws(() => collect(), /Invalid attachment checkpoint evidence/);
  }
  manifest({ "ui.json": "{}", "screen.png": png });
  assert.throws(() => collect(), /did not export one attachment/);
  manifest({ ...artifacts, "attachment-screen_duplicate.png": png });
  assert.throws(() => collect(), /did not export one attachment/);
  manifest({ ...artifacts, "attachment-screen.png": "bad PNG" });
  assert.throws(() => collect(), /Invalid attachment checkpoint screenshot/);
  manifest({ ...artifacts, "attachment-ui.json": '{"tree":{"role":"scrollView","children":[]}}' });
  assert.throws(() => collect(), /Invalid attachment checkpoint evidence/);
  manifest({ ...artifacts, "attachment-ui.json": JSON.stringify({ tree }) });
  assert.equal(collectDriveEvidence(dir, [{ ...step, dropReplyAttachment: false }], evidence, "02-turn").missingAttachment, undefined);
});

test("drop-agent-reaction is rejected on every other turn before loading a run", () => {
  for (const args of [[], ["plain-turn-host-stop"], ["rename-archive-round-trip"], ["reply-with-attachment"],
    ["reaction-both-ways", "--drop-rename-confirmation"]]) {
    const result = spawnSync(process.execPath, [
      join(import.meta.dirname, "../bin/verify.ts"), "drive", "turn", ...args, "--drop-agent-reaction",
    ], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Usage: drive turn reaction-both-ways --drop-agent-reaction/);
  }
});
