import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { defaultTrace, turnPlan } from "../bin/services.ts";

import { readTrace, renameArchive, replay, replaySteps, traceIds } from "../bin/replay.ts";
import type { ConvPatch, Event } from "../../../../plugins/openclaw-yorozu/src/envelope.ts";

const traces = readdirSync(resolve(import.meta.dirname, "../../../../testdata/chat-turn"))
  .filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
const playable = traces.filter((id) => {
  try {
    turnPlan(id);
    return true;
  } catch {
    return false;
  }
});

test("the default turn is the dropped typing stop, watched for the trace's quiet period", () => {
  const plan = turnPlan(defaultTrace);
  assert.equal(plan.text, "Please check the report.");
  assert.equal(plan.reply, "The report looks complete.");
  assert.equal(plan.holdSeconds, 31);
  assert.ok(!plan.steps.some((step) => step.op === "wire" && step.event?.kind === "typing"
    && (step.event.data as { active?: boolean }).active === false));
});

test("the smoke driver rejects turns requiring another send, lifecycle steps or injected events", () => {
  assert.deepEqual(playable, [
    "final-reply-typing-stop-dropped",
    "interim-reply-more-tools-final-reply",
    "plain-turn-host-stop",
    "tool-done-and-stop-missing",
    "tool-done-missing-before-reply",
    "tool-turn-done-reply-stop",
  ]);
  assert.throws(() => turnPlan("../chat-turn/plain-turn-host-stop"), /Unknown trace/);
});

test("one run can drop its reply while a concurrent replay delivers its own", async () => {
  const trace = "plain-turn-host-stop";
  async function play(drop: boolean) {
    const wire: Event[] = [];
    const run = replay({} as Parameters<typeof replay>[0], readTrace(trace), events => {
      wire.push(...events);
      return 1;
    }, drop, {});
    const messageId = crypto.randomUUID();
    run.messages.push({ convId: run.convId, messageId, text: "Please check the report." });
    run.receipts.add(messageId);
    for (const i of readTrace(trace).steps.keys()) await run.step(i);
    run.finish();
    assert.ok(wire.some(e => e.kind === "delivered" && e.data.messageId === messageId));
    return wire.filter(e => e.kind === "reply").map(e => e.data.text);
  }
  const [normal, dropped] = await Promise.all([play(false), play(true)]);
  assert.deepEqual(normal, ["The report looks complete."]);
  assert.deepEqual(dropped, []);
});

test("20 v1 traces and rename/archive are runnable, with four named v2 skips", () => {
  const { runnable, skipped } = traceIds();
  assert.deepEqual(skipped, [
    "attachment-missing", "delete-survives-stale-list-and-reply", "reaction-both-ways",
    "reply-with-attachment",
  ]);
  assert.equal(runnable.length, 21);
  assert.deepEqual(runnable, traces.filter(id => !skipped.includes(id)).sort());
  for (const id of runnable) replaySteps(readTrace(id), id, "http://127.0.0.1");
  for (const id of skipped) assert.throws(() => readTrace(id), /Invalid trace/);
});

test("trace discovery rejects unknown versions, unlisted v2 and stale skips", t => {
  const dir = mkdtempSync(resolve(tmpdir(), "trace-list-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (id: string, version: number) => writeFileSync(resolve(dir, id + ".json"), JSON.stringify({ id, version }));
  for (const id of traceIds().skipped) write(id, 2);
  write(renameArchive, 2);
  write("new-trace", 3);
  assert.throws(() => traceIds(dir), /Unknown trace version 3 for new-trace/);
  write("new-trace", 2);
  assert.throws(() => traceIds(dir), /Unlisted v2 trace new-trace/);
  write("new-trace", 1);
  write("attachment-missing", 1);
  assert.throws(() => traceIds(dir), /Stale v2 skip attachment-missing/);
  rmSync(resolve(dir, "attachment-missing.json"));
  assert.throws(() => traceIds(dir), /Stale v2 skip attachment-missing/);
  write("attachment-missing", 2);
  write(renameArchive, 1);
  assert.throws(() => traceIds(dir), /Expected v2 trace rename-archive-round-trip/);
  rmSync(resolve(dir, renameArchive + ".json"));
  assert.throws(() => traceIds(dir), /Missing v2 trace rename-archive-round-trip/);
});

test("a terminal advance watches for typing from the reply through the end checkpoint", () => {
  const fixture = readTrace(defaultTrace);
  fixture.steps = fixture.steps.filter(step => step.op !== "expect");
  const terminalAdvance = () => replaySteps(fixture, fixture.id, "http://127.0.0.1").at(-2);
  assert.equal(terminalAdvance()?.seconds, 31);
  fixture.end.state.typing = true;
  assert.equal(terminalAdvance()?.seconds, undefined);
});

test("an unknown screen expectation fails closed", () => {
  const fixture = readTrace(defaultTrace);
  Object.assign(fixture.steps.find(step => step.op === "expect")!.state!, { newInvariant: true });
  assert.throws(() => replaySteps(fixture, defaultTrace, "http://127.0.0.1"), /Unsupported screen expectation/);
});

test("an error checkpoint expects the failure message and a separate retry button", () => {
  const fixture = readTrace("error-ends-turn");
  const state = replaySteps(fixture, fixture.id, "http://127.0.0.1").at(-1)!;
  assert.deepEqual(state.labels, ["You: Please check the report.", "The agent run failed: the model did not answer"]);
  assert.equal(state.resendButtons, 1);
});

function conversationReplay(fixture = readTrace(renameArchive), dropRenameConfirmation = false) {
  const wire: Event[] = [];
  const archived = new Set<string>();
  const store: Parameters<typeof replay>[0]["store"] = new Map();
  const run = replay({ store } as Parameters<typeof replay>[0], fixture, events => {
    wire.push(...events);
    return 1;
  }, false, {}, archived, dropRenameConfirmation);
  store.set(run.convId, { title: run.title, updatedAt: 0, items: [] });
  return { run, wire, archived, store };
}

test("the three mapped patches unlock four scripted confirmations and preserve the archived row", async () => {
  const { run, wire, archived, store } = conversationReplay();
  const convId = run.convId;
  await run.step(0);
  assert(run.patch({ convId, title: "Reports for May" }));
  assert.equal(store.get(convId)?.title, "Reports");
  await run.step(1);
  assert.equal(wire.length, 1);
  await run.step(2);
  await run.step(3);
  assert(run.patch({ convId, archived: true }));
  await run.step(4);
  assert(!archived.has(convId));
  await run.step(5);
  assert(archived.has(convId));
  assert.equal(store.get(convId)?.title, "May Reports");
  await run.step(6);
  assert(run.patch({ convId, archived: false }));
  await run.step(7);
  assert(archived.has(convId));
  await run.step(8);
  assert(!archived.has(convId));
  assert.deepEqual(wire, [
    { kind: "conv_update", data: { convId, title: "Reports" } },
    { kind: "conv_update", data: { convId, title: "May Reports" } },
    { kind: "conv_update", data: { convId, title: "May Reports", archived: true } },
    { kind: "conv_update", data: { convId, title: "May Reports" } },
  ]);
  assert.deepEqual(run.finish(), {
    conversation: { id: convId, title: "May Reports", archived: false, deleted: false }, transcript: [],
  });
  run.patch({ convId, archived: false });
  assert.throws(() => run.finish(), /Unexpected extra simulator conv_patch/);
});

test("dropping the rename confirmation preserves the host checkpoint and skips its broadcast", async () => {
  const { run, wire } = conversationReplay(readTrace(renameArchive), true);
  const { convId } = run;
  await run.step(0);
  run.patch({ convId, title: "Reports for May" });
  await run.step(1);
  assert.deepEqual(await run.step(2), {
    op: "drop-rename-confirmation", update: { convId, title: "May Reports" }, sessions: 0,
  });
  assert.deepEqual(wire, [{ kind: "conv_update", data: { convId, title: "Reports" } }]);
  assert.deepEqual(await run.step(3), {
    op: "expect", kind: undefined,
    conversation: { id: convId, title: "May Reports", archived: false, deleted: false },
  });
});

test("missing, wrong-ID, extra-field and out-of-order patches fail before confirmation", async t => {
  const cases: [string, ((convId: string) => ConvPatch)?][] = [
    ["missing"],
    ["wrong ID", () => ({ convId: crypto.randomUUID(), title: "Reports for May" })],
    ["wrong title", convId => ({ convId, title: "Reports" })],
    ["extra field", convId => ({ convId, title: "Reports for May", pinned: false })],
    ["out of order", convId => ({ convId, archived: true })],
  ];
  for (const [name, patch] of cases) {
    await t.test(name, async t => {
      const { run, wire } = conversationReplay();
      await run.step(0);
      if (patch) run.patch(patch(run.convId));
      else {
        let now = Date.now();
        t.mock.method(Date, "now", () => now += 25_001);
      }
      await assert.rejects(run.step(1), patch ? /Unexpected conv_patch at step 1/ : /Missing conv_patch at step 1/);
      await assert.rejects(run.step(2), /Trace step out of order/);
      assert.equal(wire.length, 1);
    });
  }
});

test("omitting the scripted archive effect fails the archived host checkpoint", async () => {
  const fixture = readTrace(renameArchive);
  const effect = fixture.steps[5].event;
  assert(effect?.kind === "conv_update");
  delete effect.data.archived;
  const { run } = conversationReplay(fixture);
  await run.step(0);
  run.patch({ convId: run.convId, title: "Reports for May" });
  for (const i of [1, 2, 3]) await run.step(i);
  run.patch({ convId: run.convId, archived: true });
  for (const i of [4, 5]) await run.step(i);
  await assert.rejects(run.step(6), /Host conversation mismatch at step 6/);
});

test("a duplicate patch is rejected before the next scripted update", async () => {
  const { run, wire } = conversationReplay();
  await run.step(0);
  const patch = { convId: run.convId, title: "Reports for May" };
  run.patch(patch);
  run.patch(patch);
  await run.step(1);
  await assert.rejects(run.step(2), /Unexpected extra conv_patch before step 2/);
  assert.equal(wire.length, 1);
});

test("the UI checks the fixture's host title separately from the rename input and wire payload", () => {
  const fixture = readTrace(renameArchive);
  const confirmation = fixture.steps[2].event;
  assert(confirmation?.kind === "conv_update");
  confirmation.data.title = "Synthetic alternate title";
  const steps = replaySteps(fixture, "Replay " + renameArchive, "http://127.0.0.1");
  const checkpoint = steps.findIndex(step => step.action === "trace-conversation");
  assert.equal(steps[checkpoint - 1].action, "host-step");
  assert.equal(steps[checkpoint - 1].index, 2);
  assert.equal(steps.find(step => step.action === "trace-rename")?.text, "Reports for May");
  assert.deepEqual(steps[checkpoint], {
    action: "trace-conversation", text: "May Reports", archived: false, index: 3,
  });
  assert.deepEqual(steps.filter(step => step.action === "trace-archive").map(step => step.archived), [true, false]);
  Object.assign(fixture.steps[3].state!.conversations![0], { pinned: true });
  assert.throws(() => replaySteps(fixture, renameArchive, "http://127.0.0.1"), /Unsupported screen expectation/);
});
