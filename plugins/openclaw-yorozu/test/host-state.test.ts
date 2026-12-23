import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { beforeEach, test, type TestContext } from "node:test";
import type { Event, HostState, Message } from "../src/envelope.ts";
import type { RemoteHostDriver } from "../src/remote-control.ts";
import "./genui-hooks.ts";
import { host } from "./genui-host.js";

const { externalTurn, handleMessage } = await import("../src/conversation.ts");
const { hostStateFeed } = await import("../src/host-state.ts");
const { RemoteControl, TOKEN_MS } = await import("../src/remote-control.ts");
const { invalidateTurns, runningTurn } = await import("../src/turns.ts");

type Options = Record<"onAgentRunTerminalOutcome" | "onQueuedFollowupAdmitted" | "onQueuedFollowupSettled", ((outcome: "completed") => void) | undefined>;
type Dispatch = { replyOptions: Options; dispatcherOptions: { typingCallbacks: { onReplyStart(): Promise<void> } } };

const TYPING_CAP_MS = 30 * 60 * 1000;
const message = (): Message => ({ convId: randomUUID(), messageId: randomUUID(), text: "hi" });
const context = (generations?: unknown) => ({ cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1, presentationSdk: {}, generations }) as never;
const driver: RemoteHostDriver = {
  probe: async () => ({ locked: false, thumbnail: { jpeg: "/9j/4AAQSkZJRgABAQ==", width: 854, height: 480 } }),
  open: () => ({ send() {}, close() {} }),
};

function relayHost(t: TestContext) {
  const sent: HostState[] = [];
  const feed = hostStateFeed((state) => void sent.push(state), (changed) => new RemoteControl({
    driver, broadcast() {}, sendTo: () => true, peers: () => ["phone"], changed,
  }));
  t.after(() => {
    feed.remote?.stop();
    feed.stop();
  });
  return { ...feed, sent };
}

function held() {
  const entered = Promise.withResolvers<Dispatch>();
  const release = Promise.withResolvers<void>();
  host.run = async (_deliver: unknown, _start: unknown, _ctx: unknown, turn: Dispatch) => {
    entered.resolve(turn);
    await release.promise;
  };
  return { entered: entered.promise, release };
}

beforeEach(() => {
  host.sent.length = 0;
  host.queued = false;
  host.dispatched = true;
  host.run = undefined;
  host.runStart = undefined;
  host.typingCap = false;
});

const typingOf = (convId: string) => (host.sent as Event[]).flatMap((e) => e.kind === "typing" && e.data.convId === convId ? [e.data.active] : []);

test("the relay host broadcasts a native turn past the typing cap and each remote-control change", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const h = relayHost(t);
  const m = message();
  const busy = { turns: [m.convId] };
  const run = held();
  host.typingCap = true;
  const done = handleMessage(context(), m);
  await (await run.entered).dispatcherOptions.typingCallbacks.onReplyStart();
  assert.deepEqual(typingOf(m.convId), [true]);
  t.mock.timers.tick(TYPING_CAP_MS);
  assert.deepEqual(typingOf(m.convId), [true, false], "OpenClaw's typing cap stops the indicator");
  t.mock.timers.tick(60_000);
  assert.deepEqual(h.sent, [busy], "the turn is reported once, and still holds past the typing cap");
  assert.deepEqual(h.state(), busy);

  await h.remote!.stall(m.convId);
  run.release.resolve();
  await done;
  t.mock.timers.tick(TOKEN_MS);
  assert.deepEqual(h.sent, [busy, { ...busy, remote: "pending" }, { turns: [], remote: "pending" }, { turns: [] }]);
});

test("a Hermes turn past the typing cap is broadcast until it parks, and again for its retry", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const h = relayHost(t);
  const m = message();
  const turn = externalTurn(context(), m, 0);
  turn.started();
  t.mock.timers.tick(TYPING_CAP_MS);
  const typing = typingOf(m.convId);
  assert.deepEqual([typing.at(0), typing.at(-1)], [true, false], "typing is capped off");
  assert.deepEqual(h.state(), { turns: [m.convId] });
  turn.parked();
  assert.equal(externalTurn(context(), m, 1).fail("no"), true);
  assert.deepEqual(h.sent, [{ turns: [m.convId] }, { turns: [] }, { turns: [m.convId] }, { turns: [] }]);
});

test("a turn whose conversation is deleted stays reported until its execution ends", async (t) => {
  const h = relayHost(t);
  const hermes = message();
  const turn = externalTurn(context(), hermes, 0);
  turn.started();
  invalidateTurns(hermes.convId);
  assert.deepEqual(h.state(), { turns: [hermes.convId] }, "the Hermes run still polls");
  turn.release();
  assert.deepEqual(h.state(), { turns: [] }, "released when hermesTurn returns, whatever path it took");
  assert.equal(turn.done(), true);

  const native = message();
  const run = held();
  const done = handleMessage(context(), native);
  await run.entered;
  invalidateTurns(native.convId);
  assert.equal(runningTurn(native.convId), undefined, "delivery forgets the deleted generation");
  assert.deepEqual(h.state(), { turns: [native.convId] }, "the OpenClaw run goes on");
  run.release.reject(new Error("synthetic permanent failure"));
  await done;
  assert.deepEqual(h.state(), { turns: [] }, "a throwing run releases it");
});

test("a queued follow-up that starts after a channel reload is reported by the new relay host", async (t) => {
  let retired = false;
  const generations = {
    current: () => !retired,
    emit: async (_message: Message, events: Event[], _final: boolean, send: (events: Event[]) => void) => {
      if (!retired) send(events);
      return !retired;
    },
    effect: async (_message: Message, work: () => Promise<void>) => {
      if (!retired) await work();
    },
  };
  for (const end of ["onAgentRunTerminalOutcome", "onQueuedFollowupSettled"] as const) {
    retired = false;
    const before = relayHost(t);
    const m = message();
    let start!: () => void;
    let dispatch!: Dispatch;
    host.queued = true;
    host.run = (_deliver: unknown, callback: () => void, _ctx: unknown, turn: Dispatch) => {
      start = callback;
      dispatch = turn;
      return { deferredToActiveRun: "followup" };
    };
    await handleMessage(context(generations), m);
    assert.deepEqual(before.state(), { turns: [] }, "a queued follow-up is not executing yet");

    retired = true;
    before.stop();
    const reloaded = relayHost(t);
    start();
    assert.deepEqual(reloaded.sent, [{ turns: [m.convId] }], "the new host reports the run the retired generation started");
    assert.equal(runningTurn(m.convId), undefined, "and delivery stays closed to the retired generation");
    assert.ok(!(host.sent as Event[]).some((e) => e.kind === "run_started"));
    dispatch.replyOptions[end]?.("completed");
    assert.deepEqual(reloaded.sent, [{ turns: [m.convId] }, { turns: [] }]);
  }
});

test("a run OpenClaw admits on a finished dispatch's callbacks is reported until it settles", async (t) => {
  const h = relayHost(t);
  const m = message();
  const busy = { turns: [m.convId] };
  const idle = { turns: [] };
  let dispatch!: Dispatch;
  host.run = (_deliver: unknown, _start: unknown, _ctx: unknown, turn: Dispatch) => void (dispatch = turn);
  await handleMessage(context(), m);
  assert.deepEqual(h.sent, [busy, idle], "the dispatch itself is over");
  const admitted = () => dispatch.replyOptions.onQueuedFollowupAdmitted!("completed");
  const settled = () => dispatch.replyOptions.onQueuedFollowupSettled!("completed");

  settled();
  assert.deepEqual(h.state(), idle, "settling with nothing admitted changes nothing");
  admitted();
  assert.deepEqual(h.state(), busy, "and does not cancel the next admission");
  settled();
  assert.deepEqual(h.state(), idle);

  admitted();
  admitted();
  settled();
  assert.deepEqual(h.state(), busy, "each admission is released by its own settlement");
  settled();
  settled();
  assert.deepEqual(h.sent, [busy, idle, busy, idle, busy, idle]);
});
