import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { beforeEach, test } from "node:test";
import type { Event, InputMode, Message } from "../src/envelope.ts";
import type { RunRecord } from "../src/ledger.ts";
import "./genui-hooks.ts";
import { host } from "./genui-host.js";

const { openLedger } = await import("../src/runs.ts");
const { handleMessage } = await import("../src/conversation.ts");
const { stopTurn } = await import("../src/turns.ts");
const { INPUT_MODES, inputModes, PEER_INFO } = await import("../src/envelope.ts");
const hub = await import("./hub-host.ts");

type Payload = { text?: string; isStatusNotice?: boolean; isError?: boolean };
type Deliver = (payload: Payload, info: { kind: "tool" | "block" | "final" }) => Promise<void>;
type Turn = {
  ctxPayload: { messageId: string; message: Record<string, string>; command?: unknown };
  dispatcherOptions: { typingCallbacks: { onReplyStart(): Promise<void> } };
  replyOptions: Record<string, unknown> & {
    abortSignal?: AbortSignal;
    onFollowupQueueDisposition?(disposition: string): void;
  };
};
type Run = (deliver: Deliver, start: () => void, ctx: Turn["ctxPayload"], turn: Turn) => unknown;

const ctx = { cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1, log: { info() {}, warn() {} } } as never;
const ledger = await openLedger(ctx);
const message = (text = "hi", mode?: InputMode, convId: string = randomUUID()): Message =>
  ({ convId, messageId: randomUUID(), text, ...(mode && { mode }) });
const sent = () => host.sent as Event[];
const kinds = () => sent().map((event) => event.kind);
const states = () => sent().flatMap((event) => event.kind === "input_state" ? [event.data] : []);
const replies = () => sent().flatMap((event) => event.kind === "reply" ? [event.data.text] : []);
const run = (fn: Run) => { host.run = fn; };
const state = (m: Message, value: string, extra: object = {}) => ({ convId: m.convId, messageId: m.messageId, mode: m.mode, state: value, ...extra });
const TODAY = [
  "allowToolLifecycleWhenProgressHidden", "disableBlockStreaming", "onAgentRunStart", "onAgentRunTerminalOutcome", "onItemEvent",
  "onPreparedAgentRunStart", "onQueuedFollowupSettled", "onToolStart", "suppressDefaultToolProgressMessages",
];
const QUEUED_NOTICE = "Your message is queued for a new turn after the current turn finishes. It hasn’t changed the work already in progress.";
const QUEUE_FULL_NOTICES = [
  "This message was not queued because the session queue is full.",
  "Your queued message was dropped because the session queue is full. It hasn’t changed the work already in progress.",
];

async function send(m: Message) {
  await ledger.claim(m);
  await handleMessage(ctx, m);
  await ledger.idle();
}

beforeEach(() => {
  host.calls = [];
  host.sent.length = 0;
  host.queued = false;
  host.dispatched = true;
  host.run = undefined;
});

test("a message without a mode is dispatched as before and gets no input_state", async () => {
  let seen!: Turn;
  run((_deliver, _start, _ctx, turn) => { seen = turn; });
  await send(message("hello"));
  assert.deepEqual(seen.ctxPayload.message, { body: "hello", bodyForAgent: "hello", rawBody: "hello", commandBody: "hello" });
  assert.equal("command" in seen.ctxPayload, false);
  assert.deepEqual(Object.keys(seen.replyOptions).sort(), TODAY);
  assert.deepEqual(kinds(), ["run_started"]);

  host.sent.length = 0;
  host.queued = true;
  run(async (deliver, _start, _ctx, turn) => {
    await turn.dispatcherOptions.typingCallbacks.onReplyStart();
    await deliver({ text: QUEUED_NOTICE, isStatusNotice: true }, { kind: "final" });
    return { deferredToActiveRun: "followup" };
  });
  await send(message("later"));
  assert.deepEqual(kinds(), ["run_started", "typing", "reply", "typing"], "today's early run_started and plain-text notice stay");
  assert.deepEqual(replies(), [QUEUED_NOTICE]);
});

for (const [mode, command] of [["steer", "/steer"], ["queue", "/followup"]] as const) {
  test(`a ${mode} message is routed per message through ${command} and the agent text stays bare`, async () => {
    let seen!: Turn;
    run((_deliver, _start, _ctx, turn) => { seen = turn; });
    const text = "first line\n  second line";
    await send(message(text, mode));
    const body = `${command} ${text}`;
    assert.deepEqual(seen.ctxPayload.message, { body: text, bodyForAgent: text, rawBody: text, commandBody: body });
    assert.deepEqual(seen.ctxPayload.command, { kind: "text-slash", body });
    assert.ok(seen.replyOptions.abortSignal instanceof AbortSignal);
    assert.equal("turnAdoptionLifecycle" in seen.replyOptions, false, "no adoption callback is handed over to report from");
  });
}

test("a control command, an empty text and an attachment-only message are never wrapped", async () => {
  host.queued = true;
  for (const text of ["/status", "/login codex", "!ls", "  /new", "", "  "]) {
    let seen!: Turn;
    run((_deliver, _start, _ctx, turn) => { seen = turn; });
    const m = message(text, "queue");
    await send(m);
    assert.equal(seen.ctxPayload.message.commandBody, text, JSON.stringify(text));
    assert.equal("command" in seen.ctxPayload, false, JSON.stringify(text));
    assert.deepEqual(states().at(-1), state(m, "accepted"), JSON.stringify(text));
  }
});

test("the outcome is sent once, only after the dispatch call returns", async () => {
  for (const [label, result, expected] of [
    ["an own run", undefined, "started"],
    ["a steer", { deferredToActiveRun: "steer" }, "steered"],
    ["a follow-up", { deferredToActiveRun: "followup" }, "queued"],
  ] as const) {
    host.sent.length = 0;
    host.queued = true;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    run(async (_deliver, start, _ctx, turn) => {
      await turn.dispatcherOptions.typingCallbacks.onReplyStart();
      if (!result) start();
      entered.resolve();
      await release.promise;
      return result;
    });
    const m = message("go", "steer");
    const done = send(m);
    await entered.promise;
    assert.deepEqual(states(), [], `${label}: nothing is reported while OpenClaw's callbacks fire and the call is open`);
    release.resolve();
    await done;
    assert.deepEqual(states(), [state(m, expected)], label);
  }
});

test("a follow-up whose own run started before the call returned is started", async () => {
  host.queued = true;
  run((_deliver, start) => { start(); return { deferredToActiveRun: "followup" }; });
  const m = message("go", "queue");
  await send(m);
  assert.deepEqual(states(), [state(m, "started")]);
});

test("an ambiguous result is accepted, never started", async () => {
  host.queued = true;
  const cases: [string, Run, boolean][] = [
    ["an unconfirmed steer", async (deliver) => { await deliver({ text: "The message may not have reached the agent.", isError: true }, { kind: "final" }); }, true],
    ["an unknown deferral", () => ({ deferredToActiveRun: "future" }), true],
    ["no result", () => undefined, true],
    ["not dispatched", () => assert.fail("must not run"), false],
  ];
  for (const [label, fn, dispatched] of cases) {
    host.sent.length = 0;
    host.dispatched = dispatched;
    run(fn);
    const m = message("go", "steer");
    await send(m);
    assert.deepEqual(states(), [state(m, "accepted")], label);
  }
  assert.deepEqual(replies(), [], "the last case delivered nothing");
});

test("an unconfirmed steer keeps OpenClaw's error text in the conversation", async () => {
  host.queued = true;
  run(async (deliver) => { await deliver({ text: "unconfirmed", isError: true }, { kind: "final" }); });
  await send(message("go", "steer"));
  assert.deepEqual(replies(), ["unconfirmed"]);
});

for (const disposition of ["queue-cap", "queue-cap-new"]) {
  test(`a full queue (${disposition}) is a structured dropped with no run_started and no plain-text notice`, async () => {
    host.queued = true;
    run(async (deliver, _start, _ctx, turn) => {
      await turn.dispatcherOptions.typingCallbacks.onReplyStart();
      turn.replyOptions.onFollowupQueueDisposition?.(disposition);
      assert.deepEqual(states(), [], "the disposition callback itself reports nothing");
      for (const text of QUEUE_FULL_NOTICES) await deliver({ text, isStatusNotice: text.startsWith("Your") }, { kind: "final" });
    });
    const m = message("one too many", "queue");
    await send(m);
    assert.deepEqual(states(), [state(m, "dropped", { reason: "queue-full" })]);
    assert.deepEqual(kinds(), ["typing", "input_state", "typing"], "no run_started before or after the dropped event, and no reply");
  });
}

test("OpenClaw's follow-up notices stay out of the conversation; input_state replaces them", async () => {
  host.queued = true;
  run(async (deliver) => {
    await deliver({ text: QUEUED_NOTICE, isStatusNotice: true }, { kind: "final" });
    return { deferredToActiveRun: "followup" };
  });
  const waiting = message("later", "queue");
  await send(waiting);
  assert.deepEqual(kinds(), ["input_state"], "a waiting message sends no reply and no run_started");
  assert.deepEqual(states(), [state(waiting, "queued")]);

  host.sent.length = 0;
  host.queued = false;
  run(async (deliver) => {
    await deliver({ text: "Your followup has started.", isStatusNotice: true }, { kind: "block" });
    await deliver({ text: "Usage: 1k tokens", isStatusNotice: true }, { kind: "final" });
    await deliver({ text: "the answer" }, { kind: "final" });
  });
  const idle = message("now", "queue");
  await send(idle);
  assert.deepEqual(replies(), ["Usage: 1k tokens", "the answer"], "the run's own notices and answer still arrive");
  assert.deepEqual(states(), [state(idle, "started")]);
});

test("a deferred message with a mode sends no run_started when its typing starts", async () => {
  host.queued = true;
  run(async (_deliver, _start, _ctx, turn) => {
    await turn.dispatcherOptions.typingCallbacks.onReplyStart();
    return { deferredToActiveRun: "followup" };
  });
  await send(message("later", "queue"));
  assert.deepEqual(kinds(), ["typing", "input_state", "typing"]);
});

test("Stop interrupts the current run only", async () => {
  const signals = new Map<string, AbortSignal | undefined>();
  const entered = Promise.withResolvers<void>();
  run(async (_deliver, _start, payload, turn) => {
    const signal = turn.replyOptions.abortSignal!;
    signals.set(payload.messageId, signal);
    entered.resolve();
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("This operation was aborted"))));
  });
  const owner = message("work", "steer");
  assert.equal(stopTurn(owner.convId), false, "nothing runs yet: Stop reports failure");
  const ownerDone = send(owner);
  await entered.promise;

  host.queued = true;
  run((_deliver, _start, payload, turn) => {
    signals.set(payload.messageId, turn.replyOptions.abortSignal);
    return { deferredToActiveRun: "followup" };
  });
  const waiting = message("later", "queue", owner.convId);
  await send(waiting);

  assert.equal(stopTurn(owner.convId), true);
  assert.equal(signals.get(owner.messageId)?.aborted, true, "the run owner is interrupted");
  assert.equal(signals.get(waiting.messageId)?.aborted, false, "the waiting follow-up is left to OpenClaw");
  await ownerDone;
  assert.deepEqual(sent().filter((event) => event.kind === "error"), [], "a stopped run is not reported as a failed run");
  assert.equal(stopTurn(owner.convId), false, "the run is over: a second Stop reports failure");
});

test("Stop reports failure for a run whose message carried no mode, and leaves it running", async () => {
  const entered = Promise.withResolvers<Turn>();
  const release = Promise.withResolvers<void>();
  run(async (_deliver, _start, _ctx, turn) => { entered.resolve(turn); await release.promise; });
  const owner = message("work");
  const done = send(owner);
  const turn = await entered.promise;
  assert.equal(stopTurn(owner.convId), false);
  assert.equal("abortSignal" in turn.replyOptions, false);
  release.resolve();
  await done;
});

test("a message with a mode is persisted with it before the handoff", async () => {
  const m = message("keep me", "queue");
  await send(m);
  const calls = host.calls as { kind: string; namespace?: string; value?: RunRecord }[];
  const order = calls.flatMap((call) => call.kind === "dispatch" ? ["dispatch"] : call.namespace === "runs" ? [call.value!.state] : []);
  assert.deepEqual(order, ["accepted", "handed", "dispatch", "started", "settled"]);
  assert.deepEqual(calls.find((call) => call.value?.state === "accepted")?.value?.body, m);
});

test("the host lists input-modes-1; OpenClaw offers steer and queue, Hermes no queue", () => {
  assert.ok(PEER_INFO.capabilities.includes(INPUT_MODES));
  assert.deepEqual(inputModes(false), { openclaw: ["steer", "queue"] });
  assert.deepEqual(inputModes(true), { openclaw: ["steer", "queue"], hermes: ["steer"] });
});

test("the hub ignores a mode from a device that does not list input-modes-1, and sends input_state only to one that does", async () => {
  const claimed: Message[] = [];
  const h = hub.host({ claim: (m) => { claimed.push({ ...m }); return "fresh"; } });
  const old = await h.connect();
  const capable = await h.connect(hub.newDevice());
  await old.send(hub.hello);
  await capable.send({ kind: "peer_info", data: { ...hub.peer, capabilities: [INPUT_MODES] } });
  const { convId } = hub;
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  await old.send({ kind: "message", data: { convId, messageId: a, text: "hi", mode: "queue" } });
  await capable.send({ kind: "message", data: { convId, messageId: b, text: "hi", mode: "queue" } });
  await capable.send({ kind: "message", data: { convId, messageId: c, text: "hi", mode: "collect" } } as never);
  const expected = [{ convId, messageId: a, text: "hi" }, { convId, messageId: b, text: "hi", mode: "queue" }, { convId, messageId: c, text: "hi" }];
  assert.deepEqual(claimed, expected, "the ledger persists what will be dispatched");
  assert.deepEqual(h.messages, expected);

  old.sent.length = 0;
  capable.sent.length = 0;
  const event: Event = { kind: "input_state", data: { convId, messageId: b, mode: "queue", state: "queued" } };
  h.hub.broadcast([event]);
  assert.deepEqual(old.sent, []);
  assert.deepEqual(capable.wire(), [event]);
});
