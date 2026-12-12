import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const { RUNNER_TEMP, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT, VERIFY_DRIVE_ROOT, DRIVE_ID } = process.env;
assert(RUNNER_TEMP && GITHUB_OUTPUT && /^\d+$/.test(GITHUB_RUN_ID ?? "") && /^\d+$/.test(GITHUB_RUN_ATTEMPT ?? ""), "Missing attempt identity");
const name = "verify-ios-" + GITHUB_RUN_ID + "-" + GITHUB_RUN_ATTEMPT;
assert.equal(VERIFY_DRIVE_ROOT, join(RUNNER_TEMP, name), "Unexpected drive root");
const root = join(realpathSync(RUNNER_TEMP), name);
const destination = join(root, "artifact");
const uid = process.getuid?.();

function directory(path: string, optional = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return false;
  assert(stat?.isDirectory() && stat.uid === uid && realpathSync(path) === path, "Unsafe evidence directory");
  return true;
}

function collect(path: string, relative: string, optional = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return;
  assert(stat?.isFile() && stat.uid === uid && stat.nlink === 1, "Missing or unsafe evidence file");
  const target = join(destination, relative);
  mkdirSync(dirname(target), { recursive: true });
  if (relative.endsWith(".png")) copyFileSync(path, target);
  else {
    const lines = readFileSync(path, "utf8").split("\n");
    const privateLine = /yorozu:(?:\/|\\\/){2}pair\?|yorozu\.yumi\.to(?:\/|\\\/)pair#|(?:secret|token|password|api[_-]?key|authorization)["']?\s*[:=]\s*\S|^\s*export\s+/i;
    if (relative.endsWith(".json") && lines.some(line => privateLine.test(line))) return;
    const safe = lines.map(line => privateLine.test(line) ? "[private diagnostic omitted]" : line);
    writeFileSync(target, safe.join("\n"));
  }
}

directory(root);
assert.equal(lstatSync(root).mode & 0o077, 0, "Attempt directory must be private");
mkdirSync(destination, { mode: 0o700 });
collect(join(root, "drive.log"), "drive.log");
if (DRIVE_ID) {
  assert(/^run-[A-Za-z0-9]{6}$/.test(DRIVE_ID), "Invalid drive run ID");
  const base = join(root, "yorozu-verify");
  const run = join(base, DRIVE_ID);
  directory(base);
  directory(run);
  for (const log of ["build.log", "runner.log"]) collect(join(run, log), log, true);
  const evidence = join(run, "evidence");
  function collectEvidence(folder: string, relative: string) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      assert(!entry.isSymbolicLink(), "Symbolic link in evidence");
      const path = join(folder, entry.name);
      const output = join(relative, entry.name);
      if (entry.isDirectory() && relative === "evidence" && ["pair-a-device", "send-and-reply", "offline-banner", "resend-after-reconnect", "conversations"].includes(entry.name)) {
        directory(path);
        collectEvidence(path, output);
      } else if (/^(ui\.json|host\.log|(?:ready|\d+-(?:pair|turn|pair-paste-code|offline-banner|resend-after-reconnect|conversations))-(?:ui\.json|action\.json|code\.json|host\.log|\d+-(?:screen|pairing-prompt|delivered|typing|reply|typing-gone|quiet)\.png))$/.test(entry.name)) {
        collect(path, output);
      }
    }
  }
  if (directory(evidence, true)) collectEvidence(evidence, "evidence");
}
appendFileSync(GITHUB_OUTPUT, "path=" + destination + "\n");
