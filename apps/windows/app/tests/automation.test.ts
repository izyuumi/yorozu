import assert from "node:assert/strict";
import test from "node:test";
import { MESSAGE_LIMIT, automationMessage, outgoing, startAutomationChat, submitDraft, type Draft } from "../src/screens/automation.ts";

const job = {
  id: "11111111-1111-4111-8111-111111111111", name: "Morning brief", enabled: true, schedule: null, scheduleText: "0 8 * * *",
  nextRunAt: null, lastRunAt: null, lastStatus: null, lastError: null, convId: null,
};
const prefix = automationMessage("x", job).length - 1;

test("the limit counts the job reference", () => {
  const fits = "a".repeat(MESSAGE_LIMIT - prefix);
  assert.equal(outgoing(fits, job).message.length, MESSAGE_LIMIT);
  assert.equal(outgoing(fits, job).tooLong, false);
  assert.equal(outgoing(fits + "a", job).tooLong, true);
  assert.equal(outgoing("a".repeat(MESSAGE_LIMIT), job).tooLong, true);
  assert.equal(outgoing("a".repeat(MESSAGE_LIMIT)).tooLong, false);
  assert.equal(outgoing("a".repeat(MESSAGE_LIMIT + 1)).tooLong, true);
  assert.equal(outgoing("😀".repeat(MESSAGE_LIMIT / 2) + "a").tooLong, true);
});

test("a job alone is sendable, empty text alone is not", () => {
  assert.equal(outgoing("  ", job).empty, false);
  assert.equal(outgoing("  ").empty, true);
});

test("sends the exact checked message at the limit and clears", async () => {
  const draft: Draft = { draft: "a".repeat(MESSAGE_LIMIT - prefix), automation: job };
  const sent: string[] = [];
  const cleared: Draft[] = [];
  await submitDraft(draft, async message => { sent.push(message); }, value => cleared.push(value));
  assert.deepEqual(sent, [automationMessage(draft.draft, job)]);
  assert.equal(sent[0].length, MESSAGE_LIMIT);
  assert.equal(cleared.length, 1);
});

test("one unit over sends nothing and keeps the draft and job", () => {
  const draft: Draft = { draft: "a".repeat(MESSAGE_LIMIT - prefix + 1), automation: job };
  const before = { ...draft };
  let sends = 0;
  let clears = 0;
  assert.equal(submitDraft(draft, async () => { sends++; }, () => { clears++; }), undefined);
  assert.equal(sends, 0);
  assert.equal(clears, 0);
  assert.deepEqual(draft, before);
});

test("edit in chat binds the job to the new conversation only", async () => {
  const memories = new Map<string, Draft>([["22222222-2222-4222-8222-222222222222", { draft: "" }]]);
  const created: string[] = [];
  await startAutomationChat(memories, job, () => "33333333-3333-4333-8333-333333333333", async convId => { created.push(convId); });
  memories.set("44444444-4444-4444-8444-444444444444", { draft: "" });
  assert.deepEqual(created, ["33333333-3333-4333-8333-333333333333"]);
  assert.deepEqual([...memories].filter(([, m]) => m.automation).map(([id]) => id), ["33333333-3333-4333-8333-333333333333"]);
  assert.equal(memories.get("33333333-3333-4333-8333-333333333333")?.draft, "");
});
