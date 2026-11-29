import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Event } from "../src/envelope.ts";
import { createLedger, type RunRecord, type Store } from "../src/ledger.ts";
import { host as storeHost, yorozuRuntime } from "./genui-host.js";
import { convId, hello, host, messageId, newDevice } from "./hub-host.ts";

const message: Extract<Event, { kind: "message" }> = { kind: "message", data: { convId, messageId, text: "hi" } };
const delivered: Event = { kind: "delivered", data: { convId, messageId } };
const runs = (): Store<RunRecord> => yorozuRuntime.getRuntime().state.openKeyedStore({ namespace: "runs" });

beforeEach(() => {
  storeHost.stores.clear();
  storeHost.register = undefined;
});

async function open(bootId: string, handDeadlineMs?: number) {
  const lines: string[] = [];
  const ledger = createLedger({
    runs, bootId, now: Date.now, inTranscript: () => "missing",
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
    ...(handDeadlineMs !== undefined && { handDeadlineMs }),
  });
  await ledger.load();
  return { ...host({ claim: ledger.claim }), lines, ledger };
}

test("restart replay gets delivered without another onMessage", async () => {
  const first = await open("A");
  const a = await first.connect();
  await a.send(hello);
  await a.send(message);
  assert.deepEqual(a.drain(), [delivered]);
  first.ledger.turnEnded(messageId, convId, { parked: false, queued: false });
  await first.ledger.idle();

  const restart = await open("B");
  const b = await restart.connect();
  await b.send(hello);
  await b.send(message);
  assert.deepEqual(b.drain(), [delivered]);
  assert.deepEqual([...first.messages, ...restart.messages], [message.data], "onMessage runs once across the restart");
  assert.deepEqual(restart.lines, [`yorozu: duplicate message skipped ${messageId} settled boot earlier`]);
});

test("a duplicate of a running message gets only delivered", async () => {
  const h = await open("A");
  const device = await h.connect();
  await device.send(hello);
  await device.send(message);
  assert.deepEqual(device.drain(), [delivered]);
  await h.ledger.handing(messageId, convId);
  h.ledger.runStarted(messageId, 0, false);
  await device.send(message);
  assert.deepEqual(device.drain(), [delivered]);
  assert.deepEqual(h.messages, [message.data]);
  assert.ok(h.lines.includes(`yorozu: duplicate message skipped ${messageId} started boot same`), "the ledger skipped the running duplicate");
  await h.ledger.idle();
});

test("relay and direct copies right after a restart run once and both get delivered", async () => {
  const first = await open("A");
  const earlier = { ...message.data, messageId: "33333333-3333-4333-8333-333333333333" };
  await first.ledger.claim(earlier);
  await first.ledger.idle();

  const restart = await open("B");
  const sent: string[] = [];
  const relay = await restart.connect(newDevice(), {
    link: { path: "relay", send: (payloads) => { sent.push(...payloads); } },
    sent, closed: [],
  });
  const direct = await restart.connect();
  await Promise.all([relay.send(hello), direct.send(hello)]);
  await Promise.all([relay.send(message), direct.send(message)]);
  assert.deepEqual(relay.drain(), [delivered, delivered]);
  assert.deepEqual(direct.drain(), [delivered, delivered]);
  assert.deepEqual(restart.messages, [message.data]);
  await restart.ledger.idle();
  assert.equal((await runs().lookup(messageId))?.boot, "B", "the winning copy was durably claimed in the new boot");
  assert.deepEqual(restart.lines, [`yorozu: duplicate message skipped ${messageId} accepted boot same`]);
});

test("delivered waits until the accepted write has landed", async () => {
  const release = Promise.withResolvers<void>();
  storeHost.register = (_namespace: string, _key: string, value: RunRecord) => value.state === "accepted" ? release.promise : undefined;
  const h = await open("A");
  const device = await h.connect();
  await device.send(hello);
  const sending = device.send(message);
  for (let i = 0; i < 10; i++) await setImmediate();
  assert.deepEqual(device.drain(), [], "no delivered before the accepted write lands");
  assert.deepEqual(h.messages, []);
  assert.equal(await runs().lookup(messageId), undefined);
  release.resolve();
  await sending;
  assert.equal((await runs().lookup(messageId))?.state, "accepted");
  assert.deepEqual(device.drain(), [delivered]);
  assert.deepEqual(h.messages, [message.data]);
  assert.deepEqual(h.lines, []);
  await h.ledger.idle();
});

test("delivered goes out at the deadline when the accepted write is slow", async (t) => {
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  storeHost.register = (_namespace: string, _key: string, value: RunRecord) => value.state === "accepted" ? release.promise : undefined;
  const h = await open("A", 20);
  const device = await h.connect();
  await device.send(hello);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sending = device.send(message);
  for (let i = 0; i < 10; i++) await setImmediate();
  t.mock.timers.tick(19);
  for (let i = 0; i < 10; i++) await setImmediate();
  assert.deepEqual(device.drain(), [], "no delivered before the deadline");
  t.mock.timers.tick(1);
  await sending;
  assert.deepEqual(device.drain(), [delivered]);
  assert.deepEqual(h.messages, [message.data]);
  assert.deepEqual(h.lines, [`yorozu: run ledger write slow ${messageId} accepted`]);
  assert.equal(await runs().lookup(messageId), undefined, "the write is still in flight");
  release.resolve();
  await h.ledger.idle();
  assert.equal((await runs().lookup(messageId))?.state, "accepted");
});

test("residual: a slow accepted write can be delivered, then lost across a restart before it lands", async (t) => {
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  storeHost.register = (_namespace: string, _key: string, value: RunRecord) => value.state === "accepted" ? release.promise : undefined;
  const first = await open("A", 20);
  const device = await first.connect();
  await device.send(hello);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sending = device.send(message);
  for (let i = 0; i < 10; i++) await setImmediate();
  t.mock.timers.tick(20);
  await sending;
  t.mock.timers.reset();
  assert.deepEqual(device.drain(), [delivered], "delivered went out at the deadline");
  assert.equal(await runs().lookup(messageId), undefined, "the accepted write is still in flight");

  const restart = await open("B");
  await restart.ledger.sweep(async () => {});
  const b = await restart.connect();
  await b.send(hello);
  assert.deepEqual(b.drain(), [], "the new boot has no record, so it cannot report Interrupted");
  assert.deepEqual(restart.messages, []);
  assert.equal(await runs().lookup(messageId), undefined);
});
