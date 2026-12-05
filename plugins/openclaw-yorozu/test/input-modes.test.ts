import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { InputState, Message } from "../src/envelope.ts";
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
const { admit, agentEvent, cancel, snapshot, stateOf } = await import("../src/inputs.ts");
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
type Context = { message: { commandBody: string; body: string }; command?: { kind: string } };
type Sent = { kind: string; data: InputState };

const store = yorozuRuntime.getRuntime().state.openKeyedStore;
const runs = (): Store<RunRecord> => store({ namespace: "runs" });
const retryRows = () => host.stores.get("retry") as Map<string, unknown> | undefined;
const ctx = { cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1, log: { info() {}, warn() {} } } as never;
const ledger = await openLedger(ctx);
const settle = async () => {
  for (let i = 0; i < 20; i++) await setImmediate();
  await ledger.idle();
  for (let i = 0; i < 5; i++) await setImmediate();
};
const message = (convId = randomUUID(), extra: Partial<Message> = {}): Message =>
  ({ convId, messageId: randomUUID(), text: "hi", ...extra });
const states = (messageId?: string) => (host.sent as Sent[])
  .filter((event) => event.kind === "input_state" && (!messageId || event.data.messageId === messageId))
  .map(({ data }) => data.reason ? `${data.state}:${data.reason}` : data.state);
const dispatched = () => host.calls.flatMap((call: { kind: string; messageId?: string }) => call.kind === "dispatch" ? [call.messageId] : []);
const replies: InputState[] = [];
const reply = (events: { data: unknown }[]) => { replies.push(...events.map((event) => event.data as InputState)); };

async function send(m: Message) {
  await ledger.claim(m, "device");
  admit(m, (dispatch) => handleMessage(ctx, m, 0, undefined, dispatch));
  await settle();
}

function liveRun(convId: string) {
  const owner = message(convId);
  const entered = Promise.withResolvers<Turn>();
  const release = Promise.withResolvers<void>();
  host.queued = false;
  host.run = async (_deliver: unknown, _start: unknown, _ctx: unknown, turn: Turn) => {
    entered.resolve(turn);
    await release.promise;
  };
  const done = send(owner);
  return { owner, turn: entered.promise, async end() { release.resolve(); await done; await settle(); } };
}

beforeEach(() => {
  host.calls = [];
  host.sent.length = 0;
  host.register = undefined;
  host.deleted = undefined;
  host.queued = false;
  host.dispatched = true;
  host.run = undefined;
  host.runStart = undefined;
  replies.length = 0;
});

test("a message without a mode gets today's events, no input_state and no input record", async () => {
  const m = message();
  let seen!: Context;
  let options!: Turn["replyOptions"];
  host.run = (_deliver: unknown, _start: unknown, context: Context, turn: Turn) => { seen = context; options = turn.replyOptions; };
  await send(m);
  assert.deepEqual(states(), []);
  assert.equal(seen.message.commandBody, "hi");
  assert.equal(seen.command, undefined);
  assert.equal(options.turnAdoptionLifecycle, undefined);
  assert.deepEqual(host.sent.map((event: Sent) => event.kind), ["run_started"]);
  const record = await runs().lookup(m.messageId);
  assert.deepEqual([record?.state, record?.input], ["settled", undefined]);
});

test("steer and queue map to /steer and /followup with a bare body, and control commands are not wrapped", async () => {
  const seen: Context[] = [];
  host.run = (_deliver: unknown, _start: unknown, context: Context) => { seen.push(context); };
  for (const m of [message(undefined, { mode: "steer" }), message(undefined, { mode: "queue" }),
    message(undefined, { mode: "steer", text: "/stop" }), message(undefined, { mode: "queue", text: "/status now" })]) await send(m);
  assert.deepEqual(seen.map((context) => [context.message.commandBody, context.message.body, context.command?.kind]), [
    ["/steer hi", "hi", "text-slash"], ["/followup hi", "hi", "text-slash"], ["/stop", "/stop", undefined], ["/status now", "/status now", undefined],
  ]);
  assert.deepEqual(states(), ["started", "started", "started", "started"], "each own run start is reported");
});

test("Q3: an indeterminate steer is unknown, never started, and a queue-cap refusal is dropped", async () => {
  const { owner, end } = liveRun(randomUUID());
  const lost = message(owner.convId, { mode: "steer" });
  host.queued = true;
  host.run = async (deliver: (payload: object, info: object) => Promise<void>) => {
    await deliver({ text: "Your message may not have reached the agent.", isError: true }, { kind: "final" });
    return {};
  };
  await send(lost);
  assert.deepEqual(states(lost.messageId), ["unknown"]);
  assert.equal((await runs().lookup(lost.messageId))?.input?.disposition, "unknown");
  await cancel(lost, reply);
  assert.deepEqual(replies.map((data) => data.state), ["unknown"], "a cancel is not answered Already started");

  const refused = message(owner.convId, { mode: "steer" });
  host.run = (_deliver: unknown, _start: unknown, _ctx: unknown, turn: Turn) => {
    turn.replyOptions.onFollowupQueueDisposition?.("queue-cap");
    return {};
  };
  await send(refused);
  assert.deepEqual(states(refused.messageId), ["dropped:queue-full"]);
  await end();
});

test("serial admission: queue messages wait in the host, release one at a time, and cancel is confirmed first", async () => {
  const { owner, end } = liveRun(randomUUID());
  const [a, b, c] = [1, 2, 3].map(() => message(owner.convId, { mode: "queue" }));
  for (const m of [a!, b!, c!]) await send(m);
  assert.deepEqual(dispatched(), [owner.messageId], "nothing is handed over while the run is live");
  assert.deepEqual((host.sent as Sent[]).filter((e) => e.kind === "input_state").map((e) => [e.data.state, e.data.position, e.data.text]),
    [["waiting", 1, "hi"], ["waiting", 2, "hi"], ["waiting", 3, "hi"]]);

  host.register = (_namespace: string, key: string) => { if (key === b!.messageId) throw new Error("store down"); };
  await cancel(b!, reply);
  await settle();
  assert.deepEqual(states(b!.messageId), ["waiting", "unknown"], "a failed write is never answered cancelled");
  host.register = undefined;
  await cancel(b!, reply);
  await settle();
  assert.deepEqual(states(b!.messageId), ["waiting", "unknown", "cancelled"]);
  assert.deepEqual(states(c!.messageId), ["waiting", "waiting"], "the one behind moves up");

  const second = Promise.withResolvers<void>();
  host.run = (_deliver: unknown, _start: unknown, context: Context) => context.message.body === "hi" ? second.promise : undefined;
  await end();
  assert.deepEqual(dispatched(), [owner.messageId, a!.messageId], "only the head is released");
  assert.deepEqual(states(a!.messageId), ["waiting", "started"]);
  second.resolve();
  await settle();
  await settle();
  assert.deepEqual(dispatched(), [owner.messageId, a!.messageId, c!.messageId]);
  assert.deepEqual((await runs().lookup(b!.messageId))?.input, { mode: "queue", disposition: "cancelled" });
});

test("Q7: a single claimed follow-up cancelled late is answered by its actual run start", async () => {
  const { owner, end } = liveRun(randomUUID());
  const input = message(owner.convId, { mode: "steer" });
  let start!: () => void;
  let queued!: Turn;
  host.queued = true;
  host.run = (_deliver: unknown, callback: () => void, _ctx: unknown, turn: Turn) => {
    start = callback;
    queued = turn;
    return { deferredToActiveRun: "followup" };
  };
  await send(input);
  assert.deepEqual(states(input.messageId), ["waiting:steering-unavailable"]);
  await cancel(input, reply);
  await settle();
  assert.equal(queued.replyOptions.abortSignal?.aborted, true, "the abort follows the confirmed pending write");
  assert.deepEqual((await runs().lookup(input.messageId))?.input?.cancel, true);
  queued.replyOptions.turnAdoptionLifecycle?.onAdopted();
  start();
  await settle();
  assert.deepEqual(states(input.messageId), ["waiting:steering-unavailable", "started"], "no cancelled and no guess");
  queued.replyOptions.onAgentRunTerminalOutcome?.("completed");
  await end();
});

test("Q7: a steer cancelled while its injection receipt is pending is answered by the confirmed result", async () => {
  for (const [result, expected] of [[{ deferredToActiveRun: "steer" }, "steered"], [{}, "unknown"]] as const) {
    const { owner, end } = liveRun(randomUUID());
    const input = message(owner.convId, { mode: "steer" });
    const receipt = Promise.withResolvers<object>();
    host.queued = true;
    host.run = () => receipt.promise;
    await send(input);
    await cancel(input, reply);
    await settle();
    assert.deepEqual(states(input.messageId), [], "nothing is answered while the receipt is pending");
    receipt.resolve(result);
    await settle();
    await end();
    assert.deepEqual(states(input.messageId), [expected]);
  }
});

test("a waiting follow-up withdrawn by OpenClaw is cancelled only after onAbandoned and onSettled", async () => {
  const { owner, end } = liveRun(randomUUID());
  const input = message(owner.convId, { mode: "steer" });
  let queued!: Turn;
  host.queued = true;
  host.run = (_deliver: unknown, _start: unknown, _ctx: unknown, turn: Turn) => {
    queued = turn;
    return { deferredToActiveRun: "followup" };
  };
  await send(input);
  await cancel(input, reply);
  await settle();
  assert.deepEqual(states(input.messageId), ["waiting:steering-unavailable"]);
  queued.replyOptions.turnAdoptionLifecycle?.onAbandoned();
  queued.replyOptions.turnAdoptionLifecycle?.onSettled();
  await settle();
  assert.deepEqual(states(input.messageId), ["waiting:steering-unavailable", "cancelled"]);
  await end();
});

test("Stop withdraws moded waiting messages, aborts the run owner and leaves messages without a mode", async () => {
  const { owner, turn, end } = liveRun(randomUUID());
  const queued = message(owner.convId, { mode: "queue" });
  const plain = message(owner.convId);
  await send(queued);
  let plainTurn!: Turn;
  host.queued = true;
  host.run = (_deliver: unknown, _start: unknown, _ctx: unknown, t: Turn) => { plainTurn = t; return { deferredToActiveRun: "followup" }; };
  await send(plain);
  await cancel({ convId: owner.convId }, reply);
  await settle();
  assert.deepEqual(states(queued.messageId), ["waiting", "cancelled"]);
  assert.equal((await turn).replyOptions.abortSignal?.aborted, true);
  assert.equal(plainTurn.replyOptions.abortSignal?.aborted, false);
  assert.ok(!dispatched().includes(queued.messageId));
  assert.ok(!host.calls.some((call: { kind: string; messageId?: string }) => call.kind === "dispatch" && !call.messageId), "no /stop is dispatched");
  await end();
});

test("Q6: a media-only queue release stays held while an external run is live, under collect and interrupt", async () => {
  for (const mode of ["collect", "interrupt"] as const) {
    const convId = randomUUID();
    const sessionKey = `agent:main:yorozu:direct:owner:thread:${convId}`;
    const harm: string[] = [];
    let live = true;
    agentEvent({ runId: "outside", stream: "lifecycle", data: { phase: "start" }, sessionKey });
    host.run = () => {
      if (live) harm.push(mode === "interrupt" ? "aborted the external run" : "folded into another turn");
    };
    const media = message(convId, { mode: "queue", text: "", attachments: [{ id: randomUUID(), name: "a.png", mime: "image/png", size: 1 }] });
    await send(media);
    assert.deepEqual([dispatched(), states(media.messageId)], [[], ["waiting"]], mode);
    live = false;
    agentEvent({ runId: "outside", stream: "lifecycle", data: { phase: "end" }, sessionKey });
    await settle();
    assert.deepEqual([dispatched(), states(media.messageId), harm], [[media.messageId], ["waiting", "started"], []], mode);
    host.calls = [];
    host.sent.length = 0;
  }
});

test("Q4: Stop withdraws a recovered message while the retry worker is paused right after its delete", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const shutdown of [false, true]) {
    const m = message(undefined, { mode: "queue" });
    await ledger.claim(m, "device");
    await requeue(m);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    host.deleted = async (namespace: string, key: string) => {
      if (namespace !== "retry" || key !== m.messageId) return;
      host.deleted = undefined;
      paused.resolve();
      await resume.promise;
    };
    const controller = new AbortController();
    const ran: string[] = [];
    runParked(controller.signal, (parked) => ran.push(parked.messageId));
    t.mock.timers.tick(5_000);
    await paused.promise;
    if (shutdown) controller.abort();
    await cancel({ convId: m.convId }, reply);
    resume.resolve();
    await settle();
    controller.abort();
    assert.deepEqual([ran, retryRows()?.has(m.messageId), states(m.messageId)], [[], false, ["cancelled"]], `shutdown ${shutdown}`);
    assert.equal((await runs().lookup(m.messageId))?.input?.disposition, "cancelled");
    host.sent.length = 0;
  }
});

test("Q5: with the requeue marker and the cancel outcome both unwritten, nothing runs unconfirmed or twice", async () => {
  const rows = () => store({ namespace: "q5" }) as Store<RunRecord>;
  const lines: string[] = [];
  const boot = (bootId: string) => createLedger({
    runs: rows, bootId, now: Date.now, inTranscript: () => "missing",
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
  });
  const m = message(undefined, { mode: "queue" });
  const first = boot("A");
  await first.load();
  await first.claim(m, "device");
  await first.idle();

  const queuedCopies: Message[] = [];
  const second = boot("B");
  await second.load();
  host.register = (namespace: string) => { if (namespace === "q5") throw new Error("store down"); };
  await second.sweep(async (copy) => { queuedCopies.push(copy); });
  assert.deepEqual(queuedCopies, [], "no retry copy exists without a confirmed marker");
  assert.equal(await second.setInput(m.messageId, m.convId, { mode: "queue", disposition: "cancelled" }, "settled"), false);
  assert.deepEqual(second.get(m.messageId)?.input, { mode: "queue", disposition: "waiting" }, "memory matches the disk again");
  host.register = undefined;

  const third = boot("C");
  await third.load();
  await third.sweep(async (copy) => { queuedCopies.push(copy); });
  await third.idle();
  assert.deepEqual(queuedCopies, [m], "requeued once, after the marker landed");
  assert.equal((await rows().lookup(m.messageId))?.requeued, true);
  const fourth = boot("D");
  await fourth.load();
  await fourth.sweep(async (copy) => { queuedCopies.push(copy); });
  assert.deepEqual(queuedCopies, [m], "never a second requeue");
});

test("Q9: a waiting message's payload is in the ledger before the sweep, and the restart rows hold", async () => {
  const rows = () => store({ namespace: "q9" }) as Store<RunRecord>;
  const boot = (bootId: string) => createLedger({
    runs: rows, bootId, now: Date.now, inTranscript: () => "missing", log: { info() {}, warn() {} },
  });
  const attachments = [{ id: randomUUID(), name: "a.png", mime: "image/png", size: 1 }];
  const waiting = message(undefined, { mode: "queue", text: "later", attachments });
  const pending = message(undefined, { mode: "steer" });
  const first = boot("A");
  await first.load();
  await first.claim(waiting, "device");
  await first.claim(pending, "device");
  await first.handing(pending.messageId, pending.convId);
  await first.setInput(pending.messageId, pending.convId, { mode: "steer", disposition: "waiting", cancel: true }, undefined, { requeued: true });
  await first.idle();
  assert.equal((await rows().lookup(pending.messageId))?.body, undefined, "a pending cancel drops its body");

  const second = boot("B");
  await second.load();
  assert.deepEqual(second.get(waiting.messageId)?.body, waiting, "ledger-level check before the sweep");
  const copies: Message[] = [];
  await second.sweep(async (copy) => { copies.push(copy); });
  await second.idle();
  assert.deepEqual(copies, [waiting], "requeued once with its mode");
  const kept = await rows().lookup(waiting.messageId);
  assert.deepEqual([kept?.requeued, kept?.body, kept?.input], [true, waiting, { mode: "queue", disposition: "waiting" }]);
  const swept = await rows().lookup(pending.messageId);
  assert.deepEqual([swept?.state, swept?.input], ["settled", { mode: "steer", disposition: "unknown" }], "a pending cancel never runs");
});

test("snapshots: waiting content per conversation, outcomes, and at most 50 queried ids", async () => {
  const { owner, end } = liveRun(randomUUID());
  const waiting = message(owner.convId, { mode: "queue", text: "x".repeat(40_000) });
  await send(waiting);
  const conversation = snapshot(owner.convId).data as { inputs: InputState[]; ended: InputState[] };
  assert.deepEqual(conversation.inputs.map((entry) => [entry.messageId, entry.position, entry.truncated]), [[waiting.messageId, 1, true]]);
  assert.ok(Buffer.byteLength(JSON.stringify(conversation.inputs[0])) < 17 * 1024);
  const open = snapshot().data as { inputs: InputState[] };
  assert.equal(open.inputs.find((entry) => entry.messageId === waiting.messageId)?.text, undefined, "session open carries no content");
  const ids = Array.from({ length: 51 }, () => randomUUID());
  const before = (await runs().entries()).length;
  const answer = snapshot(owner.convId, [waiting.messageId, ...ids]).data as { queried: string[]; ended: InputState[] };
  assert.deepEqual([answer.queried.length, answer.queried.includes(ids[50]!), answer.ended], [50, false, []]);
  assert.equal((await runs().entries()).length, before, "a query writes nothing");
  assert.equal(stateOf(waiting.messageId)?.kind, "input_state");

  await cancel({ convId: owner.convId, messageId: ids[0]! }, reply);
  assert.deepEqual(replies.map((data) => [data.state, data.mode]), [["unknown", undefined]], "an id the ledger does not have");
  assert.deepEqual((await runs().lookup(ids[0]!))?.input, { disposition: "unknown" }, "and the answer is recorded");
  await cancel(waiting, reply);
  await end();
});
