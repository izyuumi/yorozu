import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import type { Event, InputMode, Message } from "../src/envelope.ts";
import type { RunRecord } from "../src/ledger.ts";
import "./genui-hooks.ts";
import { host, offerCommandAuthorization } from "./genui-host.js";

const { openLedger } = await import("../src/runs.ts");
const { createLedger } = await import("../src/ledger.ts");
const { commandsAllowed, handleMessage, hostModes, loadInputStates, reportInput } = await import("../src/conversation.ts");
const { stopTurn } = await import("../src/turns.ts");
const { INPUT_MODES, inputModes, PEER_INFO, SESSION_REPORT } = await import("../src/envelope.ts");
const hub = await import("./hub-host.ts");

type Payload = { text?: string; isStatusNotice?: boolean; isError?: boolean; mediaUrls?: string[] };
type Deliver = (payload: Payload, info: { kind: "tool" | "block" | "final" }) => Promise<void>;
type Turn = {
  ctxPayload: { messageId: string; message: Record<string, string>; command?: unknown; media: unknown[] };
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
  "abortSignal", "allowToolLifecycleWhenProgressHidden", "disableBlockStreaming", "onAgentRunStart", "onAgentRunTerminalOutcome", "onItemEvent",
  "onPreparedAgentRunStart", "onQueuedFollowupAdmitted", "onQueuedFollowupSettled", "onToolStart", "suppressDefaultToolProgressMessages",
];
const QUEUED_NOTICE = "Your message is queued for a new turn after the current turn finishes. It hasn’t changed the work already in progress.";
const QUEUE_FULL_NOTICES = [
  "This message was not queued because the session queue is full.",
  "Your queued message was dropped because the session queue is full. It hasn’t changed the work already in progress.",
];

async function send(m: Message, context = ctx) {
  await ledger.claim(m, "device");
  await handleMessage(context, m);
  await ledger.idle();
}

const runRows = () => host.stores.get("runs") as Map<string, RunRecord>;
const ticks = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

function restartedLedger(rows = runRows()) {
  return createLedger({
    runs: () => ({
      entries: async () => [...rows].map(([key, value]) => ({ key, value })),
      register: async (key: string, value: RunRecord) => void rows.set(key, value),
      lookup: async (key: string) => rows.get(key),
      delete: async (key: string) => rows.delete(key),
    }) as never,
    now: () => Date.now(), bootId: `next-${randomUUID()}`, log: { info() {}, warn() {} }, inTranscript: () => "missing",
  });
}

async function redispatchedAfterRestart(rows = runRows()) {
  const requeued: string[] = [];
  const next = restartedLedger(rows);
  await next.load();
  await next.sweep(async (m) => { requeued.push(m.messageId); });
  await next.idle();
  return requeued;
}

beforeEach(() => {
  host.calls = [];
  host.sent.length = 0;
  host.queued = false;
  host.dispatched = true;
  host.run = undefined;
  host.files = undefined;
  host.register = undefined;
  host.stores.get("runs")?.clear();
});

test("a message without a mode is dispatched as before, plus an abort signal for Stop, and gets no input_state", async () => {
  let seen!: Turn;
  run((_deliver, _start, _ctx, turn) => { seen = turn; });
  await send(message("hello"));
  assert.deepEqual(seen.ctxPayload.message, { body: "hello", bodyForAgent: "hello", rawBody: "hello", commandBody: "hello" });
  assert.equal("command" in seen.ctxPayload, false);
  assert.deepEqual(Object.keys(seen.replyOptions).sort(), TODAY, "the abort signal is the only addition");
  assert.equal(seen.replyOptions.abortSignal?.aborted, false);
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
    assert.equal(seen.replyOptions.queueModeOverride, command.slice(1), "the override rides with the command, for a host whose command adds none");
    assert.equal("turnAdoptionLifecycle" in seen.replyOptions, false, "no adoption callback is handed over to report from");
  });

  test(`a ${mode} message a command would alter keeps its exact text and takes the mode as a per-message override`, async () => {
    for (const text of ["C:\\new\\notes", "  indented", "trailing \n", ":smile: hi", "", "  "]) {
      let seen!: Turn;
      run((_deliver, _start, _ctx, turn) => { seen = turn; });
      await send(message(text, mode));
      const label = JSON.stringify(text);
      assert.deepEqual(seen.ctxPayload.message, { body: text, bodyForAgent: text, rawBody: text, commandBody: text }, label);
      assert.equal("command" in seen.ctxPayload, false, label);
      assert.equal(seen.replyOptions.queueModeOverride, command.slice(1), label);
    }
  });
}

test("a control command is dispatched unchanged, with no command and no override", async () => {
  host.queued = true;
  for (const text of ["/status", "/login codex", "!ls", "  /new", "/followup later"]) {
    let seen!: Turn;
    run((_deliver, _start, _ctx, turn) => { seen = turn; });
    const m = message(text, "queue");
    await send(m);
    assert.equal(seen.ctxPayload.message.commandBody, text, JSON.stringify(text));
    assert.equal("command" in seen.ctxPayload, false, JSON.stringify(text));
    assert.equal("queueModeOverride" in seen.replyOptions, false, JSON.stringify(text));
    assert.deepEqual(states().at(-1), state(m, "accepted"), JSON.stringify(text));
  }
});

test("an attachment-only queue message keeps its file, is queued by override, and leaves the running turn alone on an interrupt host", async () => {
  const interrupt = { ...(ctx as object), cfg: { messages: { queue: { mode: "interrupt" } } } } as never;
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  run(async (_deliver, _start, _ctx, turn) => { entered.resolve(turn.replyOptions.abortSignal!); await release.promise; });
  const owner = message("work");
  const ownerDone = send(owner, interrupt);
  const incumbent = await entered.promise;

  host.queued = true;
  host.files = [{ id: randomUUID(), name: "photo.jpg", mime: "image/jpeg", path: "/tmp/photo.jpg" }];
  let seen!: Turn;
  run((_deliver, _start, _ctx, turn) => { seen = turn; return { deferredToActiveRun: "followup" }; });
  const photo: Message = { ...message("", "queue", owner.convId), attachments: [{ id: host.files[0].id, name: "photo.jpg", mime: "image/jpeg", size: 3 }] };
  await send(photo, interrupt);
  assert.equal(seen.replyOptions.queueModeOverride, "followup", "OpenClaw's follow-up mode replaces the host's interrupt for this message");
  assert.equal("command" in seen.ctxPayload, false);
  assert.equal(seen.ctxPayload.message.bodyForAgent, "");
  assert.deepEqual(seen.ctxPayload.media, [{ path: "/tmp/photo.jpg", contentType: "image/jpeg", fileName: "photo.jpg", messageId: photo.messageId }], "the file goes with it");
  assert.equal(incumbent.aborted, false, "the running turn is not interrupted");
  assert.deepEqual(states(), [state(photo, "queued")]);
  assert.deepEqual(sent().filter((event) => event.kind === "error"), []);
  release.resolve();
  await ownerDone;
});

test("a steer for a run that is still preparing carries the steer override, so an interrupt host does not interrupt it", async (t) => {
  const interrupt = { ...(ctx as object), cfg: { messages: { queue: { mode: "interrupt" } } } } as never;
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const incumbent = new AbortController();
  host.queued = true;
  run(async () => { preparing.resolve(); await release.promise; });
  const owner = message("work");
  const ownerDone = send(owner, interrupt);
  await preparing.promise;

  let seen!: Turn;
  run((_deliver, _start, _ctx, turn) => {
    seen = turn;
    const effective = turn.replyOptions.queueModeOverride ?? "interrupt";
    if (effective === "interrupt") incumbent.abort();
    return { deferredToActiveRun: "followup" };
  });
  const nudge = message("use the other file", "steer", owner.convId);
  await send(nudge, interrupt);
  assert.deepEqual(seen.ctxPayload.command, { kind: "text-slash", body: "/steer use the other file" });
  assert.equal(seen.replyOptions.queueModeOverride, "steer", "OpenClaw's /steer adds its own override only for an owner it can inject into");
  assert.equal(incumbent.signal.aborted, false, "the preparing owner survives");
  assert.deepEqual(states(), [state(nudge, "queued")]);
  release.resolve();
  await ownerDone;
});

test("a host without resolveCommandAuthorizationAsync still loads and takes mode-less sends; it offers steer only and wraps nothing", async (t) => {
  offerCommandAuthorization(false);
  t.after(() => offerCommandAuthorization(true));
  assert.deepEqual(await hostModes({} as never, "default"), ["steer"]);
  assert.equal(await commandsAllowed({} as never, "default"), false);

  let seen!: Turn;
  run((_deliver, _start, _ctx, turn) => { seen = turn; });
  await send(message("hello"));
  assert.deepEqual(kinds(), ["run_started"], "a mode-less send is untouched");
  assert.equal(seen.ctxPayload.message.commandBody, "hello");

  await send(message("later please", "queue"));
  assert.equal("command" in seen.ctxPayload, false, "no command on a host that cannot say whether it is allowed");
  assert.equal(seen.replyOptions.queueModeOverride, "followup");
  assert.doesNotMatch(
    readFileSync(new URL("../src/conversation.ts", import.meta.url), "utf8"), /import\s*\{[^}]*resolveCommandAuthorizationAsync/,
    "an optional export is read from the namespace: a static named import would fail to link on a host without it",
  );
});

test("a host without the followup command has no per-message queue override: Queue is not offered and not wrapped", async (t) => {
  t.after(() => { host.chatCommands = undefined; host.claimThrows = false; });
  assert.deepEqual(await hostModes({} as never, "default"), ["steer", "queue"]);
  assert.deepEqual(await hostModes({ commands: { allowFrom: { yorozu: [] } } } as never, "default"), []);
  host.claimThrows = true;
  assert.deepEqual(await hostModes({} as never, "default"), ["steer"], "a command list that cannot be read offers no Queue");
  host.claimThrows = false;
  host.chatCommands = [{ key: "steer", textAliases: ["/steer", "/tell"] }];
  assert.deepEqual(await hostModes({} as never, "default"), ["steer"]);
  assert.deepEqual(inputModes(await hostModes({} as never, "default"), true), { openclaw: ["steer"], hermes: ["steer"] });

  let seen!: Turn;
  run((_deliver, _start, _ctx, turn) => { seen = turn; });
  await send(message("later please", "queue"));
  assert.equal("command" in seen.ctxPayload, false, "no /followup for a host that has no such command");
  await send(message("this way", "steer"));
  assert.deepEqual(seen.ctxPayload.command, { kind: "text-slash", body: "/steer this way" });
});

test("a host whose commands.allowFrom denies the channel generates no command and offers no modes", async () => {
  const denied = { commands: { allowFrom: { yorozu: [] } } };
  assert.equal(await commandsAllowed(denied as never, "default"), false);
  assert.equal(await commandsAllowed({ commands: { allowFrom: { "*": ["someone"], yorozu: ["*"] } } } as never, "default"), true);
  assert.equal(await commandsAllowed({} as never, "default"), true);

  host.queued = true;
  let seen!: Turn;
  run((_deliver, _start, _ctx, turn) => { seen = turn; return { deferredToActiveRun: "followup" }; });
  const m = message("later please", "queue");
  await send(m, { ...(ctx as object), cfg: denied } as never);
  assert.equal(seen.ctxPayload.message.commandBody, "later please", "no /followup OpenClaw would silently reject");
  assert.equal("command" in seen.ctxPayload, false);
  assert.equal(seen.replyOptions.queueModeOverride, "followup");
  assert.deepEqual(states(), [state(m, "queued")]);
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

test("an unconfirmed steer keeps OpenClaw's error text in the conversation and sends no run_started", async () => {
  host.queued = true;
  run(async (deliver, _start, _ctx, turn) => {
    await turn.dispatcherOptions.typingCallbacks.onReplyStart();
    await deliver({ text: "unconfirmed", isError: true }, { kind: "final" });
  });
  const m = message("go", "steer");
  await send(m);
  assert.deepEqual(replies(), ["unconfirmed"]);
  assert.deepEqual(kinds(), ["typing", "reply", "input_state", "typing"], "the explanation is not evidence of an own run");
  assert.deepEqual(states(), [state(m, "accepted")]);
});

for (const timing of ["before", "after"] as const) {
  test(`a queued message evicted ${timing} the dispatch call returns is settled and never resubmitted after a restart`, async () => {
    host.queued = true;
    let seen!: Turn;
    run((_deliver, _start, _ctx, turn) => {
      seen = turn;
      if (timing === "before") turn.replyOptions.onFollowupQueueDisposition?.("queue-cap-old");
      return { deferredToActiveRun: "followup" };
    });
    const m = message("pushed out", "queue");
    await send(m);
    if (timing === "after") {
      assert.deepEqual(states(), [state(m, "queued")]);
      seen.replyOptions.onFollowupQueueDisposition?.("queue-cap-old");
      await ledger.idle();
      await ticks();
      assert.deepEqual(states(), [state(m, "queued"), state(m, "dropped", { reason: "queue-evicted" })], "the device is told it no longer waits");
    } else assert.deepEqual(states(), [state(m, "dropped", { reason: "queue-full" })]);
    assert.equal(runRows().get(m.messageId)?.state, "settled");
    assert.deepEqual(await redispatchedAfterRestart(), [], "the restart sweep does not run a message OpenClaw dropped");
    assert.equal(kinds().includes("run_started"), false);
  });
}

test("a queued eviction is recovered by its device after reconnect even before outcome delivery", async (t) => {
  const writingOutcome = Promise.withResolvers<void>();
  const releaseOutcome = Promise.withResolvers<void>();
  t.after(() => releaseOutcome.resolve());
  let seen!: Turn;
  host.queued = true;
  run((_deliver, _start, _ctx, turn) => {
    seen = turn;
    return { deferredToActiveRun: "followup" };
  });
  const m = message("disconnected", "queue");
  const rows = new Map<string, RunRecord>();
  const restarted = restartedLedger(rows);
  const network = hub.host({ report: restarted.report });
  const hello: Event = { kind: "peer_info", data: { ...hub.peer, capabilities: [SESSION_REPORT, INPUT_MODES] } };
  const original = await network.connect();
  await original.send(hello);
  await ledger.claim(m, original.deviceKey);
  await handleMessage(ctx, m);
  network.hub.end(original.deviceKey);
  host.register = async (namespace, _key, value) => {
    if (namespace === "input-states" && (value as { state?: string }).state === "dropped") {
      writingOutcome.resolve();
      await releaseOutcome.promise;
    }
  };
  seen.replyOptions.onFollowupQueueDisposition?.("queue-cap-old");
  await writingOutcome.promise;
  for (const [id, record] of runRows()) rows.set(id, structuredClone(record));
  assert.equal(savedOutcomes().get(m.messageId)?.state, "queued");
  await restarted.load();
  await restarted.sweep(async () => assert.fail("an evicted input must not run again"));
  const unrelated = await network.connect(hub.newDevice());
  await unrelated.send(hello);
  assert.deepEqual(unrelated.wire(), []);
  const old = await network.connect();
  await old.send({ ...hello, data: { ...hello.data, capabilities: [SESSION_REPORT] } });
  assert.deepEqual(old.wire(), []);
  const reconnected = await network.connect();
  await reconnected.send(hello);
  assert.deepEqual(reconnected.wire(), [{ kind: "input_state", data: state(m, "dropped", { reason: "queue-evicted" }) }]);
  releaseOutcome.resolve();
  await ticks();
});

test("a queue eviction after erase and recreation settles the old input without reporting it to the new conversation", async () => {
  const { GenerationHost } = await import("../src/generation-host.ts");
  const m = message("waiting", "queue");
  const key = `agent:main:yorozu:direct:owner:thread:${m.convId}`;
  host.sessions.set(key, { sessionId: "before-erase" });
  const generations = await GenerationHost.open("main");
  try {
    assert.equal(await generations.bind(m), true);
    let seen!: Turn;
    host.queued = true;
    run((_deliver, _start, _ctx, turn) => {
      seen = turn;
      return { deferredToActiveRun: "followup" };
    });
    await send(m, { ...(ctx as object), generations } as never);
    assert.deepEqual(states(), [state(m, "queued")]);
    await generations.patch({ convId: m.convId, deleted: true });
    host.sessions.set(key, { sessionId: "after-erase" });
    assert.equal((await generations.refresh(m.convId))?.generation, 3);
    seen.replyOptions.onFollowupQueueDisposition!("queue-cap-old");
    await ledger.idle();
    await ticks();
    await generations.serial(async () => {});
    assert.equal(runRows().get(m.messageId)?.state, "settled");
    assert.deepEqual(states(), [state(m, "queued")]);
  } finally {
    host.sessions.delete(key);
    await generations.close();
  }
});

test("a queued message that is still waiting at a restart is resubmitted once, as before", async () => {
  host.queued = true;
  run(() => ({ deferredToActiveRun: "followup" }));
  const m = message("still waiting", "queue");
  await send(m);
  assert.deepEqual(await redispatchedAfterRestart(), [m.messageId]);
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
    assert.deepEqual(kinds(), ["typing", "typing", "input_state"], "no run_started before or after the dropped event, and no reply");
  });
}

test("a full queue is reported dropped only once the settling write is durable; a crash before it shows no dropped and runs the message once", async (t) => {
  host.queued = true;
  const writing = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  host.register = async (namespace: string, _key: string, value: RunRecord) => {
    if (namespace !== "runs" || value.state !== "settled") return;
    writing.resolve();
    await gate.promise;
  };
  run((_deliver, _start, _ctx, turn) => { turn.replyOptions.onFollowupQueueDisposition?.("queue-cap-new"); });
  const m = message("one too many", "queue");
  await ledger.claim(m, "device");
  await handleMessage(ctx, m);
  await writing.promise;
  await ticks();
  assert.deepEqual(states(), [], "nothing is reported while the settling write is open");
  assert.equal(runRows().get(m.messageId)?.state, "handed", "the last committed record");
  assert.deepEqual(await redispatchedAfterRestart(new Map(structuredClone([...runRows()]))), [m.messageId], "a crash here hands it over once more: it was never called dropped");

  gate.resolve();
  await ledger.idle();
  await ticks();
  assert.deepEqual(states(), [state(m, "dropped", { reason: "queue-full" })]);
  assert.deepEqual(await redispatchedAfterRestart(), [], "once it is called dropped, no restart runs it");
});

test("a full queue whose settling write fails is not reported dropped, and a restart runs the message once", async () => {
  host.queued = true;
  host.register = async (namespace: string, _key: string, value: RunRecord) => {
    if (namespace === "runs" && value.state === "settled") throw new Error("store down");
  };
  run((_deliver, _start, _ctx, turn) => { turn.replyOptions.onFollowupQueueDisposition?.("queue-cap-new"); });
  const m = message("one too many", "queue");
  await send(m);
  await ticks();
  assert.deepEqual(states(), [state(m, "accepted")], "the drop is not on record, so it is not claimed");
  assert.equal(runRows().get(m.messageId)?.state, "handed");
  assert.deepEqual(await redispatchedAfterRestart(), [m.messageId]);

  host.sent.length = 0;
  let seen!: Turn;
  run((_deliver, _start, _ctx, turn) => { seen = turn; return { deferredToActiveRun: "followup" }; });
  const waiting = message("pushed out", "queue");
  await send(waiting);
  seen.replyOptions.onFollowupQueueDisposition?.("queue-cap-old");
  await ledger.idle();
  await ticks();
  assert.deepEqual(states(), [state(waiting, "queued")], "an eviction that is not on record is not reported either");
  assert.ok(!(await ledger.report("device")).some(event => event.kind === "input_state" && event.data.messageId === waiting.messageId),
    "a failed settling write cannot be replayed on reconnect");
});

test("a repeated outcome is the first outcome, in this process and after a restart", async () => {
  host.queued = true;
  run(() => ({ deferredToActiveRun: "followup" }));
  const m = message("wait for me", "queue");
  await send(m);
  host.queued = false;
  run(() => undefined);
  await handleMessage(ctx, m, 1);
  await ledger.idle();
  assert.deepEqual(states(), [state(m, "queued"), state(m, "queued")], "the recovery hand-over ran it at once, and still repeats queued");
  assert.equal(kinds().filter((kind) => kind === "run_started").length, 1, "run_started is the signal that it runs");
  await ticks();
  const kept = host.stores.get("input-states") as Map<string, object>;
  assert.deepEqual(kept.get(m.messageId), { state: "queued" });

  host.sent.length = 0;
  const earlier = message("from before the restart", "queue");
  kept.set(earlier.messageId, { state: "queued" });
  await loadInputStates();
  await send(earlier);
  assert.deepEqual(states(), [state(earlier, "queued")], "a new process repeats what the last one sent");
});

const savedOutcomes = () => host.stores.get("input-states") as Map<string, { state?: string }>;

async function restartFrom(snapshot: Map<string, { state?: string }>) {
  const kept = savedOutcomes();
  kept.clear();
  for (const [key, value] of snapshot) kept.set(key, value);
  await loadInputStates();
}

test("repeated input states keep the first backend across a route change and reload", async () => {
  const hermes = message("from Hermes", "steer");
  const native = message("from OpenClaw", "steer");
  const marker = { backend: "hermes" } as const;
  await reportInput(hermes, "started", marker);
  await reportInput(native, "started");
  const expected = [state(hermes, "started", marker), state(native, "started")];
  assert.deepEqual(states(), expected);

  const snapshot = new Map(structuredClone([...savedOutcomes()]));
  for (const reload of [false, true]) {
    if (reload) await restartFrom(snapshot);
    host.sent.length = 0;
    await reportInput(hermes, "accepted");
    await reportInput(native, "accepted", marker);
    assert.deepEqual(states(), expected);
  }
});

test("a crash and replay never reports a message queued and then started", async (t) => {
  host.queued = true;
  const writing = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  host.register = async (namespace: string) => {
    if (namespace !== "input-states") return;
    writing.resolve();
    await gate.promise;
  };
  run(() => ({ deferredToActiveRun: "followup" }));
  const m = message("wait for me", "queue");
  const done = send(m);
  await writing.promise;
  await ticks();
  assert.equal(savedOutcomes().has(m.messageId), false, "the outcome write is still open");
  assert.deepEqual(states(), [], "a crash here would lose queued, so it is not sent yet");

  gate.resolve();
  await done;
  assert.deepEqual(states(), [state(m, "queued")]);
  const snapshot = new Map(structuredClone([...savedOutcomes()]));
  assert.deepEqual(snapshot.get(m.messageId), { state: "queued" }, "queued was on record before it was sent");

  host.register = undefined;
  await restartFrom(snapshot);
  host.queued = false;
  run((_deliver, start) => { start(); });
  await handleMessage(ctx, m, 1);
  await ledger.idle();
  assert.deepEqual(states(), [state(m, "queued"), state(m, "queued")], "the replay after the crash repeats queued, never started");
});

test("an outcome whose save fails is logged and not sent, so a replay after a crash may start it fresh", async () => {
  host.queued = true;
  const warnings: string[] = [];
  const logged = { ...(ctx as object), log: { info() {}, warn: (line: string) => warnings.push(line) } } as never;
  host.register = async (namespace: string) => {
    if (namespace === "input-states") throw new Error("store down");
  };
  run(() => ({ deferredToActiveRun: "followup" }));
  const m = message("wait for me", "queue");
  await send(m, logged);
  assert.deepEqual(states(), [], "queued was not saved, so it is not sent");
  assert.ok(warnings.some((line) => /input state queued not saved/.test(line)), "the failed save is logged");
  assert.equal(savedOutcomes().has(m.messageId), false);

  host.register = undefined;
  await restartFrom(new Map(structuredClone([...savedOutcomes()])));
  host.queued = false;
  run((_deliver, start) => { start(); });
  await handleMessage(ctx, m, 1);
  await ledger.idle();
  assert.deepEqual(states(), [state(m, "started")], "the device sees one outcome: no queued before it");
  assert.deepEqual(savedOutcomes().get(m.messageId), { state: "started" });
});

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

test("a reply is never taken for a queue notice by its text: it arrives with its file, and only marked notices are filtered", async (t) => {
  t.after(() => { host.stage = undefined; });
  const file = { id: randomUUID(), name: "report.pdf", mime: "application/pdf", size: 3 };
  host.stage = (urls: string[]) => ({ attachments: urls.length ? [file] : [], failures: [] });
  run(async (deliver) => {
    await deliver({ text: "Your followup has started.", isStatusNotice: true }, { kind: "block" });
    await deliver({ text: "Your followup has started.", mediaUrls: ["/tmp/report.pdf"] }, { kind: "final" });
  });
  await send(message("say the start line and attach the report", "queue"));
  const delivered = sent().flatMap((event) => event.kind === "reply" ? [event.data] : []);
  assert.deepEqual(delivered.map((reply) => [reply.text, reply.attachments]), [["Your followup has started.", [file]]], "the model's own words and file arrive; OpenClaw's marked notice does not");

  host.sent.length = 0;
  host.queued = true;
  run(async (deliver) => {
    await deliver({ text: QUEUED_NOTICE, isStatusNotice: true }, { kind: "final" });
    for (const text of [QUEUED_NOTICE, ...QUEUE_FULL_NOTICES]) await deliver({ text }, { kind: "final" });
    return { deferredToActiveRun: "followup" };
  });
  await send(message("later", "queue"));
  assert.deepEqual(replies(), [QUEUED_NOTICE, ...QUEUE_FULL_NOTICES], "the same words with no marker and no queue disposition are a reply");
});

test("queue notices are matched by their marker whatever the wrapping and timing; other status notices stay", async () => {
  host.queued = true;
  run(async (deliver) => {
    await deliver({ text: QUEUED_NOTICE, isStatusNotice: true }, { kind: "final" });
    return { deferredToActiveRun: "followup" };
  });
  const explicit = message("/followup later", "queue");
  await send(explicit);
  assert.deepEqual(kinds(), ["input_state"], "an explicit /followup is not wrapped, and its notice is still not a reply");

  host.sent.length = 0;
  run(async (deliver, start) => {
    start();
    await deliver({ text: QUEUED_NOTICE, isStatusNotice: true }, { kind: "final" });
    await deliver({ text: "the answer" }, { kind: "final" });
  });
  await send(message("later", "queue"));
  assert.deepEqual(replies(), ["the answer"], "a notice delivered after the run started is dropped too");

  host.sent.length = 0;
  run(async (deliver) => {
    await deliver({ text: "Model switched to the fallback.", isStatusNotice: true }, { kind: "block" });
    return { deferredToActiveRun: "followup" };
  });
  const waiting = message("later", "queue");
  await send(waiting);
  assert.deepEqual(kinds(), ["reply", "input_state"], "an unrelated notice before the run is shown, and starts nothing");
  assert.deepEqual(replies(), ["Model switched to the fallback."]);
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
  assert.equal(await stopTurn(owner.convId), false, "nothing runs yet: Stop reports failure");
  const ownerDone = send(owner);
  await entered.promise;

  host.queued = true;
  run((_deliver, _start, payload, turn) => {
    signals.set(payload.messageId, turn.replyOptions.abortSignal);
    return { deferredToActiveRun: "followup" };
  });
  const waiting = message("later", "queue", owner.convId);
  await send(waiting);

  assert.equal(await stopTurn(owner.convId), true);
  assert.equal(signals.get(owner.messageId)?.aborted, true, "the run owner is interrupted");
  assert.equal(signals.get(waiting.messageId)?.aborted, false, "the waiting follow-up is left to OpenClaw");
  await ownerDone;
  assert.deepEqual(sent().filter((event) => event.kind === "error"), [], "a stopped run is not reported as a failed run");
  assert.equal(await stopTurn(owner.convId), false, "the run is over: a second Stop reports failure");
});

test("Stop interrupts a run whose message carried no mode, and leaves a waiting follow-up alone", async () => {
  const signals = new Map<string, AbortSignal | undefined>();
  const entered = Promise.withResolvers<void>();
  run(async (_deliver, _start, payload, turn) => {
    const signal = turn.replyOptions.abortSignal!;
    signals.set(payload.messageId, signal);
    entered.resolve();
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("This operation was aborted"))));
  });
  const owner = message("work");
  const ownerDone = send(owner);
  await entered.promise;

  host.queued = true;
  run((_deliver, _start, payload, turn) => {
    signals.set(payload.messageId, turn.replyOptions.abortSignal);
    return { deferredToActiveRun: "followup" };
  });
  const waiting = message("later", "queue", owner.convId);
  await send(waiting);

  assert.equal(await stopTurn(owner.convId), true);
  assert.equal(signals.get(owner.messageId)?.aborted, true);
  assert.equal(signals.get(waiting.messageId)?.aborted, false);
  await ownerDone;
  assert.deepEqual(sent().filter((event) => event.kind === "error"), []);
  assert.deepEqual(states(), [state(waiting, "queued")]);
});

test("input_stop is taken only from a device that listed input-modes-1, and only as {convId}", async () => {
  const entered = Promise.withResolvers<AbortSignal>();
  run(async (_deliver, _start, _ctx, turn) => {
    const signal = turn.replyOptions.abortSignal!;
    entered.resolve(signal);
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("This operation was aborted"))));
  });
  const owner = message("work", "steer", hub.convId);
  const ownerDone = send(owner);
  const signal = await entered.promise;

  const h = hub.host({
    dispatch: async ({ event, reply }) => {
      if (event.kind !== "input_stop") return false;
      reply([{ kind: "input_stop", data: { convId: event.data.convId, ok: await stopTurn(event.data.convId) } }]);
      return true;
    },
  });
  const old = await h.connect();
  const capable = await h.connect(hub.newDevice());
  await old.send(hub.hello);
  await capable.send({ kind: "peer_info", data: { ...hub.peer, capabilities: [INPUT_MODES] } });
  const { convId } = hub;
  const refused = { kind: "error", data: { code: "unsupported", message: "input_stop takes only convId, from a device listing input-modes-1", convId } };

  await old.send({ kind: "input_stop", data: { convId } });
  assert.deepEqual(old.wire(), [refused], "a device without the capability");
  await capable.send({ kind: "input_stop", data: { convId, ok: true } });
  assert.deepEqual(capable.wire(), [refused], "an answer-shaped frame");
  assert.equal(signal.aborted, false, "neither frame reached the run");

  await capable.send({ kind: "input_stop", data: { convId } });
  assert.deepEqual(capable.wire(), [{ kind: "input_stop", data: { convId, ok: true } }]);
  assert.equal(signal.aborted, true);
  await ownerDone;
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
  assert.deepEqual(inputModes(["steer", "queue"], false), { openclaw: ["steer", "queue"] });
  assert.deepEqual(inputModes(["steer", "queue"], true), { openclaw: ["steer", "queue"], hermes: ["steer"] });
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
