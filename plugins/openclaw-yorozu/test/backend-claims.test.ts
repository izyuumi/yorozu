import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import "./genui-hooks.ts";
import { host, offerPrepareSkillCommands } from "./genui-host.js";
const { warnBackendClaims } = await import("../src/backends.ts");

const CLAIMED = "yorozu: /backend is claimed by skill:backend; with the Hermes backend off, /backend hermes won't reach the agent";

afterEach(() => {
  offerPrepareSkillCommands(true);
  host.skillCommands = undefined;
  host.skillCalls.length = 0;
  host.claimThrows = false;
});

async function claims(): Promise<string[]> {
  const lines: string[] = [];
  host.skillCommands = [{ skillName: "backend", name: "backend" }];
  await warnBackendClaims({} as never, { info: () => {}, warn: (line: string) => lines.push(line) } as never);
  return lines;
}

test("skill commands come from prepareSkillCommandsForAgents when the host has it", async () => {
  assert.deepEqual(await claims(), [CLAIMED]);
  assert.deepEqual(host.skillCalls, ["prepare"]);
});

test("skill commands come from listSkillCommandsForAgents on a host without prepareSkillCommandsForAgents", async () => {
  offerPrepareSkillCommands(false);
  assert.deepEqual(await claims(), [CLAIMED]);
  assert.deepEqual(host.skillCalls, ["list"]);
});

test("a failing prepareSkillCommandsForAgents is logged and does not throw", async () => {
  host.claimThrows = true;
  assert.deepEqual(await claims(), ["yorozu: /backend claim check skipped: CLAIM_DOWN"]);
  assert.deepEqual(host.skillCalls, ["prepare"]);
});
