import assert from "node:assert/strict";
import { test } from "node:test";
import { createLedger, type RunRecord, type Store } from "../../../../plugins/openclaw-yorozu/src/ledger.ts";

const convId = "11111111-1111-4111-8111-111111111111";
const m = { convId, messageId: "22222222-2222-4222-8222-222222222222", text: "hi" };

const slowStore: Store<RunRecord> = {
  register: () => new Promise<void>(() => {}),
  lookup: async () => undefined,
  delete: async () => false,
  entries: async () => [],
};

test("RunLedger counterexample: slow store + restart + resend runs the message twice", { timeout: 2000 }, async (t) => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const deps = { runs: () => slowStore, log: { info() {}, warn() {} }, inTranscript: () => "missing" as const, handDeadlineMs: 5 };
  let agentRuns = 0;

  const boot1 = createLedger({ ...deps, now: () => 1, bootId: "A" });
  assert.equal(await boot1.load(), "loaded");
  assert.equal(await boot1.claim(m), "fresh");
  await boot1.handing(m.messageId, convId);
  agentRuns++;
  boot1.runStarted(m.messageId, 1, false);

  const boot2 = createLedger({ ...deps, now: () => 2, bootId: "B" });
  assert.equal(await boot2.load(), "loaded");
  await boot2.sweep(async () => assert.fail("empty store unexpectedly requeued a message"));
  const second = await boot2.claim(m);
  if (second === "fresh") agentRuns++;
  assert.equal(agentRuns, 1, `resend after restart was claimed "${second}"`);
});
