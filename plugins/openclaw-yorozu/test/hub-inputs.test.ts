import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Event, InputSnapshot, InputState, Message } from "../src/envelope.ts";
import type { Dispatch } from "../src/inputs.ts";
import type { RunRecord, Store } from "../src/ledger.ts";
import "./genui-hooks.ts";
import { host as storeHost, yorozuRuntime } from "./genui-host.js";
const { openLedger } = await import("../src/runs.ts");
const { admit, cancel, snapshot, stateOf } = await import("../src/inputs.ts");
const { INPUT_MODES } = await import("../src/envelope.ts");
const { host, newDevice, peer } = await import("./hub-host.ts");

const ledger = await openLedger({ cfg: {}, agent: "main", log: { info() {}, warn() {} } } as never);
const runs = (): Store<RunRecord> => yorozuRuntime.getRuntime().state.openKeyedStore({ namespace: "runs" });
const hello = (...capabilities: string[]): Event => ({ kind: "peer_info", data: { ...peer, capabilities } });
const sent = (data: Message): Event => ({ kind: "message", data });
const kinds = (events: Event[]) => events.map((event) => event.kind);
const inputStates = (events: Event[]) => events.flatMap((event) => event.kind === "input_state" ? [event.data] : []);
const snapshots = (events: Event[]) => events.flatMap((event) => event.kind === "input_snapshot" ? [event.data] : []);
const brief = ({ messageId, state, mode, position, reason }: InputState) => ({ messageId, state, mode, position, reason });

function start() {
  const received: Message[] = [];
  const dispatched: { message: Message; dispatch: Dispatch }[] = [];
  const hub = host({
    claim: ledger.claim,
    inputSnapshot: () => snapshot(),
    inputState: stateOf,
    onMessage: (message) => {
      received.push(message);
      admit(message, (dispatch) => new Promise<void>(() => { dispatched.push({ message, dispatch }); }));
    },
    dispatch: async ({ event, reply }) => {
      if (event.kind === "input_cancel") await cancel(event.data, reply);
      else if (event.kind === "input_query") reply([snapshot(event.data.convId, event.data.messageIds)]);
      else return false;
      return true;
    },
  });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await setImmediate();
    await ledger.idle();
    for (let i = 0; i < 5; i++) await setImmediate();
    hub.hub.broadcast(storeHost.sent.splice(0) as Event[]);
  };
  return { ...hub, received, dispatched, flush };
}

test("a device without input-modes-1 gets no input events, its mode is stripped, and its input_cancel and input_query are refused", async () => {
  const h = start();
  const capableKeys = newDevice();
  const capable = await h.connect(capableKeys);
  const legacy = await h.connect(newDevice());
  await capable.send(hello(INPUT_MODES));
  await legacy.send(hello());
  assert.deepEqual(capable.drain(), [{ kind: "input_snapshot", data: { inputs: [], ended: [] } }], "the session-open snapshot is sent with empty lists");
  assert.deepEqual(legacy.drain(), [], "and never to the device without the capability");

  const convId = randomUUID();
  const owner: Message = { convId, messageId: randomUUID(), text: "long task" };
  const stripped: Message = { convId, messageId: randomUUID(), text: "from an old app" };
  const queued: Message = { convId, messageId: randomUUID(), text: "later", mode: "queue" };
  await legacy.send(sent(owner));
  await legacy.send(sent({ ...stripped, mode: "queue" }));
  await h.flush();
  assert.deepEqual(h.received, [owner, stripped], "the mode never reaches the host's handler");
  assert.deepEqual(h.dispatched.map(({ message, dispatch }) => [message.messageId, dispatch.mode, dispatch.lifecycle]), [
    [owner.messageId, undefined, undefined], [stripped.messageId, undefined, undefined],
  ], "it is dispatched at once, on today's path");
  assert.equal((await runs().lookup(stripped.messageId))?.input, undefined, "and its record has no input");
  assert.deepEqual([kinds(capable.drain()), kinds(legacy.drain())], [["delivered", "delivered"], ["delivered", "delivered"]]);

  await capable.send(sent(queued));
  await h.flush();
  assert.deepEqual(h.received.at(-1), queued, "a capable device's mode is kept");
  assert.equal(h.dispatched.length, 2, "and its Queue message waits in the host");
  const live = capable.drain();
  assert.deepEqual(kinds(live), ["delivered", "input_state"]);
  assert.deepEqual(inputStates(live).map((data) => [brief(data), data.text]), [
    [{ messageId: queued.messageId, state: "waiting", mode: "queue", position: 1, reason: undefined }, "later"],
  ]);
  assert.deepEqual(kinds(legacy.drain()), ["delivered"], "the old device sees delivered and no input_state");

  for (const event of [
    { kind: "input_cancel", data: { convId, messageId: queued.messageId } },
    { kind: "input_cancel", data: { convId } },
    { kind: "input_query", data: { convId } },
  ] as Event[]) {
    await legacy.send(event);
    await h.flush();
    assert.deepEqual(legacy.drain(), [{
      kind: "error", data: { code: "unsupported", message: `"${event.kind}" needs the input-modes-1 capability` },
    }], event.kind);
  }
  assert.deepEqual((await runs().lookup(queued.messageId))?.input, { mode: "queue", disposition: "waiting" }, "the refused cancels changed nothing");
  assert.deepEqual(capable.drain(), [], "and nothing was announced");

  await capable.send({ kind: "input_query", data: { convId } });
  const answer = snapshots(capable.drain());
  assert.deepEqual(answer.map((data: InputSnapshot) => [data.convId, data.inputs.map((entry) => [entry.messageId, entry.position, entry.text]), data.queried]), [
    [convId, [[queued.messageId, 1, "later"]], undefined],
  ]);

  await capable.send({ kind: "input_cancel", data: { convId, messageId: queued.messageId } });
  await h.flush();
  assert.deepEqual(inputStates(capable.drain()).map(brief), [
    { messageId: queued.messageId, state: "cancelled", mode: "queue", position: undefined, reason: undefined },
  ]);
  assert.deepEqual(legacy.drain(), []);

  await capable.send(sent(queued));
  await legacy.send(sent({ ...stripped, mode: "queue" }));
  await h.flush();
  assert.deepEqual(h.received.length, 3, "neither copy runs");
  const copy = capable.drain();
  assert.deepEqual(kinds(copy), ["delivered", "input_state", "delivered"]);
  assert.deepEqual(inputStates(copy).map(brief), [
    { messageId: queued.messageId, state: "cancelled", mode: "queue", position: undefined, reason: undefined },
  ], "the duplicate claim is answered with the recorded state, to its sender");
  assert.deepEqual(kinds(legacy.drain()), ["delivered", "delivered"], "a duplicate from the old device gets delivered only");

  for (const attempt of ["first", "second"]) {
    const again = await h.connect(capableKeys);
    await again.send(hello(INPUT_MODES));
    const [open] = snapshots(again.drain());
    assert.ok(open, attempt);
    assert.equal(open.convId, undefined, "a session-open snapshot covers every conversation");
    assert.deepEqual(open.ended.filter((entry) => entry.convId === convId).map((entry) => [brief(entry), entry.text]), [
      [{ messageId: queued.messageId, state: "cancelled", mode: "queue", position: undefined, reason: undefined }, undefined],
    ], `${attempt} reconnect lists the outcome, without content`);
    assert.deepEqual(open.inputs.filter((entry) => entry.convId === convId), [], attempt);
  }
});

test("R1: Stop from a second device during a message's first ledger write leaves nothing to dispatch", async () => {
  const h = start();
  const sender = await h.connect(newDevice());
  const other = await h.connect(newDevice());
  await sender.send(hello(INPUT_MODES));
  await other.send(hello(INPUT_MODES));
  const convId = randomUUID();
  const m: Message = { convId, messageId: randomUUID(), text: "now", mode: "steer" };
  const paused = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  storeHost.register = async (namespace: string, key: string) => {
    if (namespace !== "runs" || key !== m.messageId) return;
    storeHost.register = undefined;
    paused.resolve();
    await release.promise;
  };
  const sending = sender.send(sent(m));
  await paused.promise;
  const stopping = other.send({ kind: "input_cancel", data: { convId } });
  for (let i = 0; i < 20; i++) await setImmediate();
  release.resolve();
  await Promise.all([sending, stopping]);
  await h.flush();
  assert.deepEqual([h.dispatched.map(({ message }) => message.messageId), inputStates(other.drain()).map(brief)], [[], [
    { messageId: m.messageId, state: "cancelled", mode: "steer", position: undefined, reason: undefined },
  ]], "the cancel is confirmed, and the message it withdrew is not handed over");
  assert.deepEqual((await runs().lookup(m.messageId))?.input, { mode: "steer", disposition: "cancelled" });
});

test("a session-open snapshot lists a waiting input for a second device with ids, mode, state, position and reason only", async () => {
  const h = start();
  const sender = await h.connect(newDevice());
  await sender.send(hello(INPUT_MODES));
  const convId = randomUUID();
  const owner: Message = { convId, messageId: randomUUID(), text: "long task" };
  const media: Message = {
    convId, messageId: randomUUID(), text: "", mode: "steer",
    attachments: [{ id: randomUUID(), name: "a.png", mime: "image/png", size: 1 }], replyTo: { messageId: owner.messageId, text: "long task" },
  };
  await sender.send(sent(owner));
  await sender.send(sent(media));
  await h.flush();
  assert.deepEqual(h.dispatched.map(({ message }) => message.messageId), [owner.messageId], "an attachment-only steer waits in the host");

  const other = await h.connect(newDevice());
  await other.send(hello(INPUT_MODES));
  const [open] = snapshots(other.drain());
  assert.ok(open);
  assert.deepEqual(open.inputs.filter((entry) => entry.convId === convId), [
    { convId, messageId: media.messageId, mode: "steer", state: "waiting", position: 1, reason: "steering-unavailable" },
  ]);
  await other.send({ kind: "input_query", data: { convId } });
  const [conversation] = snapshots(other.drain());
  assert.deepEqual(conversation?.inputs, [{
    convId, messageId: media.messageId, mode: "steer", state: "waiting", position: 1, reason: "steering-unavailable",
    text: "", attachments: media.attachments, replyTo: media.replyTo,
  }], "the per-conversation snapshot carries the content");
});
