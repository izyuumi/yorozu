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
type Context = { messageId: string; message: { commandBody: string; body: string }; command?: { kind: string } };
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

function liveRun(convId: string, extra: Partial<Message> = {}) {
  const owner = message(convId, extra);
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
  const wire = (host.sent as { kind: string; data: { messageId?: string; state?: string } }[])
    .filter((event) => event.data.messageId === lost.messageId).map((event) => event.data.state ?? event.kind);
  assert.deepEqual(wire.filter((kind) => kind !== "reply"), ["unknown"], "both wire events: no run_started, and input_state unknown");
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

test("Q6: a media-only queue release stays held while an external run is live, under collect and steer (interrupt is refused, R7)", async () => {
  for (const mode of ["collect", "steer"] as const) {
    const convId = randomUUID();
    const sessionKey = `agent:main:yorozu:direct:owner:thread:${convId}`;
    const harm: string[] = [];
    let live = true;
    host.sessions.set(sessionKey, { queueMode: mode });
    agentEvent({ runId: "outside", stream: "lifecycle", data: { phase: "start" }, sessionKey });
    host.run = () => {
      if (live) harm.push(mode === "steer" ? "steered into the external run" : "folded into another turn");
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

test("Q6: a media-only release that OpenClaw would attach to a run it did not see is refused at admission and held again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const mode of ["queue", "steer"] as const) {
    const harm: string[] = [];
    let live = true;
    host.queued = true;
    host.run = async (deliver: (payload: object, info: object) => Promise<void>, start: () => void, _ctx: unknown, turn: Turn) => {
      const lifecycle = turn.replyOptions.turnAdoptionLifecycle;
      if (!live) return void start();
      if (lifecycle?.onDeferred?.() !== false) {
        harm.push("attached to the other run");
        return { deferredToActiveRun: "followup" };
      }
      lifecycle.onAbandoned();
      lifecycle.onSettled();
      await deliver({ text: "Your message may not have reached the agent.", isError: true }, { kind: "final" });
      return {};
    };
    const media = message(undefined, { mode, text: "", attachments: [{ id: randomUUID(), name: "a.png", mime: "image/png", size: 1 }] });
    const waits = mode === "steer" ? "waiting:steering-unavailable" : "waiting";
    await send(media);
    const held = await runs().lookup(media.messageId);
    assert.deepEqual([dispatched(), states(media.messageId), harm], [[media.messageId], [waits], []], mode);
    assert.deepEqual([held?.state, held?.body, held?.input?.disposition], ["accepted", media, "waiting"], "still the plugin's, with its body");
    await settle();
    assert.deepEqual(dispatched(), [media.messageId], "no retry before the backoff ends");
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual([dispatched(), states(media.messageId)], [[media.messageId, media.messageId], [waits]], "refused again, no second event");
    live = false;
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual([dispatched().length, states(media.messageId), harm], [3, [waits, "started"], []], mode);

    live = true;
    const cancelled = message(undefined, { mode, text: "", attachments: media.attachments });
    await send(cancelled);
    await cancel(cancelled, reply);
    await settle();
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual([states(cancelled.messageId), dispatched().filter((id) => id === cancelled.messageId).length], [[waits, "cancelled"], 1], mode);
    assert.deepEqual((host.sent as Sent[]).filter((event) => event.kind === "reply"), [], "OpenClaw's notice for a refused release stays out of the conversation");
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
    const stopping = cancel({ convId: m.convId }, reply);
    for (let i = 0; i < 20; i++) await setImmediate();
    assert.deepEqual(states(m.messageId), [], "no answer while the worker still holds the copy");
    resume.resolve();
    await stopping;
    await settle();
    controller.abort();
    assert.deepEqual([ran, retryRows()?.has(m.messageId), states(m.messageId)], [[], false, ["cancelled"]], `shutdown ${shutdown}`);
    assert.equal((await runs().lookup(m.messageId))?.input?.disposition, "cancelled");
    host.sent.length = 0;
  }
});

test("Q5: with the requeue marker and the cancel outcome both unwritten, the message does not run after a restart", async () => {
  const rows = () => store({ namespace: "q5" }) as Store<RunRecord>;
  const lines: string[] = [];
  const boot = (bootId: string) => createLedger({
    runs: rows, bootId, now: Date.now, inTranscript: () => "missing",
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
  });
  const copies: Message[] = [];
  const restart = async (bootId: string) => {
    const next = boot(bootId);
    await next.load();
    await next.sweep(async (copy) => { copies.push(copy); });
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

  const m = await claimed();
  host.register = (namespace: string, _key: string, value: RunRecord) => {
    if (namespace === "q5" && (value.requeued || value.input?.disposition === "cancelled")) throw new Error("store down");
  };
  const second = await restart("B");
  assert.deepEqual(copies, [], "no retry copy exists without a confirmed marker");
  assert.ok(lines.includes(`yorozu: turn interrupted ${m.messageId} requeue marker not written`));
  assert.equal(await second.setInput(m.messageId, m.convId, { mode: "queue", disposition: "cancelled" }, "settled"), false);
  assert.equal(second.get(m.messageId)?.state, "interrupted", "memory matches the disk again");
  host.register = undefined;
  await restart("C");
  await restart("D");
  assert.deepEqual(copies, [], "the message does not run after a restart");
  const closed = await rows().lookup(m.messageId);
  assert.deepEqual([closed?.state, closed?.body, closed?.requeued], ["interrupted", undefined, undefined], "owed Interrupted, never requeued");

  const n = await claimed();
  host.register = (namespace: string) => { if (namespace === "q5") throw new Error("store down"); };
  const down = await restart("E");
  assert.deepEqual(copies, [], "nothing runs on a boot that cannot write the marker");
  assert.deepEqual(down.get(n.messageId), await rows().lookup(n.messageId), "memory is what the disk has");
  host.register = undefined;
  await restart("F");
  assert.deepEqual(copies, [n], "a later boot requeues once, after its marker landed");
  assert.equal((await rows().lookup(n.messageId))?.requeued, true);
  await restart("G");
  assert.deepEqual(copies, [n], "never a second requeue");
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

test("snapshot bounds: over 100 entries, the 16 KiB content cap, 50 outcomes per conversation and 50 queried ids", async () => {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  for (let conv = 0; conv < 11; conv++) {
    const convId = randomUUID();
    for (let i = 0; i < 10; i++) await ledger.claim(message(convId, { mode: "queue" }), "device");
  }
  const done = randomUUID();
  const outcomes: string[] = [];
  for (let i = 0; i < 105; i++) {
    const messageId = randomUUID();
    outcomes.push(messageId);
    assert.equal(await ledger.setInput(messageId, done, { mode: "steer", disposition: "cancelled" }, "settled"), true);
  }
  await ledger.idle();

  const open = snapshot().data as InputSnapshot;
  assert.deepEqual([open.convId, open.inputs.length, open.ended.length, open.more], [undefined, 100, 100, true], "one frame, the rest left out");
  assert.ok(bytes(open) <= 64 * 1024, `session open is ${bytes(open)} bytes`);
  assert.ok([...open.inputs, ...open.ended].every((entry) => entry.text === undefined && entry.attachments === undefined && entry.replyTo === undefined));
  assert.deepEqual(open.ended.slice(0, 3).map((entry) => entry.messageId), outcomes.slice(-3).reverse(), "newest outcome first");

  const big = randomUUID();
  const names = Array.from({ length: 32 }, () => ({ id: randomUUID(), name: "n".repeat(255), mime: "m".repeat(255), size: 1 }));
  const shapes: Partial<Message>[] = [
    { text: "x".repeat(40_000) },
    { text: "あ".repeat(20_000) },
    { text: "", attachments: names },
    { text: "y".repeat(40_000), replyTo: { messageId: randomUUID(), text: "q".repeat(5_000) }, attachments: [names[0]!] },
  ];
  const waiting = Array.from({ length: 10 }, (_, i) => message(big, { mode: "queue", ...shapes[i % shapes.length] }));
  for (const m of waiting) await ledger.claim(m, "device");
  await ledger.idle();
  const conversation = snapshot(big).data as InputSnapshot;
  assert.deepEqual(conversation.inputs.map((entry) => [entry.messageId, entry.position, entry.truncated]),
    waiting.map((m, i) => [m.messageId, i + 1, true]), "all ten are listed, each truncated");
  assert.ok(bytes(waiting) > 192 * 1024 && bytes(conversation) < 192 * 1024, `one frame of ${bytes(conversation)} bytes`);
  for (const { text, attachments, replyTo } of conversation.inputs) assert.ok(bytes({ text, attachments, replyTo }) <= 16 * 1024);
  const [ascii, wide, files, quoted] = conversation.inputs;
  assert.match(ascii!.text!, /^x{15000,}$/);
  assert.match(wide!.text!, /^あ{5000,}$/, "cut at a character boundary");
  assert.deepEqual([files!.text, files!.attachments], ["", undefined], "attachments are left out last");
  assert.deepEqual([Buffer.byteLength(quoted!.replyTo!.text!), quoted!.attachments], [1024, [names[0]]], "the quote is cut to 1 KiB first");

  const recent = snapshot(done).data as InputSnapshot;
  assert.deepEqual([recent.inputs, recent.ended.length, recent.more], [[], 50, true]);
  assert.deepEqual(recent.ended.map((entry) => entry.messageId), outcomes.slice(-50).reverse(), "the 50 newest outcomes");

  const unknown = randomUUID();
  const fill = Array.from({ length: 47 }, () => randomUUID());
  const ids = [outcomes[0]!, unknown, outcomes[104]!, ...fill, outcomes[50]!];
  const before = (await runs().entries()).length;
  const answer = snapshot(done, ids).data as InputSnapshot;
  assert.deepEqual(answer.queried, ids.slice(0, 50), "queried repeats the 50 ids the host read, in order");
  assert.deepEqual([answer.ended.map((entry) => entry.messageId), answer.more, answer.inputs], [[outcomes[104], outcomes[0]], undefined, []],
    "exactly the named messages with a record; the 51st id is not read and an unknown id is in neither list");
  assert.deepEqual((snapshot(done, ids.slice(0, 50)).data as InputSnapshot).queried, ids.slice(0, 50));
  assert.equal((await runs().entries()).length, before, "a query writes nothing");
});

test("content cap on the live path: a waiting input_state over 16 KiB is truncated like a snapshot entry", async () => {
  const { owner, end } = liveRun(randomUUID());
  const waiting = message(owner.convId, { mode: "queue", text: "x".repeat(40_000) });
  await send(waiting);
  const [live] = (host.sent as Sent[]).filter((event) => event.kind === "input_state").map((event) => event.data);
  assert.deepEqual([live?.state, live?.truncated, live?.position], ["waiting", true, 1]);
  assert.ok(Buffer.byteLength(JSON.stringify({ text: live?.text })) <= 16 * 1024);
  assert.deepEqual((snapshot(owner.convId).data as InputSnapshot).inputs[0]?.text, live?.text);
  await cancel(waiting, reply);
  await end();
});

test("R9: mixed senders across OpenClaw's cap of 20: the legacy backlog ends exactly as in a legacy-only run, and ten Queue messages each get their own turn", async () => {
  type Held = { id: string; start: () => void; turn: Turn };
  const scenario = async (policy: "new" | "summarize", mixed: boolean) => {
    host.calls = [];
    host.sent.length = 0;
    const { owner, turn: entered, end } = liveRun(randomUUID());
    await entered;
    const backlog: Held[] = [];
    const summary: Held[] = [];
    const lost: string[] = [];
    const folded: string[] = [];
    const own: string[] = [];
    const intoBacklog: string[] = [];
    const queue: Message[] = [];
    const plain: Message[] = [];
    const isQueue = (id: string | undefined) => queue.some((m) => m.messageId === id);
    let busy = true;
    host.queued = true;
    host.run = (_deliver: unknown, start: () => void, context: Context, turn: Turn) => {
      const id = context.messageId;
      if (!busy && !backlog.length && !summary.length) {
        own.push(`${id} ${context.message.commandBody}`);
        start();
        return {};
      }
      if (isQueue(id)) intoBacklog.push(id);
      if (backlog.length >= 20) {
        if (policy === "new") {
          lost.push(id);
          turn.replyOptions.onFollowupQueueDisposition?.("queue-cap-new");
          return {};
        }
        summary.push(backlog.shift()!);
        folded.push(summary.at(-1)!.id);
      }
      backlog.push({ id, start, turn });
      return { deferredToActiveRun: "followup" };
    };
    for (let i = 0; i < 32; i++) {
      const queued = i % 3 === 0 && i < 30;
      if (queued && !mixed) continue;
      const m = queued ? message(owner.convId, { mode: "queue", text: `q${i}` }) : message(owner.convId, { text: `p${i}` });
      (queued ? queue : plain).push(m);
      await send(m);
    }
    assert.deepEqual([queue.length, plain.length], [mixed ? 10 : 0, 22]);
    assert.deepEqual(dispatched(), [owner.messageId, ...plain.map((m) => m.messageId)], "every mode-less message is handed over as today, no Queue message is");
    assert.deepEqual(queue.map((m) => states(m.messageId).at(-1)), queue.map(() => "waiting"));
    assert.deepEqual(plain.flatMap((m) => states(m.messageId)), [], "no input_state for a message without a mode");
    if (mixed) {
      const eleventh = message(owner.convId, { mode: "queue" });
      await send(eleventh);
      assert.deepEqual(states(eleventh.messageId), ["dropped:queue-full"]);
    }

    const drain = async (sources: Held[]) => {
      busy = true;
      sources.at(-1)!.start();
      await settle();
      busy = false;
      for (const source of sources) source.turn.replyOptions.onAgentRunTerminalOutcome?.("completed");
      await settle();
    };
    busy = false;
    await end();
    if (summary.length) await drain(summary.splice(0));
    while (backlog.length) await drain([backlog.shift()!]);
    for (let i = 0; i < 20 && own.length < queue.length; i++) await settle();
    const index = (ids: (string | undefined)[]) => ids.map((id) => plain.findIndex((m) => m.messageId === id)).filter((at) => at >= 0);
    const turns = (host.sent as { kind: string; data: { messageId: string } }[]).filter((event) => event.kind === "run_started").map((event) => event.data.messageId);
    const started = (host.sent as Sent[]).filter((event) => event.kind === "input_state" && event.data.state === "started").map((event) => event.data.messageId);
    return {
      legacy: { ran: index(turns), folded: index(folded), lost: index(lost) }, queue, own, intoBacklog, started,
      ended: queue.flatMap((m) => states(m.messageId).filter((state) => !state.startsWith("waiting") && state !== "started")),
      handed: dispatched().filter(isQueue),
    };
  };
  for (const policy of ["new", "summarize"] as const) {
    const alone = await scenario(policy, false);
    const both = await scenario(policy, true);
    assert.deepEqual(alone.legacy, policy === "new"
      ? { ran: Array.from({ length: 20 }, (_, i) => i), folded: [], lost: [20, 21] }
      : { ran: Array.from({ length: 21 }, (_, i) => i + 1), folded: [0, 1], lost: [] }, `drop ${policy}: OpenClaw's own cap among the mode-less messages`);
    assert.deepEqual(both.legacy, alone.legacy, `drop ${policy}: exactly the legacy messages that survive without any Queue message`);
    assert.deepEqual(both.intoBacklog, [], `drop ${policy}: no Queue message enters a backlog OpenClaw still holds`);
    assert.deepEqual(both.started, both.queue.map((m) => m.messageId), `drop ${policy}: each Queue message starts its own turn, once, in arrival order`);
    assert.deepEqual(both.own, both.queue.map((m) => `${m.messageId} /followup ${m.text}`), `drop ${policy}: released one at a time into an idle conversation`);
    assert.deepEqual(both.ended, [], `drop ${policy}: none is dropped or folded`);
    assert.deepEqual(both.handed, both.queue.map((m) => m.messageId), `drop ${policy}: each is dispatched exactly once`);
  }
});

test("Stop on a mixed backlog withdraws every message that carries a mode and never touches one without", async () => {
  for (const extra of [{}, { mode: "steer" }] as Partial<Message>[]) {
    const label = `owner ${extra.mode ?? "without a mode"}`;
    const { owner, turn, end } = liveRun(randomUUID(), extra);
    await turn;
    const [q1, q2] = [message(owner.convId, { mode: "queue" }), message(owner.convId, { mode: "queue" })];
    const fell = message(owner.convId, { mode: "steer" });
    const [p1, p2] = [message(owner.convId), message(owner.convId)];
    const held = new Map<string, { start: () => void; turn: Turn; commandBody: string }>();
    host.queued = true;
    host.run = (_deliver: unknown, start: () => void, context: Context, t: Turn) => {
      held.set(context.messageId, { start, turn: t, commandBody: context.message.commandBody });
      return { deferredToActiveRun: "followup" };
    };
    for (const m of [q1!, p1!, fell, q2!, p2!]) await send(m);
    assert.deepEqual(dispatched(), [owner.messageId, p1!.messageId, fell.messageId, p2!.messageId], label);
    assert.deepEqual([q1!, q2!, fell].map((m) => states(m.messageId).at(-1)), ["waiting", "waiting", "waiting:steering-unavailable"], label);
    const fallen = held.get(fell.messageId)!.turn.replyOptions;
    fallen.abortSignal!.addEventListener("abort", () => {
      fallen.turnAdoptionLifecycle!.onAbandoned();
      fallen.turnAdoptionLifecycle!.onSettled();
    });

    await cancel({ convId: owner.convId }, reply);
    await settle();
    assert.deepEqual([q1!, q2!, fell].map((m) => states(m.messageId).at(-1)), ["cancelled", "cancelled", "cancelled"], label);
    assert.equal((await turn).replyOptions.abortSignal?.aborted, true, `${label}: the run owner is stopped`);
    for (const p of [p1!, p2!]) {
      const options = held.get(p.messageId)!.turn.replyOptions;
      assert.deepEqual([options.abortSignal?.aborted, options.turnAdoptionLifecycle], [false, undefined], `${label}: a mode-less message is not aborted`);
    }
    await end();
    for (const p of [p1!, p2!]) {
      held.get(p.messageId)!.start();
      await settle();
      held.get(p.messageId)!.turn.replyOptions.onAgentRunTerminalOutcome?.("completed");
      await settle();
    }
    const ran = (host.sent as { kind: string; data: { messageId: string } }[]).filter((event) => event.kind === "run_started").map((event) => event.data.messageId);
    assert.deepEqual(ran, [owner.messageId, p1!.messageId, p2!.messageId], `${label}: both mode-less messages run afterwards, in order`);
    assert.deepEqual(dispatched(), [owner.messageId, p1!.messageId, fell.messageId, p2!.messageId], `${label}: nothing else is dispatched, and no /stop`);
    assert.deepEqual([...held.values()].map((entry) => entry.commandBody), ["hi", "/steer hi", "hi"], label);
    assert.deepEqual((host.sent as Sent[]).filter((event) => event.kind === "reply" || event.kind === "error"), [], `${label}: no acknowledgement reaches the conversation`);
    const records = await Promise.all([q1!, q2!, fell, p1!, p2!].map((m) => runs().lookup(m.messageId)));
    assert.deepEqual(records.map((record) => [record?.state, record?.input?.disposition]), [
      ["settled", "cancelled"], ["settled", "cancelled"], ["settled", "cancelled"], ["settled", undefined], ["settled", undefined],
    ], label);
    host.calls = [];
    host.sent.length = 0;
  }
});

test("rollback: a message without a mode is byte-for-byte what the pre-change path produced", async () => {
  type Deliver = (payload: object, info: object) => Promise<void>;
  type Scenario = { queued: boolean; run: (deliver: Deliver) => unknown; late?: true };
  const scenarios: Record<string, Scenario> = {
    "own turn with a reply": { queued: false, run: async (deliver) => { await deliver({ text: "ok" }, { kind: "final" }); } },
    "deferred steer": { queued: true, run: () => ({ deferredToActiveRun: "steer" }) },
    "deferred follow-up that starts late": { queued: true, run: () => ({ deferredToActiveRun: "followup" }), late: true },
    "dispatch failure": { queued: true, run: () => { throw new Error("boom"); } },
  };
  for (const [label, scenario] of Object.entries(scenarios)) {
    const trace = async (via: "direct" | "admit") => {
      host.calls = [];
      host.sent.length = 0;
      host.notifications.length = 0;
      const m = message();
      let context!: Context;
      let captured!: Turn;
      let begin!: () => void;
      host.queued = scenario.queued;
      host.run = (deliver: Deliver, start: () => void, seen: Context, turn: Turn) => {
        context = seen;
        captured = turn;
        begin = start;
        return scenario.run(deliver);
      };
      await ledger.claim(m, "device");
      if (via === "direct") await handleMessage(ctx, m);
      else admit(m, (dispatch) => handleMessage(ctx, m, 0, undefined, dispatch));
      await settle();
      if (scenario.late) {
        begin();
        await settle();
        captured.replyOptions.onAgentRunTerminalOutcome?.("completed");
        await settle();
      }
      const ids = new Map<string, string>();
      const text = JSON.stringify({
        context, sent: host.sent, calls: host.calls, notifications: host.notifications, record: await runs().lookup(m.messageId),
      }, (key, value: unknown) => key === "at" || key === "ts" || key === "timestamp" ? 0 : value)
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => ids.get(id) ?? ids.set(id, `#${ids.size}`).get(id)!);
      return { text, options: Object.keys(captured.replyOptions).sort() };
    };
    const before = await trace("direct");
    const after = await trace("admit");
    assert.equal(after.text, before.text, label);
    assert.deepEqual(after.options.filter((key) => !before.options.includes(key)), ["abortSignal", "onFollowupQueueDisposition"],
      `${label}: the only additions are the Stop handle and the queue-cap observer`);
    assert.deepEqual(before.options.filter((key) => !after.options.includes(key)), [], label);
    assert.ok(before.text.includes('"kind":"dispatch"') && !after.text.includes('"input"'), label);
  }
});
