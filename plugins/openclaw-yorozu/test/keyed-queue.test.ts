import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inOrderAcks, keyedQueue } from "../src/keyed-queue.ts";

test("a slow task for one device does not delay another, and each device stays in order", async () => {
  const errors: unknown[] = [];
  const run = keyedQueue((error) => errors.push(error));
  const order: string[] = [];
  const slow = Promise.withResolvers<void>();
  const a1 = run("A", async () => { order.push("A1 start"); await slow.promise; order.push("A1 end"); });
  const a2 = run("A", () => { order.push("A2"); });
  await run("B", () => { order.push("B1"); });
  assert.deepEqual(order, ["A1 start", "B1"], "B ran while A1 was still waiting; A2 waits behind A1");
  slow.resolve();
  await Promise.all([a1, a2]);
  assert.deepEqual(order, ["A1 start", "B1", "A1 end", "A2"]);

  await run("A", () => { throw new Error("boom"); });
  await run("A", () => { order.push("A3"); });
  assert.equal(errors.length, 1, "a failed task is reported");
  assert.equal(order.at(-1), "A3", "and does not stop the queue");
});

test("relay acks are cumulative, so a later frame is acked only once every earlier one is handled", () => {
  const acked: number[] = [];
  const acks = inOrderAcks((seq) => acked.push(seq));
  for (const seq of [1, 2, 3]) acks.take(seq);
  acks.done(2);
  acks.done(3);
  assert.deepEqual(acked, [], "frame 1 is still being handled");
  acks.done(1);
  assert.deepEqual(acked, [3]);
  acks.take(4);
  acks.done(4);
  assert.deepEqual(acked, [3, 4]);
});

test("the relay host hands each device's box frames to its own queue", () => {
  const source = readFileSync(new URL("../src/relay.ts", import.meta.url), "utf8");
  assert.match(source, /perDevice\(opened\.deviceKey, \(\) => hub\.handle\(opened\)\)/);
  assert.doesNotMatch(source, /await hub\.handle\(/, "the socket queue never waits on a device's turn");
});
