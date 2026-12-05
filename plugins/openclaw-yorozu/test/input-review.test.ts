import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { InputSnapshot, InputState, Message } from "../src/envelope.ts";
import type { Dispatch } from "../src/inputs.ts";
import type { RunRecord, Store } from "../src/ledger.ts";
import "./genui-hooks.ts";
import { host, yorozuRuntime } from "./genui-host.js";
const { openLedger } = await import("../src/runs.ts");

const retry = new URL("../src/retry.ts?inputs", import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./retry.js") return next(retry, context);
  return next(specifier, context);
} });
const { handleMessage } = await import("../src/conversation.ts");
const inputs = await import("../src/inputs.ts");
const { admit, agentEvent, cancel, snapshot, stateOf } = inputs;
const { createLedger } = await import("../src/ledger.ts");
const { requeue, runParked } = await import(retry) as typeof import("../src/retry.ts");

type Lifecycle = NonNullable<Dispatch["lifecycle"]>;
type Turn = {
  replyOptions: {
    abortSignal?: AbortSignal;
    turnAdoptionLifecycle?: Lifecycle;
    onFollowupQueueDisposition?(reason: string): void;
    onAgentRunTerminalOutcome?(outcome: "completed" | "failed"): void;
  };
};
type Context = { messageId: string; message: { commandBody: string; body: string } };
type Sent = { kind: string; data: InputState };
type Run = (deliver: unknown, start: () => void, context: Context, turn: Turn) => unknown;

const store = yorozuRuntime.getRuntime().state.openKeyedStore;
const runs = (): Store<RunRecord> => store({ namespace: "runs" });
const retryRows = () => host.stores.get("retry") as Map<string, unknown> | undefined;
const ctx = { cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1, log: { info() {}, warn() {} } } as never;
const ledger = await openLedger(ctx);
const ticks = async (count = 20) => { for (let i = 0; i < count; i++) await setImmediate(); };
const settle = async () => {
  await ticks();
  await ledger.idle();
  await ticks(5);
};
const message = (convId = randomUUID(), extra: Partial<Message> = {}): Message =>
  ({ convId, messageId: randomUUID(), text: "hi", ...extra });
const states = (messageId?: string) => (host.sent as Sent[])
  .filter((event) => event.kind === "input_state" && (!messageId || event.data.messageId === messageId))
  .map(({ data }) => data.reason ? `${data.state}:${data.reason}` : data.state);
const dispatched = () => host.calls.flatMap((call: { kind: string; messageId?: string }) => call.kind === "dispatch" ? [call.messageId] : []);
const ran = () => (host.sent as { kind: string; data: { messageId: string } }[]).filter((event) => event.kind === "run_started").map((event) => event.data.messageId);
const replies: InputState[] = [];
const reply = (events: { data: unknown }[]) => { replies.push(...events.map((event) => event.data as InputState)); };
const native = (m: Message, attempt = 0) => admit(m, (dispatch) => handleMessage(ctx, m, attempt, undefined, dispatch));

async function send(m: Message) {
  await ledger.claim(m, "device");
  native(m);
  await settle();
}

async function liveRun(convId: string, extra: Partial<Message> = {}) {
  const owner = message(convId, extra);
  const entered = Promise.withResolvers<Turn>();
  const release = Promise.withResolvers<void>();
  host.queued = false;
  host.run = (async (_deliver, _start, _ctx, turn) => {
    entered.resolve(turn);
    await release.promise;
  }) satisfies Run;
  const done = send(owner);
  const turn = await entered.promise;
  return { owner, turn, async end() { release.resolve(); await done; await settle(); } };
}

function deferred(held = new Map<string, { start: () => void; turn: Turn }>()) {
  host.queued = true;
  host.run = ((_deliver, start, context, turn) => {
    held.set(context.messageId, { start, turn });
    return { deferredToActiveRun: "followup" };
  }) satisfies Run;
  return held;
}

beforeEach(() => {
  host.calls = [];
  host.sent.length = 0;
  host.register = undefined;
  host.delete = undefined;
  host.deleted = undefined;
  host.queued = false;
  host.dispatched = true;
  host.run = undefined;
  host.runStart = undefined;
  replies.length = 0;
});

test("R2: a cancel whose write is still open is waiting to every reader, and a rejected write leaves the message to run", async () => {
  const { owner, end } = await liveRun(randomUUID());
  const queued = message(owner.convId, { mode: "queue" });
  await send(queued);
  const blocked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  host.register = async (namespace: string, key: string, value: RunRecord) => {
    if (namespace !== "runs" || key !== queued.messageId || value.input?.disposition !== "cancelled") return;
    blocked.resolve();
    await gate.promise;
    throw new Error("store down");
  };
  const cancelling = cancel(queued, reply);
  await blocked.promise;
  const seen = snapshot(owner.convId).data as InputSnapshot;
  const duplicate = (stateOf(queued.messageId)?.data as InputState).state;
  gate.resolve();
  await cancelling;
  host.register = undefined;
  await settle();
  assert.deepEqual([seen.inputs.map((entry) => [entry.messageId, entry.state]), seen.ended.filter((entry) => entry.messageId === queued.messageId)],
    [[[queued.messageId, "waiting"]], []], "a second device's query during the write still sees it waiting");
  assert.equal(duplicate, "waiting", "and so does a duplicate's answer");
  assert.deepEqual(states(queued.messageId), ["waiting", "unknown"], "the cancel that was not recorded is never cancelled");
  await end();
  assert.deepEqual([dispatched(), states(queued.messageId).at(-1)], [[owner.messageId, queued.messageId], "started"], "and the message runs once");
});

test("R3: a withdrawal waits for the retry worker's delete, and a failed delete leaves no runnable copy behind a cancelled answer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const m = message(undefined, { mode: "queue" });
  await ledger.claim(m, "device");
  await requeue(m);
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  host.delete = async (namespace: string, key: string) => {
    if (namespace !== "retry" || key !== m.messageId) return;
    host.delete = undefined;
    paused.resolve();
    await resume.promise;
    throw new Error("store down");
  };
  const controller = new AbortController();
  const reran: string[] = [];
  runParked(controller.signal, (parked) => reran.push(parked.messageId));
  t.mock.timers.tick(5_000);
  await paused.promise;
  const stopping = cancel({ convId: m.convId }, reply);
  await ticks();
  resume.resolve();
  await stopping;
  await settle();
  t.mock.timers.tick(5_000);
  await settle();
  controller.abort();
  assert.deepEqual([states(m.messageId), retryRows()?.has(m.messageId), reran], [["cancelled"], false, []],
    "cancelled is answered only with the copy gone, and the next tick runs nothing");
});

function boots(namespace: string) {
  const rows = () => store({ namespace }) as Store<RunRecord>;
  const boot = (bootId: string) => createLedger({
    runs: rows, bootId, now: Date.now, inTranscript: () => "missing", log: { info() {}, warn() {} },
  });
  const copies: Message[] = [];
  const restart = async (bootId: string, copy = async (m: Message) => { copies.push(m); }) => {
    const next = boot(bootId);
    await next.load();
    await next.sweep(copy);
    await next.idle();
    return next;
  };
  const claimed = async () => {
    const m = message(undefined, { mode: "queue" });
    const first = boot("A");
    await first.load();
    await first.claim(m, "device");
    await first.idle();
    return m;
  };
  return { rows, copies, restart, claimed };
}

test("R4: a duplicate of an earlier-boot message needs a confirmed marker too, so it cannot dispatch on a boot that cannot write", async () => {
  const { rows, copies, restart, claimed } = boots("r4");
  const n = await claimed();
  host.register = (namespace: string) => { if (namespace === "r4") throw new Error("store down"); };
  const down = await restart("B");
  assert.equal(await down.claim(n, "device"), "duplicate", "a duplicate during the unwritable boot cannot dispatch");
  await down.idle();
  assert.deepEqual(down.get(n.messageId), await rows().lookup(n.messageId), "memory is what the disk has");
  host.register = undefined;
  await restart("C");
  await restart("D");
  assert.deepEqual(copies, [n], "one copy, on the boot whose marker landed");
});

test("R4: a retry copy that cannot be written after the marker leaves owed Interrupted, not a waiting row with nothing to run", async () => {
  const { rows, restart, claimed } = boots("r4b");
  const k = await claimed();
  const failed = await restart("B", async () => { throw new Error("retry store down"); });
  const closed = await rows().lookup(k.messageId);
  assert.deepEqual([closed?.state, closed?.body, failed.inputs().filter((row) => row.messageId === k.messageId && row.record.state !== "interrupted")],
    ["interrupted", undefined, []]);
});

test("R6: a parked Queue message is retried, and the Queue message behind it runs after it, each once", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const convId = randomUUID();
  const [first, next] = [message(convId, { mode: "queue", text: "one" }), message(convId, { mode: "queue", text: "two" })];
  let attempts = 0;
  host.queued = true;
  host.run = ((_deliver, start) => {
    if (!attempts++) throw new Error("503 overloaded");
    start();
  }) satisfies Run;
  const controller = new AbortController();
  runParked(controller.signal, native);
  await send(first);
  assert.deepEqual([dispatched(), retryRows()?.has(first.messageId)], [[first.messageId], true], "the first dispatch is parked");
  await send(next);
  assert.deepEqual(dispatched(), [first.messageId], "the one behind waits for the retry");
  t.mock.timers.tick(5_000);
  await settle();
  await settle();
  controller.abort();
  assert.deepEqual(dispatched(), [first.messageId, first.messageId, next.messageId], "the retry runs, then the next one");
  assert.deepEqual([states(first.messageId).at(-1), states(next.messageId).at(-1)], ["started", "started"]);
  assert.deepEqual((await Promise.all([first, next].map((m) => runs().lookup(m.messageId)))).map((record) => record?.state), ["settled", "settled"]);
});

test("R6: cancelling a parked message clears its placeholder so the Queue message behind it runs", async () => {
  const convId = randomUUID();
  const [first, next] = [message(convId, { mode: "queue", text: "one" }), message(convId, { mode: "queue", text: "two" })];
  host.queued = true;
  host.run = (() => { throw new Error("503 overloaded"); }) satisfies Run;
  await send(first);
  host.run = ((_deliver, start) => { start(); }) satisfies Run;
  await send(next);
  assert.deepEqual(dispatched(), [first.messageId]);
  await cancel(first, reply);
  await settle();
  assert.deepEqual([states(first.messageId).at(-1), retryRows()?.has(first.messageId), dispatched()],
    ["cancelled", false, [first.messageId, next.messageId]]);
});

test("R7: under interrupt a text-less message that carries a mode is refused, also when an external run starts inside the release window", async () => {
  const convId = randomUUID();
  const sessionKey = `agent:main:yorozu:direct:owner:thread:${convId}`;
  host.sessions.set(sessionKey, { queueMode: "interrupt" });
  const harm: string[] = [];
  let outside = false;
  host.run = (() => { if (outside) harm.push("aborted the external run"); }) satisfies Run;
  const media = message(convId, { mode: "queue", text: "", attachments: [{ id: randomUUID(), name: "a.png", mime: "image/png", size: 1 }] });
  await ledger.claim(media, "device");
  native(media);
  for (let i = 0; i < 3; i++) await Promise.resolve();
  assert.deepEqual(states(media.messageId), [], "released: the conversation looked idle");
  outside = true;
  agentEvent({ runId: "outside", stream: "lifecycle", data: { phase: "start" }, sessionKey });
  await settle();
  assert.deepEqual([dispatched(), harm, states(media.messageId)], [[], [], ["dropped:interrupt-mode"]]);
  assert.deepEqual((await runs().lookup(media.messageId))?.input, { mode: "queue", disposition: "dropped", reason: "interrupt-mode" });
  outside = false;
  agentEvent({ runId: "outside", stream: "lifecycle", data: { phase: "end" }, sessionKey });
  await settle();
  assert.deepEqual(dispatched(), [], "and it is not released later");

  const text = message(convId, { mode: "queue", text: "later" });
  let body = "";
  host.run = ((_deliver, _start, context) => { body = context.message.commandBody; }) satisfies Run;
  await send(text);
  assert.deepEqual([dispatched(), body], [[text.messageId], "/followup later"], "a message with text has the /followup guarantee and runs");
  host.sessions.delete(sessionKey);
});

test("R8: a pending cancel is not concluded in the gap between the incumbent's end and the claimed follow-up's start", async () => {
  const { owner, end } = await liveRun(randomUUID());
  const input = message(owner.convId, { mode: "steer" });
  const held = deferred();
  await send(input);
  await cancel(input, reply);
  await settle();
  const queued = held.get(input.messageId)!;
  assert.equal(queued.turn.replyOptions.abortSignal?.aborted, true);
  await end();
  assert.deepEqual(states(input.messageId), ["waiting:steering-unavailable"], "idle is not an answer while OpenClaw still holds it");
  queued.turn.replyOptions.turnAdoptionLifecycle?.onAdopted();
  queued.start();
  await settle();
  assert.deepEqual([states(input.messageId), ran()], [["waiting:steering-unavailable", "started"], [owner.messageId, input.messageId]]);
  assert.equal((await runs().lookup(input.messageId))?.input?.disposition, "started");
  queued.turn.replyOptions.onAgentRunTerminalOutcome?.("completed");
  queued.turn.replyOptions.turnAdoptionLifecycle?.onSettled();
  await settle();
  assert.deepEqual((await runs().lookup(input.messageId))?.state, "settled");
});

test("R8: a steer folded into a summarized batch as a non-owner is started, settles, and lets the next Queue message go", async () => {
  for (const order of ["retired first", "settled first"] as const) {
    const { owner, end } = await liveRun(randomUUID());
    const folded = message(owner.convId, { mode: "steer" });
    const held = deferred();
    await send(folded);
    const next = message(owner.convId, { mode: "queue", text: "after" });
    await send(next);
    const lifecycle = held.get(folded.messageId)!.turn.replyOptions.turnAdoptionLifecycle!;
    host.run = ((_deliver, start) => { start(); }) satisfies Run;
    await end();
    lifecycle.onAdopted();
    if (order === "retired first") lifecycle.onCancellationRetired();
    await settle();
    if (order === "retired first") assert.deepEqual(states(folded.messageId), ["waiting:steering-unavailable", "started"], order);
    assert.deepEqual(dispatched().includes(next.messageId), false, `${order}: the batch's turn is still the conversation's`);
    held.get(folded.messageId)!.turn.replyOptions.onAgentRunTerminalOutcome?.("completed");
    lifecycle.onSettled();
    if (order === "settled first") lifecycle.onCancellationRetired();
    await settle();
    await settle();
    assert.deepEqual(states(folded.messageId), ["waiting:steering-unavailable", "started"], order);
    const record = await runs().lookup(folded.messageId);
    assert.deepEqual([record?.state, record?.input?.disposition], ["settled", "started"], order);
    assert.deepEqual([dispatched().at(-1), states(next.messageId).at(-1)], [next.messageId, "started"], `${order}: the next Queue message is released`);
    assert.equal(ran().includes(folded.messageId), false, `${order}: no run_started without a run of its own`);
    host.calls = [];
    host.sent.length = 0;
  }
});

test("R10: Stop aborts the run that was live when it arrived, not a successor that starts during a slow cancel write", async () => {
  const convId = randomUUID();
  const owner = message(convId);
  const entered = Promise.withResolvers<Turn>();
  const release = Promise.withResolvers<void>();
  host.run = (async (_deliver, _start, _ctx, turn) => {
    entered.resolve(turn);
    await release.promise;
  }) satisfies Run;
  await ledger.claim(owner, "device");
  native(owner);
  const ownerTurn = await entered.promise;
  const queued = message(convId, { mode: "queue" });
  await send(queued);
  const successor = message(convId);
  const held = deferred();
  await send(successor);

  const blocked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  host.register = async (namespace: string, key: string, value: RunRecord) => {
    if (namespace !== "runs" || key !== queued.messageId || value.input?.disposition !== "cancelled") return;
    host.register = undefined;
    blocked.resolve();
    await gate.promise;
  };
  const stopping = cancel({ convId }, reply);
  await blocked.promise;
  release.resolve();
  await ticks();
  const next = held.get(successor.messageId)!;
  next.start();
  await ticks();
  gate.resolve();
  await stopping;
  await settle();
  assert.deepEqual([next.turn.replyOptions.abortSignal?.aborted, ownerTurn.replyOptions.abortSignal?.aborted, states(queued.messageId)],
    [false, true, ["waiting", "cancelled"]], "the successor without a mode keeps running");
  next.turn.replyOptions.onAgentRunTerminalOutcome?.("completed");
  await settle();
});

test("R11: a cancel that names a message of another conversation changes nothing", async () => {
  const { owner, end } = await liveRun(randomUUID());
  const queued = message(owner.convId, { mode: "queue" });
  await send(queued);
  const other = randomUUID();
  await cancel({ convId: other, messageId: queued.messageId }, reply);
  await settle();
  assert.deepEqual(replies.map((data) => [data.convId, data.messageId, data.state]), [[other, queued.messageId, "unknown"]]);
  assert.deepEqual([states(queued.messageId), (await runs().lookup(queued.messageId))?.input], [["waiting"], { mode: "queue", disposition: "waiting" }]);
  host.run = ((_deliver, start) => { start(); }) satisfies Run;
  await end();
  assert.deepEqual([dispatched(), states(queued.messageId).at(-1)], [[owner.messageId, queued.messageId], "started"]);
});

test("R9: a follow-up without a mode that never reports back stops holding the Queue after 30 s without a run", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { owner, end } = await liveRun(randomUUID());
  const plain = message(owner.convId);
  deferred();
  await send(plain);
  const queued = message(owner.convId, { mode: "queue" });
  await send(queued);
  host.run = ((_deliver, start) => { start(); }) satisfies Run;
  await end();
  assert.deepEqual([dispatched(), states(queued.messageId)], [[owner.messageId, plain.messageId], ["waiting"]],
    "not released into a backlog OpenClaw may still hold");
  t.mock.timers.tick(30_000);
  await settle();
  assert.deepEqual([dispatched().at(-1), states(queued.messageId).at(-1)], [queued.messageId, "started"]);
});

test("cleanup: a conversation with nothing left is dropped from the module's map, with its controllers", async () => {
  const before = inputs.tracked();
  const { owner, end } = await liveRun(randomUUID());
  const fell = message(owner.convId, { mode: "steer" });
  const plain = message(owner.convId);
  const held = deferred();
  await send(fell);
  await send(plain);
  assert.equal(inputs.tracked(), before + 1);
  await cancel(fell, reply);
  await settle();
  const lifecycle = held.get(fell.messageId)!.turn.replyOptions.turnAdoptionLifecycle!;
  lifecycle.onAbandoned();
  lifecycle.onSettled();
  held.get(plain.messageId)!.turn.replyOptions.onFollowupQueueDisposition?.("queue-cap-old");
  await end();
  assert.deepEqual([states(fell.messageId).at(-1), inputs.tracked()], ["cancelled", before], "cancelled and dropped follow-ups keep nothing behind");
});

test("R2: an eleventh message whose dropped write fails is never reported dropped, so a restart that recovers it contradicts nothing", async () => {
  const { owner, end } = await liveRun(randomUUID());
  const ten = Array.from({ length: 10 }, () => message(owner.convId, { mode: "queue" }));
  for (const m of ten) await send(m);
  const eleventh = message(owner.convId, { mode: "queue" });
  host.register = (namespace: string, key: string, value: RunRecord) => {
    if (namespace === "runs" && key === eleventh.messageId && value.input?.disposition === "dropped") throw new Error("store down");
  };
  await send(eleventh);
  host.register = undefined;
  const told = states(eleventh.messageId);
  const listed = (snapshot(owner.convId, [eleventh.messageId]).data as InputSnapshot).ended.map((entry) => entry.state);
  const next = createLedger({ runs, bootId: "after-r2", now: Date.now, inTranscript: () => "missing", log: { info() {}, warn() {} } });
  const copies: string[] = [];
  await next.load();
  await next.sweep(async (copy) => { copies.push(copy.messageId); });
  await next.idle();
  assert.deepEqual([told, listed, copies.includes(eleventh.messageId)], [["waiting"], [], true],
    "what the store has is a waiting message, and that is all any device was told");
  await cancel({ convId: owner.convId }, reply);
  await end();
});
