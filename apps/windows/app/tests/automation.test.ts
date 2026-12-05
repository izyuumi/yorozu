import assert from "node:assert/strict";
import test from "node:test";
import { MESSAGE_LIMIT, automationMessage, outgoing, runCaption, startAutomationChat, submitDraft, subscribeDraft, updateDraft, type Draft } from "../src/screens/automation.ts";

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
  const text = draft.draft;
  const sent: string[] = [];
  await submitDraft(draft, async message => { sent.push(message); });
  assert.deepEqual(sent, [automationMessage(text, job)]);
  assert.equal(sent[0].length, MESSAGE_LIMIT);
  assert.equal(draft.draft, "");
  assert.equal(draft.automation, undefined);
});

test("one unit over sends nothing and keeps the draft and job", () => {
  const draft: Draft = { draft: "a".repeat(MESSAGE_LIMIT - prefix + 1), automation: job };
  const before = { ...draft };
  let sends = 0;
  assert.equal(submitDraft(draft, async () => { sends++; }), undefined);
  assert.equal(sends, 0);
  assert.deepEqual(draft, before);
});

test("a chat reopened during a slow send drops the sent job chip and sends what it shows", async () => {
  const memory: Draft = { draft: "first", automation: job };
  const sent: string[] = [];
  let finish!: () => void;
  const task = submitDraft(memory, message => { sent.push(message); return new Promise<void>(resolve => { finish = resolve; }); });
  const leave = subscribeDraft(memory, () => {});
  leave();
  const view = { draft: memory.draft, automation: memory.automation };
  subscribeDraft(memory, () => { view.draft = memory.draft; view.automation = memory.automation; });
  assert.equal(view.automation, job);
  finish();
  await task;
  assert.equal(view.automation, undefined);
  assert.equal(view.draft, "");
  updateDraft(memory, { draft: "second" });
  assert.equal(view.draft, "second");
  await submitDraft(memory, async message => { sent.push(message); });
  assert.deepEqual(sent, [automationMessage("first", job), automationMessage("second", view.automation)]);
  assert.equal(sent[1], "second");
});

test("a job attached while the send is pending stays attached", async () => {
  const other = { ...job, id: "55555555-5555-4555-8555-555555555555" };
  const memory: Draft = { draft: "first", automation: job };
  let finish!: () => void;
  const task = submitDraft(memory, () => new Promise<void>(resolve => { finish = resolve; }));
  updateDraft(memory, { automation: other });
  finish();
  await task;
  assert.equal(memory.automation, other);
  assert.equal(memory.draft, "");
});

test("the next-run caption follows the clock with the same snapshot", () => {
  const start = Date.UTC(2026, 0, 1, 8, 0, 0);
  const scheduled = { ...job, nextRunAt: start + 60_000 };
  const before = runCaption(scheduled, start);
  const after = runCaption(scheduled, start + 120_000);
  assert.equal(before, `Next run ${new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(1, "minute")}`);
  assert.equal(after, `Next run ${new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-1, "minute")}`);
  assert.notEqual(before, after);
  assert.equal(runCaption({ ...scheduled, enabled: false }, start), "Disabled");
  assert.equal(runCaption(job, start), undefined);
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
