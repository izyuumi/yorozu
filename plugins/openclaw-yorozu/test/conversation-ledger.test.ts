import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Message } from "../src/envelope.ts";
import type { RunRecord, Store } from "../src/ledger.ts";
import "./genui-hooks.ts";
import { host, yorozuRuntime } from "./genui-host.js";
const { openLedger } = await import("../src/runs.ts");

const retry = new URL("../src/retry.ts?ledger", import.meta.url).href;
const stub = new URL("./genui-host.js", import.meta.url).href;
const inbound = `data:text/javascript,${encodeURIComponent(`
  import * as standIn from ${JSON.stringify(stub)};
  export * from ${JSON.stringify(stub)};
  export const toInboundMediaFactsWithMetadata = async (...args) => {
    if (standIn.host.mediaError) throw standIn.host.mediaError;
    return standIn.toInboundMediaFactsWithMetadata(...args);
  };
`)}`;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./retry.js") return next(retry, context);
  if (specifier === "openclaw/plugin-sdk/channel-inbound") return { url: inbound, shortCircuit: true };
  return next(specifier, context);
} });
const { handleMessage, liveTurn, sendConversationText } = await import("../src/conversation.ts");
const { runningTurn } = await import("../src/turns.ts");

const message = (): Message => ({ convId: randomUUID(), messageId: randomUUID(), text: "hi" });
const boot = `${process.pid}:${Math.round(performance.timeOrigin)}`;
const store = yorozuRuntime.getRuntime().state.openKeyedStore;
const runs = (): Store<RunRecord> => store({ namespace: "runs" });
const retryStore = (): Store<{ message: Message; attempt: number }> => store({ namespace: "retry" });

beforeEach(() => {
  host.calls = [];
  host.sent.length = 0;
  host.register = undefined;
  host.queued = false;
  host.dispatched = true;
  host.run = undefined;
  host.mediaError = undefined;
  host.runStart = undefined;
});

async function open() {
  const lines: string[] = [];
  const ctx = {
    cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1,
    log: { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) },
  } as never;
  const ledger = await openLedger(ctx);
  return {
    lines,
    async run(m: Message) {
      await ledger.claim(m);
      await handleMessage(ctx, m);
      await ledger.idle();
      return (await runs().lookup(m.messageId))?.state;
    },
    async rerun(m: Message) {
      const parked = await retryStore().lookup(m.messageId);
      assert.ok(parked, "temporary failure left a retry in the retained store");
      await retryStore().delete(m.messageId);
      await handleMessage(ctx, parked.message, parked.attempt);
      await ledger.idle();
      return (await runs().lookup(m.messageId))?.state;
    },
    async state(m: Message) {
      await ledger.idle();
      return (await runs().lookup(m.messageId))?.state;
    },
  };
}

function runCalls() {
  return host.calls.flatMap((call: { kind: string; namespace?: string; value?: RunRecord }) =>
    call.kind === "dispatch" ? ["dispatch"] : call.namespace === "runs" ? [call.value!.state] : []);
}

test("handed lands before dispatch on the first attempt and parked rerun", async () => {
  const h = await open();
  const m = message();
  host.register = "slow";
  host.queued = true;
  host.run = () => { throw new Error("503 overloaded"); };
  await h.run(m);
  host.queued = false;
  host.run = undefined;
  await h.rerun(m);

  assert.deepEqual(runCalls(), [
    "accepted", "handed", "dispatch", "parked", "handed", "dispatch", "started", "settled",
  ], "both dispatches were preceded by a completed handed write");
  assert.ok(h.lines.includes(`yorozu: run started ${m.messageId} attempt 1 boot ${boot}`));
});

test("a failed handed write is logged and dispatch still runs", async () => {
  const h = await open();
  const m = message();
  host.register = (_namespace: string, _key: string, value: RunRecord) => {
    if (value.state === "handed") throw new Error("handed store down");
  };

  const state = await h.run(m);
  assert.ok(runCalls().includes("dispatch"));
  assert.ok(h.lines.includes("yorozu: run ledger write failed: Error: handed store down"), "the failed handed write was logged");
  assert.equal(state, "settled");
});

test("dispatch runs after the default deadline while the handed write is blocked", async (t) => {
  const h = await open();
  const m = message();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const release = Promise.withResolvers<void>();
  host.register = (_namespace: string, _key: string, value: RunRecord) => {
    if (value.state === "handed") return release.promise;
  };

  const turn = h.run(m);
  t.after(async () => {
    release.resolve();
    await turn;
  });
  await setImmediate();
  t.mock.timers.tick(1_999);
  await setImmediate();
  assert.deepEqual(runCalls(), ["accepted"]);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(runCalls(), ["accepted", "dispatch"], "dispatch must run at the deadline");
});

test("two messages in one conversation dispatch in order while the handed write is slow", async (t) => {
  const h = await open();
  const m1 = message();
  const m2 = { ...message(), convId: m1.convId };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  host.register = (_namespace: string, _key: string, value: RunRecord) => {
    if (value.state === "handed") return release.promise;
  };
  const dispatched = () => host.calls.flatMap(({ kind, messageId }: { kind: string; messageId?: string }) =>
    kind === "dispatch" ? [messageId] : []);

  const first = h.run(m1);
  await setImmediate();
  t.mock.timers.tick(1);
  const second = h.run(m2);
  await setImmediate();

  t.mock.timers.tick(1_998);
  await setImmediate();
  assert.deepEqual(dispatched(), [], "neither message dispatches before its deadline");
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(dispatched(), [m1.messageId], "only the first deadline has passed");
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(dispatched(), [m1.messageId, m2.messageId], "both dispatch in order while writes are blocked");

  release.resolve();
  assert.deepEqual(await Promise.all([first, second]), ["settled", "settled"]);
});

test("no deferral, steer, and an already-started follow-up settle", async () => {
  const h = await open();
  const states = [];
  for (const [deferredToActiveRun, queued] of [[undefined, false], ["steer", true], ["followup", false]] as const) {
    host.queued = queued;
    host.run = (_deliver, _start, _ctx, turn: DispatchTurn) => {
      if (deferredToActiveRun === "followup") turn.replyOptions.onAgentRunTerminalOutcome?.("completed");
      return { deferredToActiveRun };
    };
    states.push(await h.run(message()));
  }
  assert.deepEqual(states, ["settled", "settled", "settled"], "ordinary, steered and started follow-up turns all settle");
});

test("a follow-up stays handed until its own late start", async () => {
  const h = await open();
  const m = message();
  let start!: () => void;
  host.queued = true;
  host.run = (_deliver: unknown, callback: () => void) => {
    start = callback;
    return { deferredToActiveRun: "followup" };
  };
  const queued = await h.run(m);
  start();
  assert.deepEqual([queued, await h.state(m)], ["handed", "started"], "the queued turn becomes started only at its own callback");
  assert.ok(h.lines.includes(`yorozu: follow-up started after dispatch ${m.messageId}`));
});

test("an attachment preparation failure settles without dispatch", async () => {
  const h = await open();
  const m = { ...message(), attachments: [{ id: randomUUID(), name: "missing.txt", mime: "text/plain", size: 1 }] };
  host.mediaError = new Error("media preparation failed");

  const state = await h.run(m);
  assert.ok(host.sent.some((event: { kind: string; data: { code?: string } }) =>
    event.kind === "error" && event.data.code === "attachment_missing"));
  assert.deepEqual(runCalls().filter((call: string) => call === "dispatch"), []);
  assert.equal(state, "settled", "the pre-dispatch failure was recorded as settled");
});

test("a late start cannot move a settled entry back to started", async () => {
  const h = await open();
  const m = message();
  let start!: () => void;
  host.queued = true;
  host.run = (_deliver: unknown, callback: () => void) => { start = callback; };
  const settled = await h.run(m);
  start();
  assert.deepEqual([settled, await h.state(m)], ["settled", "settled"], "settled survives a late callback");
  assert.deepEqual(runCalls(), ["accepted", "handed", "dispatch", "settled"]);
});

for (const [contract, label] of [
  ["prepared", "a host calling only onPreparedAgentRunStart"],
  ["legacy", "a host calling only onAgentRunStart"],
  ["both", "a host calling both run-start hooks"],
] as const) {
  test(`${label} records the running turn once`, async () => {
    const h = await open();
    const m = message();
    host.runStart = contract;
    assert.equal(await h.run(m), "settled");
    assert.deepEqual(h.lines.filter((line) => line.startsWith("yorozu: run started ")), [
      `yorozu: run started ${m.messageId} attempt 0 boot ${boot}`,
    ]);
    assert.ok(h.lines.includes(`yorozu: dispatch returned ${m.messageId} deferred none started true`));
    assert.deepEqual(runCalls(), ["accepted", "handed", "dispatch", "started", "settled"]);
    assert.equal(host.sent.filter((event: { kind: string }) => event.kind === "run_started").length, 1);
  });
}

test("dispatch logs deferral and own start status", async () => {
  const h = await open();
  const expected: string[] = [];
  for (const [value, label, started] of [
    ["steer", "steer", false], ["followup", "followup", false], [undefined, "none", true], ["future", "other:future", false],
  ] as const) {
    const m = message();
    host.queued = !started;
    host.run = () => ({ deferredToActiveRun: value });
    await h.run(m);
    if (started) expected.push(`yorozu: run started ${m.messageId} attempt 0 boot ${boot}`);
    expected.push(`yorozu: dispatch returned ${m.messageId} deferred ${label} started ${started}`);
  }
  assert.deepEqual(h.lines.filter((line) => /yorozu: (run started|dispatch returned)/.test(line)), expected,
    "all deferral values and the actual start are logged");
});

test("a failed started write is logged and the turn still settles", async () => {
  const h = await open();
  host.register = (_namespace: string, _key: string, value: RunRecord) => {
    if (value.state === "started") throw new Error("started store down");
  };

  const state = await h.run(message());
  assert.ok(h.lines.includes("yorozu: run ledger write failed: Error: started store down"), "the failed started write was logged");
  assert.equal(state, "settled");
});

type DispatchTurn = {
  dispatcherOptions: { typingCallbacks: { onReplyStart(): Promise<void>; onIdle(): void } };
  replyOptions: {
    onAgentRunTerminalOutcome?(outcome: "completed" | "failed"): void;
    onQueuedFollowupSettled?(): Promise<void> | void;
  };
};

for (const mode of ["steer", "followup", "failed", "undispatched"] as const) {
  test(`a parked retry (${mode}) leaves no live turn after the owner ends`, async () => {
    const h = await open();
    const input = message();
    host.run = () => { throw new Error("503 overloaded"); };
    assert.equal(await h.run(input), "parked");
    assert.ok(liveTurn(input.convId));

    const owner = { ...message(), convId: input.convId };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    host.run = () => { entered.resolve(); return release.promise; };
    const done = h.run(owner);
    await entered.promise;
    try {
      host.queued = true;
      host.dispatched = mode !== "undispatched";
      host.run = () => {
        if (mode === "failed") throw new Error("invalid input");
        return { deferredToActiveRun: mode };
      };
      assert.equal(await h.rerun(input), mode === "steer" || mode === "followup" ? "handed" : "settled");
      assert.equal(runningTurn(input.convId)?.messageId, owner.messageId);
    } finally {
      release.resolve();
      await done;
    }
    assert.equal(liveTurn(input.convId), undefined);
    assert.equal(await h.state(input), mode === "followup" ? "handed" : "settled");
  });
}

for (const mode of ["steer", "followup"] as const) {
  test(`a ${mode} deferred to an unknown owner clears its typing at return`, async () => {
    const h = await open();
    host.queued = true;
    host.run = async (_deliver, _start, _ctx, turn: DispatchTurn) => {
      await turn.dispatcherOptions.typingCallbacks.onReplyStart();
      return { deferredToActiveRun: mode };
    };
    await h.run(message());
    assert.deepEqual(host.sent.filter(e => e.kind === "typing").map(e => e.data.active), [true, false]);
    assert.ok(!host.calls.some(c => c.kind === "activity"));
  });

  test(`deferred ${mode} preserves the owner's typing, activity and ledger until its run ends`, async () => {
    const h = await open();
    const owner = message();
    const input = { ...message(), convId: owner.convId };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    host.run = async (deliver, _start, _ctx, turn: DispatchTurn) => {
      await turn.dispatcherOptions.typingCallbacks.onReplyStart();
      entered.resolve();
      await release.promise;
      turn.replyOptions.onAgentRunTerminalOutcome?.("completed");
      await deliver({ text: "owner reply" }, { kind: "final" });
    };
    const ownerDone = h.run(owner);
    await entered.promise;
    let start!: () => void;
    let queued!: DispatchTurn;
    host.queued = true;
    host.run = async (_deliver, callback, _ctx, turn: DispatchTurn) => {
      queued = turn;
      start = callback;
      await queued.dispatcherOptions.typingCallbacks.onReplyStart();
      queued.dispatcherOptions.typingCallbacks.onIdle();
      return { deferredToActiveRun: mode };
    };
    const typingStops = () => host.sent.filter(e => e.kind === "typing" && !e.data.active).length;
    const activity = () => host.calls.filter(c => c.kind === "activity").map(c => c.change.kind);
    const settlements = () => host.calls.filter(c => c.namespace === "runs" &&
      c.key === input.messageId && c.value.state === "settled").length;
    try {
      assert.deepEqual([await h.run(input), typingStops(), activity()], ["handed", 0, []]);
    } finally {
      release.resolve();
      await ownerDone;
    }
    assert.deepEqual([await h.state(owner), typingStops(), activity()], ["settled", 1, ["done"]]);
    if (mode === "followup") {
      assert.equal(await h.state(input), "handed");
      await queued.dispatcherOptions.typingCallbacks.onReplyStart();
      start();
      assert.equal(await h.state(input), "started");
      assert.ok(liveTurn(owner.convId));
      queued.replyOptions.onAgentRunTerminalOutcome?.("completed");
      queued.dispatcherOptions.typingCallbacks.onIdle();
      queued.replyOptions.onAgentRunTerminalOutcome?.("completed");
      assert.deepEqual([typingStops(), activity()], [2, ["done", "done"]]);
      assert.equal(liveTurn(owner.convId), undefined);
    }
    assert.deepEqual([await h.state(input), settlements()], ["settled", 1]);
  });
}

test("a failed queued run releases its message-tool delivery key and admits /login", async () => {
  const h = await open();
  const input = message();
  const { convId } = input;
  host.sessions.set(`agent:main:yorozu:direct:owner:thread:${convId}`, { sessionId: "session" });
  let start!: () => void;
  let queued!: DispatchTurn;
  host.queued = true;
  host.run = (_deliver, callback, _ctx, turn: DispatchTurn) => {
    start = callback;
    queued = turn;
    return { deferredToActiveRun: "followup" };
  };
  await h.run(input);
  start();
  const send = () => sendConversationText({ threadId: convId, text: "tool reply" });
  const during = await send();
  const cards = host.stores.get("presentations");
  assert.ok(cards.has(`session:turn:${input.messageId}:${during}`));
  queued.replyOptions.onAgentRunTerminalOutcome?.("failed");
  assert.deepEqual(host.calls.filter(c => c.kind === "activity").map(c => c.change.kind), ["failed"]);
  const after = await send();
  const login = { ...message(), convId, text: "/login" };
  host.queued = false;
  let loginReply: string | undefined;
  host.run = async () => { loginReply = await send(); };
  await h.run(login);
  assert.deepEqual({
    outsideKey: cards.has(`session:media:${after}`),
    loginDispatched: host.calls.some(c => c.kind === "dispatch" && c.messageId === login.messageId),
    loginKey: cards.has(`session:turn:${login.messageId}:${loginReply}`),
    state: await h.state(input),
  }, { outsideKey: true, loginDispatched: true, loginKey: true, state: "settled" });
});

test("a follow-up that starts during dispatch ends after both return and terminal outcome", async () => {
  const h = await open();
  for (const terminalFirst of [false, true]) {
    const input = message();
    const entered = Promise.withResolvers<DispatchTurn>();
    const release = Promise.withResolvers<void>();
    host.run = async (_deliver, _start, _ctx, turn: DispatchTurn) => {
      entered.resolve(turn);
      await release.promise;
      return { deferredToActiveRun: "followup" };
    };
    const done = h.run(input);
    const { replyOptions } = await entered.promise;
    const terminal = () => replyOptions.onAgentRunTerminalOutcome?.("completed");
    if (terminalFirst) terminal();
    else release.resolve();
    try {
      if (!terminalFirst) await done;
      assert.equal(await h.state(input), "started");
      assert.ok(liveTurn(input.convId));
    } finally {
      if (!terminalFirst) terminal();
      release.resolve();
      await done;
    }
    assert.equal(await h.state(input), "settled");
    assert.equal(liveTurn(input.convId), undefined);
  }
});

test("a cancelled follow-up settles once and admits /login without a terminal outcome", async () => {
  const h = await open();
  const input = message();
  let start!: () => void;
  let queued!: DispatchTurn;
  host.queued = true;
  host.run = (_deliver, callback, _ctx, turn: DispatchTurn) => {
    start = callback;
    queued = turn;
    return { deferredToActiveRun: "followup" };
  };
  assert.equal(await h.run(input), "handed");
  start();
  await queued.dispatcherOptions.typingCallbacks.onReplyStart();
  assert.equal(await h.state(input), "started");
  assert.equal(runningTurn(input.convId)?.messageId, input.messageId);

  await queued.replyOptions.onQueuedFollowupSettled?.();
  await queued.replyOptions.onQueuedFollowupSettled?.();
  assert.equal(runningTurn(input.convId), undefined);
  assert.equal(liveTurn(input.convId), undefined);
  assert.deepEqual(host.sent.filter(e => e.kind === "typing").map(e => e.data.active), [true, false]);
  assert.deepEqual(host.calls.filter(c => c.kind === "activity").map(c => c.change.kind), ["gone"]);
  assert.equal(await h.state(input), "settled");
  assert.equal(runCalls().filter(call => call === "settled").length, 1);

  const login = { ...message(), convId: input.convId, text: "/login" };
  host.queued = false;
  host.run = undefined;
  await h.run(login);
  assert.ok(host.calls.some(c => c.kind === "dispatch" && c.messageId === login.messageId));
});

test("a failed follow-up outcome takes precedence until dispatch returns", async () => {
  const h = await open();
  host.run = (_deliver, _start, _ctx, { replyOptions }: DispatchTurn) => {
    replyOptions.onAgentRunTerminalOutcome?.("completed");
    replyOptions.onAgentRunTerminalOutcome?.("failed");
    replyOptions.onAgentRunTerminalOutcome?.("completed");
    return { deferredToActiveRun: "followup" };
  };
  assert.equal(await h.run(message()), "settled");
  assert.deepEqual(host.calls.filter(c => c.kind === "activity").map(c => c.change.kind), ["failed"]);
});
