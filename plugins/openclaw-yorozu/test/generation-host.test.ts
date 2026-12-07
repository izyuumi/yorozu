import assert from "node:assert/strict";
import { test } from "node:test";
import "./genui-hooks.ts";
import { host as gateway } from "./genui-host.js";
import { host, newDevice, peer, convId, messageId } from "./hub-host.ts";
import type { Event, Message } from "../src/envelope.ts";

const { GenerationHost } = await import("../src/generation-host.ts");
const { storeCard, cardKeys } = await import("../src/presentations.ts");
const { browserOutput } = await import("../src/hub.ts");
const caps = ["history-request-id", "conversation-generation"];
const agent = "main";
const key = `agent:${agent}:yorozu:direct:owner:thread:${convId}`;

test("history and final evidence survive restart, erase retries card cleanup before serving", async () => {
  gateway.sessions.set(key, { sessionId: "first" });
  const replyId = "33333333-3333-4333-8333-333333333333";
  gateway.transcripts.set("first", [
    { type: "message", seq: 1, message: { role: "user", content: "question", __openclaw: { transport: { messageId } } } },
    { type: "message", seq: 2, id: replyId, message: { role: "assistant", content: "answer" } },
  ]);
  const message: Message = { convId, messageId, turnId: "client-turn", text: "question" };
  const reply: Event = { kind: "reply", data: { convId, messageId: replyId, text: "answer", ts: 1 } };
  let h = await GenerationHost.open(agent);
  const read = async () => {
    const answer = await h.read({}, { kind: "history", data: { convId, generation: 1, requestId: "abcdefghijklmnopqrstuv" } });
    assert.ok(answer.kind === "history" && "items" in answer.data);
    return answer.data;
  };
  const sent: Event[] = [];
  try {
    assert.equal(await h.bind(message), true);
    await h.emit(message, [reply], true, events => sent.push(...events));
    assert.equal(sent.length, 1);
    const page = await read();
    assert.deepEqual(page.items.map(i => [i.turnId, i.finalAnswer]), [["client-turn", undefined], ["client-turn", true]]);
    assert.equal((sent[0]!.data as { transcriptRev: number }).transcriptRev, page.transcriptRev);
    await h.close();
    h = await GenerationHost.open(agent);
    assert.deepEqual(await read(), page);
    await storeCard(convId, "first:card", { reply: [{ messageId: replyId, text: "answer", ts: 1 }] });
    gateway.delete = () => { throw new Error("interrupted cleanup"); };
    await assert.rejects(h.patch({ convId, deleted: true }), /interrupted cleanup/);
    assert.equal(gateway.sessions.get(key).sessionId, "first");
    await h.close();
    gateway.delete = undefined;
    h = await GenerationHost.open(agent);
    const erased = await read();
    assert.equal(erased.state, "erased");
    assert.deepEqual(erased.items, []);
    assert.deepEqual(await cardKeys(convId), []);
    gateway.sessions.set(key, { sessionId: "second" });
    gateway.transcripts.set("second", []);
    const recreated = await read();
    assert.equal(recreated.generation, erased.generation! + 1);
    assert.equal(await h.bind(message), false);
    await h.emit(message, [reply], true, events => sent.push(...events));
    assert.equal(sent.length, 1);
  } finally {
    gateway.delete = undefined;
    await h.close();
  }
});

test("the host offer and each device hello independently gate journal paging and broadcasts", async () => {
  const row = { convId, updatedAt: 5, rev: 2, generation: 3, state: "live" as const, metadataRev: 1, transcriptRev: 2 };
  const versioned: Event = { kind: "conv_list", data: { conversations: [row], journalAfter: 0, journalThrough: 1, journalNext: 1, journal: [{ ...row, seq: 1 }] } };
  const legacy = { kind: "conv_list", data: { conversations: [{ convId, updatedAt: 5, rev: 2 }] } };
  for (const offered of [caps, caps.slice(0, 1), caps.slice(1)]) {
    const flags: boolean[] = [];
    const h = host({ peerInfo: () => ({ ...peer, capabilities: offered }), dispatch: async req => {
      flags.push(req.generation);
      assert.equal("journalAfter" in req.event.data, req.generation);
      req.reply([versioned]);
      return true;
    } });
    const a = await h.connect();
    const b = await h.connect(newDevice());
    await a.send({ kind: "peer_info", data: { ...peer, capabilities: caps } });
    await b.send({ kind: "peer_info", data: { ...peer, capabilities: caps.slice(1) } });
    const request: Event = { kind: "conv_list", data: { journalAfter: 0 } };
    await a.send(request);
    await b.send(request);
    assert.deepEqual(flags, [offered === caps, false]);
    assert.deepEqual(a.wire(), [offered === caps ? versioned : legacy]);
    assert.deepEqual(b.wire(), [legacy]);
    h.hub.broadcast([versioned]);
    assert.deepEqual(a.wire(), [offered === caps ? versioned : legacy]);
    assert.deepEqual(b.wire(), [legacy]);
  }
  assert.deepEqual(browserOutput(versioned), [legacy]);
});
