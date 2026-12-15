import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { defaultTrace, turnPlan } from "../bin/services.ts";

import { attachmentMissing, reactionBothWays, readTrace, renameArchive, replay, replaySteps, replyWithAttachment, reportBytes, traceIds } from "../bin/replay.ts";
import { receiveChunk, receiveStatus, Spool } from "../../../../plugins/openclaw-yorozu/src/spool.ts";
import type { ConvPatch, Event, Reaction } from "../../../../plugins/openclaw-yorozu/src/envelope.ts";
import type { Request } from "../../../../plugins/openclaw-yorozu/src/hub.ts";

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

test("24 traces are runnable, with the one remaining v2 skip", () => {
  const { runnable, skipped } = traceIds();
  assert.deepEqual(skipped, ["delete-survives-stale-list-and-reply"]);
  assert.equal(runnable[0], attachmentMissing);
  assert.equal(runnable.filter(id => readTrace(id).version === 1).length, 20);
  assert.deepEqual(runnable.filter(id => readTrace(id).version === 2), [attachmentMissing, reactionBothWays, renameArchive, replyWithAttachment]);
  assert.deepEqual(runnable, traces.filter(id => !skipped.includes(id)).sort());
  for (const id of runnable) replaySteps(readTrace(id), id, "http://127.0.0.1");
  for (const id of skipped) assert.throws(() => readTrace(id), /Invalid trace/);
});

test("focused missing-file replay checks the warning before releasing the reply and retains both rows", () => {
  const trace = readTrace(attachmentMissing);
  const steps = replaySteps(trace, trace.id, "http://127.0.0.1");
  assert.deepEqual(steps.map(s => s.action === "host-step" ? s.index : s.action),
    ["open-trace", 0, "trace-upload", 1, 2, "delivery", 3, 4, "trace-state", 5, 6, 7, "trace-state"]);
  assert.deepEqual(steps[2], { action: "trace-upload", text: "Read the report.", fileName: "report.txt" });
  const labels = ["You: Read the report.", "The host couldn’t handle this: not on the host, so the agent did not get them: report.txt"];
  const check = { action: "trace-state", target: "Reports", fileLabel: "report.txt, 42 bytes", resendButtons: 0 };
  assert.deepEqual(steps[8], { ...check, index: 5, labels });
  assert.deepEqual(steps.at(-1), { ...check, labels: [...labels, "Please attach the report again."], typing: false, stalled: false });
});

test("the synthetic upload completes through the spool before a message-scoped warning and live reply", async t => {
  const dir = mkdtempSync(resolve(tmpdir(), "report-upload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trace = readTrace(attachmentMissing);
  const wire: Event[] = [];
  type Fake = Parameters<typeof replay>[0];
  const store: Fake["store"] = new Map();
  const storedFiles: Fake["storedFiles"] = new Map();
  const uploads: Fake["uploads"] = [];
  const served = new Map([["device", { phase: "live", peer: { capabilities: ["attachments"] } }]]);
  const run = replay({ store, storedFiles, uploads, hub: { served } } as unknown as Fake,
    trace, events => { wire.push(...events); return 1; }, false, {});
  const convId = run.convId, messageId = crypto.randomUUID(), attachmentId = crypto.randomUUID();
  const file = { id: attachmentId, name: "report.txt", mime: "text/plain", size: 42 };
  store.set(convId, { title: run.title, updatedAt: 0, items: [] });
  await run.step(0);
  const receiver = {
    spool: new Spool({ dir, chunkBytes: 160 * 1024 }), maxBytes: 128 * 1024 * 1024,
    isStored: async (id: string) => storedFiles.has(id),
    store: async ({ path }: { path: string }) => { storedFiles.set(attachmentId, { ...file, bytes: readFileSync(path) }); },
  };
  const query = { attachmentId, size: 42, count: 1, sha256: createHash("sha256").update(reportBytes).digest("hex") };
  assert.deepEqual(await receiveStatus(receiver, query), [{ kind: "upload_state", data: { attachmentId, done: false, have: [] } }]);
  const chunk = { ...query, name: file.name, mime: file.mime, index: 0, data: reportBytes.toString("base64") };
  uploads.push(chunk);
  assert.deepEqual(await receiveChunk(receiver, chunk), [{ kind: "upload_ack", data: { attachmentId, index: 0, done: true } }]);
  const message = { convId, messageId, text: "Read the report.", attachments: [file] };
  run.messages.push(message);
  run.receipts.add(messageId);
  for (const i of [1, 2, 3]) await run.step(i);
  assert.equal(storedFiles.size, 1);
  await run.step(4);
  assert.equal(storedFiles.size, 0);
  assert.deepEqual(wire, [
    { kind: "conv_update", data: { convId, title: "Reports" } },
    { kind: "delivered", data: { convId, messageId } },
    { kind: "error", data: { convId, messageId, code: "attachment_missing",
      message: "not on the host, so the agent did not get them: report.txt" } },
  ]);
  for (const i of [5, 6, 7]) await run.step(i);
  assert.equal(wire.length, 4);
  const reply = wire[3];
  assert(reply.kind === "reply" && reply.data.convId === convId && reply.data.text === "Please attach the report again.");
  assert.deepEqual(store.get(convId)?.items, []);
  assert.throws(() => run.restoreUploadTitle(), /completed upload/);
  assert.deepEqual(run.finish()?.transcript, [
    { kind: "user", id: messageId, seq: 1, ts: reply.data.ts - 2, text: message.text, attachments: [file] },
    { kind: "agent", id: reply.data.messageId, seq: 2, ts: reply.data.ts, text: reply.data.text },
  ]);
  const saved = structuredClone(store.get(convId)!);
  assert.equal(saved.title, "Reports");
  const blocked = attachmentReplay({ store: structuredClone(store) });
  await assert.rejects(blocked.run.step(0), /Another attachment trace conversation has title Reports/);
  assert.deepEqual(blocked.wire, []);

  assert.deepEqual(run.restoreUploadTitle(), { convId, previousTitle: "Reports", title: run.title, sessions: 1 });
  assert.deepEqual(wire.slice(4), [{ kind: "conv_update", data: { convId, title: run.title } }]);
  assert.throws(() => run.restoreUploadTitle(), /completed upload/);
  const next = attachmentReplay({ store });
  await next.run.step(0);
  await next.run.step(1);
  assert.equal(next.run.finish()?.conversation.title, "Reports");
  assert.notEqual(next.run.convId, convId);
  assert.deepEqual(store.get(convId), { ...saved, title: run.title });
  assert.equal(store.size, 2);
});

test("trace discovery rejects unknown versions, unlisted v2 and stale skips", t => {
  const dir = mkdtempSync(resolve(tmpdir(), "trace-list-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (id: string, version: number) => writeFileSync(resolve(dir, id + ".json"), JSON.stringify({ id, version }));
  for (const id of traceIds().skipped) write(id, 2);
  write(attachmentMissing, 2);
  write(renameArchive, 2);
  write(reactionBothWays, 2);
  write(replyWithAttachment, 2);
  write("new-trace", 3);
  assert.throws(() => traceIds(dir), /Unknown trace version 3 for new-trace/);
  write("new-trace", 2);
  assert.throws(() => traceIds(dir), /Unlisted v2 trace new-trace/);
  write("new-trace", 1);
  write("delete-survives-stale-list-and-reply", 1);
  assert.throws(() => traceIds(dir), /Stale v2 skip delete-survives-stale-list-and-reply/);
  rmSync(resolve(dir, "delete-survives-stale-list-and-reply.json"));
  assert.throws(() => traceIds(dir), /Stale v2 skip delete-survives-stale-list-and-reply/);
  write("delete-survives-stale-list-and-reply", 2);
  write(renameArchive, 1);
  assert.throws(() => traceIds(dir), /Expected v2 trace rename-archive-round-trip/);
  write(renameArchive, 2);
  write(reactionBothWays, 1);
  assert.throws(() => traceIds(dir), /Expected v2 trace reaction-both-ways/);
  rmSync(resolve(dir, reactionBothWays + ".json"));
  assert.throws(() => traceIds(dir), /Missing v2 trace reaction-both-ways/);
  write(reactionBothWays, 2);
  rmSync(resolve(dir, renameArchive + ".json"));
  assert.throws(() => traceIds(dir), /Missing v2 trace rename-archive-round-trip/);
});

test("session reopen keeps one typing origin even when the prior UI check runs past the deadline", async t => {
  const fixture = readTrace("session-reopens-without-host-frames");
  const plan = replaySteps(fixture, fixture.id, "http://127.0.0.1");
  assert.deepEqual(plan.filter(step => step.typingAnchor).map(step => [step.action, step.index]), [["host-step", 5]]);
  assert.deepEqual(plan.filter(step => step.typingAtMs !== undefined).map(step => [step.index, step.typingAtMs]),
    [[27, 28_000], [29, 29_000]]);
  assert.deepEqual(plan.filter(step => step.action === "trace-state").map(step => [step.index, step.typing]),
    [[6, true], [15, true], [21, true], [27, true], [29, true], [31, false], [34, false], [undefined, false]]);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  syncBuiltinESMExports();
  t.after(() => { t.mock.timers.reset(); syncBuiltinESMExports(); });
  let overhead = 0;
  t.mock.method(performance, "now", () => Date.now() + overhead);
  for (const cost of [250.5, 2200]) {
    const served = new Map();
    const fake = { hub: { served }, close: async () => served.clear(), update() {},
      reconnect: async () => served.set("device", { phase: "live" }) };
    const run = replay(fake as unknown as Parameters<typeof replay>[0], fixture, () => served.size, false, {});
    const messageId = crypto.randomUUID();
    let anchor = 0;
    await run.open();
    run.messages.push({ convId: run.convId, messageId, text: fixture.steps[0].message!.text });
    run.receipts.add(messageId);
    for (const [index, step] of fixture.steps.entries()) {
      const kind = step.event?.kind;
      if (kind === "history" || kind === "conv_list") {
        assert(run.query({ event: { kind, data: { convId: run.convId } }, reply() {} } as Request));
      }
      if (index === 27) overhead += cost;
      const result = run.step(index);
      if (step.op === "advance") t.mock.timers.runAll();
      const record = await result;
      if (index === 5) anchor = performance.now();
      if (index === 28) assert.deepEqual(record, {
        op: "advance", kind: undefined, targetMs: 29000, enteredMs: 28000 + cost, releasedMs: cost === 2200 ? 30200 : 29000.5,
      });
      if (index === 30) assert.equal(performance.now() - anchor, cost === 2200 ? 31000 : 31000.5);
    }
    run.finish();
  }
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

function conversationReplay(fixture = readTrace(renameArchive), dropRenameConfirmation = false,
  store: Parameters<typeof replay>[0]["store"] = new Map()) {
  const wire: Event[] = [];
  const archived = new Set<string>();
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

async function reactionReplay(fixture = readTrace(reactionBothWays), dropAgentReaction = false, reactionSessions = 1) {
  const wire: Event[] = [];
  const store: Parameters<typeof replay>[0]["store"] = new Map();
  const served = new Map([["device", { phase: "live", peer: { capabilities: ["reactions"] } }]]);
  const update = (data: Parameters<Parameters<typeof replay>[0]["update"]>[0]) => {
    assert.equal(data.deleted, true);
    store.delete(data.convId);
    wire.push({ kind: "conv_update", data });
  };
  const run = replay({ store, hub: { served }, update } as unknown as Parameters<typeof replay>[0], fixture, events => {
    wire.push(...events);
    return events[0]?.kind === "reaction" ? reactionSessions : 1;
  }, false, {}, undefined, false, dropAgentReaction);
  const { convId } = run;
  store.set(convId, { title: run.title, updatedAt: 0, items: [] });
  await run.step(0);
  await run.step(1);
  const item = store.get(convId)!.items[0];
  const command = { convId, messageId: item.id, emoji: "👍" };
  assert.notEqual(convId, fixture.start.convId);
  assert.notEqual(item.id, fixture.steps[3].messageId);
  assert.deepEqual(wire.map(event => event.kind), ["conv_update", "reply"]);
  assert.deepEqual(await run.step(2), {
    op: "expect", kind: undefined, transcript: [{ kind: "agent", id: item.id, text: "Ready.", attachments: [], reactions: {} }],
  });
  const capture = (data: Reaction) => assert(run.react(data));
  return { run, wire, store, command, capture, served };
}

test("the mapped user command unlocks the echo and the agent reaction occupies a separate slot", async () => {
  const { run, wire, command, capture } = await reactionReplay();
  const user = { ...command, by: "user" };
  const agent = { ...command, by: "agent", emoji: "🎉" };
  capture(command);
  assert.deepEqual(await run.step(3), { op: "react", kind: undefined, command });
  assert.equal(wire.length, 2);
  assert.deepEqual(await run.step(4), { op: "wire", kind: "reaction", reaction: user, sessions: 1 });
  assert.deepEqual(await run.step(5), {
    op: "expect", kind: undefined,
    transcript: [{ kind: "agent", id: command.messageId, text: "Ready.", attachments: [], reactions: { user: "👍" } }],
  });
  assert.deepEqual(await run.step(6), { op: "wire", kind: "reaction", reaction: agent, sessions: 1 });
  assert.deepEqual(wire.slice(2), [{ kind: "reaction", data: user }, { kind: "reaction", data: agent }]);
  assert.deepEqual(run.finish(), {
    conversation: { id: run.convId, title: "Reports", archived: false, deleted: false },
    transcript: [{ kind: "agent", id: command.messageId, text: "Ready.", attachments: [], reactions: { user: "👍", agent: "🎉" } }],
  });
  capture(command);
  assert.throws(() => run.finish(), /Unexpected extra simulator reaction/);
});

test("reaction then rename then attachment keep Reports exclusive to each replay", async () => {
  const { run, wire, store, command, capture } = await reactionReplay();
  assert.throws(() => run.retire(), /Expected a completed trace proof/);
  store.set("unrelated", { title: "Other", updatedAt: 0, items: [] });
  capture(command);
  for (const index of [3, 4, 5, 6]) await run.step(index);
  assert.equal(run.finish()?.conversation.title, "Reports");
  assert.equal(store.get(run.convId)?.title, "Reports");
  assert.equal(run.retire(), "Reports");
  assert.deepEqual(wire.at(-1), { kind: "conv_update", data: { convId: run.convId, deleted: true } });

  const { run: rename } = conversationReplay(undefined, false, store);
  await rename.step(0);
  assert.deepEqual([...store.keys()], ["unrelated", rename.convId]);
  assert.deepEqual([...store].filter(([, row]) => row.title === "Reports").map(([id]) => id), [rename.convId]);
  rename.patch({ convId: rename.convId, title: "Reports for May" });
  await rename.step(1);
  await rename.step(2);
  await rename.step(3);
  rename.patch({ convId: rename.convId, archived: true });
  await rename.step(4);
  await rename.step(5);
  await rename.step(6);
  rename.patch({ convId: rename.convId, archived: false });
  await rename.step(7);
  await rename.step(8);
  assert.equal(rename.finish()?.conversation.title, "May Reports");
  const next = attachmentReplay({ store });
  await next.run.step(0);
  await next.run.step(1);
  assert.equal(next.run.finish()?.conversation.title, "Reports");
  assert.deepEqual([...store].filter(([, row]) => row.title === "Reports").map(([id]) => id), [next.run.convId]);
  assert.equal(store.get(rename.convId)?.title, "May Reports");
});

test("missing, mismapped or extra reaction commands fail at the echo boundary", async t => {
  const cases: Record<string, Partial<Reaction>[] | undefined> = {
    missing: undefined,
    conversation: [{ convId: crypto.randomUUID() }],
    message: [{ messageId: crypto.randomUUID() }],
    emoji: [{ emoji: "🎉" }],
    actor: [{ by: "user" }],
    removal: [{ remove: true }],
    "explicit false removal": [{ remove: false }],
    duplicate: [{}, {}],
  };
  for (const [name, overrides] of Object.entries(cases)) {
    await t.test(name, async t => {
      const { run, wire, command, capture } = await reactionReplay();
      if (overrides) for (const override of overrides) capture({ ...command, ...override });
      else {
        let now = Date.now();
        t.mock.method(Date, "now", () => now += 25_001);
      }
      await assert.rejects(run.step(3), overrides ? /Unexpected reaction command at step 3/ : /Missing reaction at step 3/);
      await assert.rejects(run.step(4), /Trace step out of order/);
      assert.equal(wire.length, 2);
    });
  }
  const { run, wire, command, capture } = await reactionReplay();
  capture(command);
  await run.step(3);
  capture(command);
  await assert.rejects(run.step(4), /Unexpected extra reaction before step 4/);
  assert.equal(wire.length, 2);
});

test("the echo needs a reaction-capable simulator and exactly one recipient", async () => {
  for (const sessions of [0, 2]) {
    const { run, command, capture } = await reactionReplay(undefined, false, sessions);
    capture(command);
    await run.step(3);
    await assert.rejects(run.step(4), /Expected exactly one simulator session/);
  }
  const { run, wire, command, capture, served } = await reactionReplay();
  capture(command);
  await run.step(3);
  served.get("device")!.peer.capabilities = [];
  await assert.rejects(run.step(4), /No live simulator session supports reactions/);
  assert.equal(wire.length, 2);
});

test("wrong scripted actor or emoji fails against independent checkpoints", async () => {
  for (const change of [{ by: "agent" }, { emoji: "🎉" }]) {
    const fixture = readTrace(reactionBothWays);
    Object.assign(fixture.steps[4].event!.data, change);
    const { run, command, capture } = await reactionReplay(fixture);
    capture(command);
    await run.step(3);
    if ("by" in change) await assert.rejects(run.step(4), /Unexpected scripted reaction at step 4/);
    else {
      await run.step(4);
      await assert.rejects(run.step(5), /Host reaction mismatch at step 5/);
    }
  }
});

test("dropping only the agent broadcast keeps its host slot out of history replies", async () => {
  const { run, wire, store, command, capture } = await reactionReplay(undefined, true);
  capture(command);
  for (const index of [3, 4, 5]) await run.step(index);
  const dropped = await run.step(6);
  assert.equal(dropped.op, "drop-agent-reaction");
  assert("sessions" in dropped && dropped.sessions === 0);
  assert("reaction" in dropped);
  assert.deepEqual(dropped.reaction, { ...command, by: "agent", emoji: "🎉" });
  assert.deepEqual(wire.slice(2), [{ kind: "reaction", data: { ...command, by: "user" } }]);
  const items = store.get(run.convId)!.items;
  const history: Event = { kind: "history", data: { convId: run.convId, items, more: false, rev: 1 } };
  const request: Request = {
    deviceKey: "device", generation: false, event: { kind: "history", data: { convId: run.convId } },
    refuse: () => assert.fail("History was refused"),
    reply: events => assert.deepEqual(events, [{ ...history, data: {
      ...history.data, items: [{ ...items[0], reactions: { user: "👍" } }],
    } }]),
  };
  run.history(request).reply([history]);
  const unrelated: Request = { ...request, event: { kind: "history", data: { convId: crypto.randomUUID() } } };
  assert.equal(run.history(unrelated), unrelated);
  assert.deepEqual(run.finish()?.transcript, [
    { kind: "agent", id: command.messageId, text: "Ready.", attachments: [], reactions: { user: "👍", agent: "🎉" } },
  ]);
  assert.throws(() => replay({} as Parameters<typeof replay>[0], readTrace(renameArchive), () => 1, false, {}, undefined, false, true),
    /--drop-agent-reaction requires reaction-both-ways/);
});

test("UI reaction expectations come from fixture checkpoints and follow the host gates", () => {
  const fixture = readTrace(reactionBothWays);
  Object.assign(fixture.steps[4].event!.data, { by: "agent", emoji: "😂" });
  Object.assign(fixture.steps[6].event!.data, { emoji: "😮" });
  const steps = replaySteps(fixture, fixture.id, "http://127.0.0.1");
  assert.deepEqual(steps.map(step => step.action), [
    "open-trace", "host-step", "host-step", "trace-reaction-state", "host-step", "trace-react",
    "host-step", "host-step", "trace-reaction-state", "host-step", "host-step", "trace-reaction-state",
  ]);
  assert.deepEqual(steps[5], { action: "trace-react", text: "👍", target: "Ready." });
  assert.deepEqual(steps.filter(step => step.action === "trace-reaction-state").map(step => step.chips),
    [[], ["You reacted 👍"], ["You reacted 👍", "Agent reacted 🎉"]]);
  assert.deepEqual(steps.at(-1), {
    action: "trace-reaction-state", index: undefined, target: "Reports", text: "Ready.",
    chips: ["You reacted 👍", "Agent reacted 🎉"], typing: false, stalled: false,
  });
});

function attachmentReplay({
  trace = readTrace(replyWithAttachment), store = new Map() as Parameters<typeof replay>[0]["store"],
  drop = false, sessions = 1, browser = false, capabilities = ["attachments", "replies", "reactions"],
} = {}) {
  const wire: Event[] = [];
  const served = new Map([["device", { phase: "live", peer: { capabilities }, ...(browser ? { browser: true } : {}) }]]);
  const update = (data: Parameters<Parameters<typeof replay>[0]["update"]>[0]) => {
    assert.equal(data.deleted, true);
    store.delete(data.convId);
    wire.push({ kind: "conv_update", data });
  };
  const run = replay({ store, hub: { served }, update } as unknown as Parameters<typeof replay>[0], trace, events => {
    wire.push(...structuredClone(events));
    return sessions;
  }, false, {}, undefined, false, false, drop);
  store.set(run.convId, { title: run.title, updatedAt: 0, items: [] });
  return { run, store, wire, trace };
}

test("attachment fixture rejects extra fields, rows, errors and metadata drift", () => {
  const mutations: Array<(fixture: ReturnType<typeof readTrace>) => void> = [
    fixture => Object.assign(fixture.steps[1].event!.data, { extra: 1 }),
    fixture => fixture.end.state.transcript!.push({ kind: "error", messageId: fixture.start.convId }),
    fixture => Object.assign(fixture.end.state.transcript![0], { reactions: { user: "👍" } }),
    fixture => Object.assign(fixture.steps[1].event!.data, { text: "report.txt" }),
    fixture => Object.assign(fixture.steps[1].event!.data, { attachments: [] }),
    ...[{ name: "wrong.txt" }, { mime: "image/png" }, { size: 43 }, { id: "invalid" }, { extra: true }].map(change =>
      (fixture: ReturnType<typeof readTrace>) => {
        const event = fixture.steps[1].event!;
        const row = fixture.end.state.transcript![0];
        assert(event.kind === "reply" && row.kind === "agent");
        Object.assign(event.data.attachments![0], change);
        Object.assign(row.attachments![0] as object, change);
      }),
  ];
  for (const mutate of mutations) {
    const trace = readTrace(replyWithAttachment);
    mutate(trace);
    assert.throws(() => attachmentReplay({ trace }), /Unsupported reply-with-attachment fixture|Expected distinct fixture/);
  }
  const trace = readTrace(replyWithAttachment);
  const row = trace.end.state.transcript![0];
  assert(row.kind === "agent");
  Object.assign(row.attachments![0] as object, { id: row.id });
  assert.throws(() => attachmentReplay({ trace }), /Expected distinct fixture/);
});

test("wire reply and canonical host item have exact, independently mapped IDs and metadata", async () => {
  const { run, store, wire, trace } = attachmentReplay();
  await run.step(0);
  await run.step(1);
  const reply = wire[1];
  assert(reply.kind === "reply");
  const file = reply.data.attachments![0];
  const { convId } = run;
  const { messageId, ts } = reply.data;
  assert.deepEqual(wire, [
    { kind: "conv_update", data: { convId, title: "Reports" } },
    { kind: "reply", data: { convId, messageId, ts, text: "See attached.", attachments: [
      { id: file.id, name: "report.txt", mime: "text/plain", size: 42 },
    ] } },
  ]);
  const original = trace.steps[1].event!;
  assert(original.kind === "reply");
  assert.equal(new Set([convId, messageId, file.id, trace.start.convId, original.data.messageId, original.data.attachments![0].id]).size, 6);
  assert.deepEqual(run.finish(), {
    conversation: { id: convId, title: "Reports", archived: false, deleted: false },
    transcript: [{ kind: "agent", id: messageId, seq: 1, text: "See attached.", ts, reactions: {}, attachments: [file] }],
    historyRowsWithheld: 0,
  });
  const [item] = store.get(convId)!.items;
  Object.assign(item, { extra: true });
  assert.throws(() => run.finish(), /Host attachment transcript mismatch/);
});

test("attachment delivery requires one capable native session and checks mapped wire fields at send", async () => {
  for (const options of [{ browser: true }, { capabilities: [] }, { sessions: 0 }, { sessions: 2 }]) {
    await assert.rejects(attachmentReplay(options).run.step(0), /exactly one/);
  }
  const { run, trace, wire } = attachmentReplay();
  await run.step(0);
  const event = trace.steps[1].event!;
  assert(event.kind === "reply");
  event.data.attachments![0].size++;
  await assert.rejects(run.step(1), /Unexpected mapped attachment reply/);
  assert.equal(wire.length, 1);
});

test("positive attachment history withholds the mapped reply until successful finish", async () => {
  const { run, store } = attachmentReplay();
  await run.step(0);
  await run.step(1);
  const { convId } = run;
  const [item] = store.get(convId)!.items;
  const neighbor = { ...item, id: crypto.randomUUID(), seq: 2 };
  const page = { kind: "history" as const, data: { convId, items: [item, neighbor], more: false, rev: 2 } };
  const foreign = { ...page, data: { ...page.data, convId: crypto.randomUUID() } };
  const events: Event[] = [];
  const request: Request = {
    deviceKey: "device", generation: false, event: { kind: "history", data: { convId } },
    refuse: () => assert.fail("History was refused"),
    reply: answers => events.push(...answers),
  };
  const checkGate = () => {
    run.history(request).reply([page, foreign]);
    assert.deepEqual(events.splice(0), [{ ...page, data: { ...page.data, items: [neighbor] } }, foreign]);
  };
  checkGate();
  const { updatedAt } = store.get(convId)!;
  store.get(convId)!.updatedAt = 0;
  assert.throws(() => run.finish(), /Host attachment timestamp mismatch/);
  checkGate();
  store.get(convId)!.updatedAt = updatedAt;
  assert.equal(run.finish()?.historyRowsWithheld, 2);
  assert.equal(run.history(request), request);
  run.history(request).reply([page]);
  assert.deepEqual(events, [page]);
  assert.deepEqual(store.get(convId)!.items, [item]);
});

test("attachment drop keeps the host file and suppresses it in matching history after finish", async () => {
  const { run, store, wire } = attachmentReplay({ drop: true });
  await run.step(0);
  const outcome = await run.step(1);
  assert.equal(outcome.op, "drop-reply-attachment");
  assert("sessions" in outcome && "omittedAttachment" in outcome);
  assert.equal(outcome.sessions, 1);
  const { convId } = run;
  const items = store.get(convId)!.items;
  const item = items[0];
  assert(item.kind === "agent");
  const { attachments, ...withoutFile } = item;
  assert.deepEqual(wire[1], { kind: "reply", data: { convId, messageId: item.id, ts: item.ts, text: "See attached." } });
  assert.deepEqual(outcome.omittedAttachment, attachments![0]);
  const otherFile = { id: crypto.randomUUID(), name: "other.txt", mime: "text/plain", size: 7 };
  const otherItem = { ...item, id: crypto.randomUUID() };
  const otherConvId = crypto.randomUUID();
  const history = { kind: "history" as const, data: { convId, items: [
    { ...item, attachments: [...attachments!, otherFile] }, otherItem,
  ], more: false, before: 3, requestId: "synthetic", rev: 2 } };
  const foreign = { ...history, data: { ...history.data, convId: otherConvId } };
  const page = { ...history, data: { ...history.data, items } };
  const request: Request = {
    deviceKey: "device", generation: false, event: { kind: "history", data: { convId, before: 3 } },
    refuse: () => assert.fail("History was refused"),
    reply: events => assert.deepEqual(events, [
      { ...history, data: { ...history.data, items: [{ ...withoutFile, attachments: [otherFile] }, otherItem] } },
      foreign, { ...page, data: { ...page.data, items: [withoutFile] } },
    ]),
  };
  run.history({ ...request, reply: events => assert.deepEqual(events, [
    { ...history, data: { ...history.data, items: [otherItem] } }, foreign,
    { ...page, data: { ...page.data, items: [] } },
  ]) }).reply([history, foreign, page]);
  assert.equal(run.finish()?.historyRowsWithheld, 2);
  run.history(request).reply([history, foreign, page]);
  assert.deepEqual(run.finish()?.transcript, [{ ...withoutFile, attachments }]);
  assert.equal(run.history({ ...request, event: { kind: "history", data: { convId: otherConvId } } }).reply, request.reply);
  const normal = attachmentReplay().run;
  assert.equal(normal.history(request), request);
  assert.throws(() => replaySteps(readTrace(renameArchive), "", "", true), /--drop-reply-attachment requires/);
  assert.throws(() => attachmentReplay({ trace: readTrace(renameArchive), drop: true }), /--drop-reply-attachment requires/);
});

test("consecutive attachment replays retire only the completed mapped Reports conversation", async () => {
  const first = attachmentReplay();
  const { run, store, wire } = first;
  store.set("other", { title: "May Reports", updatedAt: 0, items: [] });
  await run.step(0);
  await run.step(1);
  assert.throws(() => run.retire(), /Expected a completed trace proof/);
  run.finish();
  assert.equal(run.retire(), "Reports");
  assert.deepEqual(wire.at(-1), { kind: "conv_update", data: { convId: run.convId, deleted: true } });
  const second = attachmentReplay({ store });
  await second.run.step(0);
  await second.run.step(1);
  assert.equal(second.run.finish()?.conversation.title, "Reports");
  assert.notEqual(second.run.convId, run.convId);
  assert.deepEqual([...store.keys()], ["other", second.run.convId]);
  assert.deepEqual(replaySteps(first.trace, run.title, "http://127.0.0.1", true).at(-1), {
    action: "trace-attachment-state", target: "Reports", text: "See attached.",
    fileName: "report.txt", fileLabel: "report.txt, 42 bytes · Tap to download", dropReplyAttachment: true,
  });
});

test("an existing Reports row blocks attachment replay before the mapped update is sent", async () => {
  const { run, store, wire } = attachmentReplay();
  store.set(crypto.randomUUID(), { title: "Reports", updatedAt: 0, items: [] });
  await assert.rejects(run.step(0), /Another attachment trace conversation has title Reports/);
  assert.deepEqual(wire, []);
});
