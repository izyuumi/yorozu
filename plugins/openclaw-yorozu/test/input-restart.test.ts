import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Event, InputSnapshot, InputState, Message } from "../src/envelope.ts";
import type { Ledger, RunRecord, Store } from "../src/ledger.ts";
import "./genui-hooks.ts";
import { host as storeHost, yorozuRuntime } from "./genui-host.js";

const retry = new URL("../src/retry.ts?restart", import.meta.url).href;
const ledgerStub = `data:text/javascript,${encodeURIComponent("export const currentLedger = () => globalThis.yorozuTestLedger;")}`;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./retry.js") return next(retry, context);
  if (specifier === "./runs.js") return { url: ledgerStub, shortCircuit: true };
  return next(specifier, context);
} });
const { handleMessage } = await import("../src/conversation.ts");
const { admit, cancel, snapshot, stateOf } = await import("../src/inputs.ts");
const { createLedger } = await import("../src/ledger.ts");
const { INPUT_MODES } = await import("../src/envelope.ts");
const { parked, requeue, runParked } = await import(retry) as typeof import("../src/retry.ts");
const { host, newDevice, peer } = await import("./hub-host.ts");

const holder = globalThis as typeof globalThis & { yorozuTestLedger?: Ledger };
const rows = (): Store<RunRecord> => yorozuRuntime.getRuntime().state.openKeyedStore({ namespace: "runs" });
const retryRows = () => storeHost.stores.get("retry") as Map<string, unknown> | undefined;
const ctx = { cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1, log: { info() {}, warn() {} } } as never;
const native = (m: Message, attempt = 0) => admit(m, (dispatch) => handleMessage(ctx, m, attempt, undefined, dispatch));
const hello: Event = { kind: "peer_info", data: { ...peer, capabilities: [INPUT_MODES] } };
const snapshots = (events: Event[]) => events.flatMap((event) => event.kind === "input_snapshot" ? [event.data] : []);
const inputStates = (events: Event[]) => events.flatMap((event) => event.kind === "input_state" ? [event.data] : []);
const of = (convId: string, data?: InputSnapshot) => data?.inputs.filter((entry) => entry.convId === convId);
const dispatched = () => storeHost.calls.flatMap((call: { kind: string; messageId?: string }) => call.kind === "dispatch" ? [call.messageId] : []);

async function boot(bootId: string): Promise<Ledger> {
  const ledger = createLedger({ runs: rows, bootId, now: Date.now, inTranscript: () => "missing", log: { info() {}, warn() {} } });
  await ledger.load();
  await ledger.sweep(requeue, parked);
  await ledger.idle();
  holder.yorozuTestLedger = ledger;
  return ledger;
}

async function settle() {
  for (let i = 0; i < 20; i++) await setImmediate();
  await holder.yorozuTestLedger?.idle();
  for (let i = 0; i < 5; i++) await setImmediate();
}

async function device() {
  const hub = host({
    claim: (message, deviceKey) => holder.yorozuTestLedger!.claim(message, deviceKey),
    inputSnapshot: () => snapshot(),
    inputState: stateOf,
    onMessage: (message) => native(message),
    dispatch: async ({ event, reply }) => {
      if (event.kind === "input_cancel") await cancel(event.data, reply);
      else if (event.kind === "input_query") reply([snapshot(event.data.convId, event.data.messageIds)]);
      else return false;
      return true;
    },
  });
  const link = await hub.connect(newDevice());
  await link.send(hello);
  const [open] = snapshots(link.drain());
  const ask = async (convId: string) => {
    await link.send({ kind: "input_query", data: { convId } });
    return snapshots(link.drain())[0];
  };
  const live = async () => {
    await settle();
    hub.hub.broadcast(storeHost.sent.splice(0) as Event[]);
    return inputStates(link.drain());
  };
  return { open, ask, live, send: link.send };
}

beforeEach(() => {
  storeHost.calls = [];
  storeHost.sent.length = 0;
  storeHost.run = undefined;
  storeHost.queued = false;
  retryRows()?.clear();
});

test("R13: after a restart a second device gets the recovered message's content after the sweep and after the retry tick", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const convId = randomUUID();
  const attachments = [{ id: randomUUID(), name: "a.png", mime: "image/png", size: 1 }];
  const waiting: Message = { convId, messageId: randomUUID(), text: "later", mode: "queue", attachments };
  const first = await boot(`A-${convId}`);
  await first.claim(waiting, "device");
  await first.idle();

  await boot(`B-${convId}`);
  assert.equal(retryRows()?.has(waiting.messageId), true, "the sweep left one retry copy");
  const row = { convId, messageId: waiting.messageId, mode: "queue", state: "waiting", position: 1 };
  const content = { ...row, text: "later", attachments };
  const afterSweep = await device();
  assert.deepEqual(of(convId, afterSweep.open), [row], "session open, after the sweep: listed, no content");
  assert.deepEqual((await afterSweep.ask(convId))?.inputs, [content], "the conversation's snapshot carries text and attachment refs from the ledger");

  let begin!: () => void;
  const running = Promise.withResolvers<void>();
  storeHost.queued = true;
  storeHost.run = (_deliver: unknown, start: () => void) => {
    begin = start;
    return running.promise;
  };
  const controller = new AbortController();
  runParked(controller.signal, native);
  t.mock.timers.tick(5_000);
  await settle();
  assert.deepEqual([dispatched(), retryRows()?.has(waiting.messageId)], [[waiting.messageId], false], "the tick handed the copy to admission");
  const afterTick = await device();
  assert.deepEqual(of(convId, afterTick.open), [row], "session open, after the tick and before the turn starts");
  assert.deepEqual((await afterTick.ask(convId))?.inputs, [content], "still with its content");

  begin();
  running.resolve();
  assert.deepEqual((await afterTick.live()).map((data: InputState) => [data.messageId, data.state]), [[waiting.messageId, "started"]]);
  const done = await afterTick.ask(convId);
  assert.deepEqual([done?.inputs, done?.ended.map((entry) => [entry.messageId, entry.state])], [[], [[waiting.messageId, "started"]]]);
  controller.abort();
});

test("R5: after a second restart with the retry copy still there, the message is in the tray and Cancel and Stop reach it before the tick", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const how of ["a named cancel", "Stop"]) {
    const convId = randomUUID();
    const m: Message = { convId, messageId: randomUUID(), text: "later", mode: "queue" };
    const first = await boot(`A-${convId}`);
    await first.claim(m, "device");
    await first.idle();
    await boot(`B-${convId}`);
    assert.equal(retryRows()?.has(m.messageId), true, how);
    await boot(`C-${convId}`);
    const row = { convId, messageId: m.messageId, mode: "queue", state: "waiting", position: 1 };
    const d = await device();
    assert.deepEqual(of(convId, d.open), [row], `${how}: the tray lists it`);
    assert.deepEqual((await d.ask(convId))?.inputs, [{ ...row, text: "later" }], how);

    await d.send({ kind: "input_cancel", data: how === "Stop" ? { convId } : { convId, messageId: m.messageId } });
    assert.deepEqual((await d.live()).map((data: InputState) => [data.messageId, data.state]), [[m.messageId, "cancelled"]], how);
    const controller = new AbortController();
    runParked(controller.signal, native);
    t.mock.timers.tick(5_000);
    await settle();
    controller.abort();
    const record = await rows().lookup(m.messageId);
    assert.deepEqual([dispatched(), retryRows()?.has(m.messageId), record?.state, record?.input], [
      [], false, "settled", { mode: "queue", disposition: "cancelled" },
    ], `${how}: nothing runs after it`);
  }
});

test("R5: a retry copy whose record is owed Interrupted is not run for a message that carries a mode", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const convId = randomUUID();
  const m: Message = { convId, messageId: randomUUID(), text: "later", mode: "queue" };
  const first = await boot(`A-${convId}`);
  await first.claim(m, "device");
  await first.idle();
  await boot(`B-${convId}`);
  storeHost.lookup = (namespace: string) => { if (namespace === "retry") throw new Error("store down"); };
  const third = await boot(`C-${convId}`);
  storeHost.lookup = undefined;
  assert.equal(third.get(m.messageId)?.state, "interrupted", "the copy could not be read, so the record is owed Interrupted as before");
  const controller = new AbortController();
  runParked(controller.signal, native);
  t.mock.timers.tick(5_000);
  await settle();
  controller.abort();
  assert.deepEqual([dispatched(), retryRows()?.has(m.messageId)], [[], false], "one of the two, never both");
});
