import assert from "node:assert/strict";
import { test } from "node:test";
import { convId, hello, host, newDevice } from "./hub-host.ts";
import type { Event } from "../src/envelope.ts";

const capability = "system_approval_v1";
const modern: Event = { kind: "peer_info", data: { ...hello.data, capabilities: [capability] } };
const otherConv = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const card: Event = { kind: "system_approval", data: {
  convId, cardId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", revision: 1,
  status: "pending", expiresAtMs: 1000, summary: "Change a test model",
} };

test("encrypted approval updates go only to capable subscribed sessions, and decisions require that subscription", async () => {
  const dispatched: Event[] = [];
  const h = host({
    peerInfo: () => ({ ...hello.data, capabilities: [capability] }),
    dispatch: async ({ event }) => { dispatched.push(event); return true; },
  });
  const right = await h.connect();
  const other = await h.connect(newDevice());
  const legacy = await h.connect(newDevice());
  await right.send(modern);
  await other.send(modern);
  await legacy.send(hello);
  const sync: Event = { kind: "system_approval_sync", data: { convId } };
  const decide: Event = { kind: "system_approval_decision", data: {
    convId, cardId: card.data.cardId, decision: "allow-once",
  } };
  await legacy.send(sync);
  assert.equal((legacy.wire()[0] as Event | undefined)?.kind, "error");
  await other.send({ ...sync, data: { convId: otherConv } });
  await other.send(decide);
  assert.equal((other.wire()[0] as Event | undefined)?.kind, "error");
  await right.send(sync);
  h.hub.broadcast([card]);
  assert.deepEqual(right.wire(), [card]);
  assert.deepEqual(other.wire(), []);
  assert.deepEqual(legacy.wire(), []);
  await right.send(decide);
  assert.deepEqual(dispatched, [{ ...sync, data: { convId: otherConv } }, sync, decide]);
  const replacement = await h.connect(newDevice());
  await replacement.send(modern);
  await replacement.send(decide);
  assert.equal((replacement.wire()[0] as Event | undefined)?.kind, "error");
  assert.equal(dispatched.length, 3);
});
