import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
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

test("a delayed generation-1 cron sendText enters the recreated generation 3 (#942)", async () => {
  const { yorozuPlugin } = await import("../src/channel.ts");
  const cronConv = "44444444-4444-4444-8444-444444444444";
  const cronKey = key.replace(convId, cronConv);
  gateway.sessions.set(cronKey, { sessionId: "cron-first" });
  const h = await GenerationHost.open(agent);
  try {
    assert.equal(h.journal.state(cronConv)?.generation, 1);
    const release = Promise.withResolvers<void>();
    const sendText = () => yorozuPlugin.outbound!.sendText!({ cfg: {}, to: "owner", threadId: cronConv, text: "late cron" });
    const delayed = release.promise.then(sendText);
    await h.patch({ convId: cronConv, deleted: true });
    assert.equal(h.journal.state(cronConv)?.generation, 2);
    await assert.rejects(sendText(), /conversation is not live/);
    gateway.sessions.set(cronKey, { sessionId: "cron-second" });
    const live = await h.refresh(cronConv);
    assert.equal(live?.generation, 3);
    release.resolve();
    const { messageId: id } = await delayed;
    const reply = gateway.sent.find((e: Event) => e.kind === "reply" && e.data.messageId === id);
    assert.equal(reply?.data.generation, 3, "flip when #942 supplies durable cron origin identity");
    assert.equal(reply.data.turnId, undefined);
    assert.ok(reply.data.transcriptRev > live!.transcriptRev);
    assert.equal(reply.data.transcriptRev, h.journal.state(cronConv)?.transcriptRev);
    assert.deepEqual(await cardKeys(cronConv), [`cron-second:media:${id}`]);
  } finally {
    await h.close();
  }
});

test("the host offer and each device hello independently gate journal paging and broadcasts", async () => {
  const { PEER_INFO } = await import("../src/envelope.ts");
  assert.ok(caps.every(cap => PEER_INFO.capabilities.includes(cap)));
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
    const idsOnly = await h.connect(newDevice());
    await a.send({ kind: "peer_info", data: { ...peer, capabilities: caps } });
    await b.send({ kind: "peer_info", data: { ...peer, capabilities: caps.slice(1) } });
    await idsOnly.send({ kind: "peer_info", data: { ...peer, capabilities: caps.slice(0, 1) } });
    const request: Event = { kind: "conv_list", data: { journalAfter: 0 } };
    await a.send(request);
    await b.send(request);
    await idsOnly.send(request);
    assert.deepEqual(flags, [offered === caps, false, false]);
    assert.deepEqual(a.wire(), [offered === caps ? versioned : legacy]);
    assert.deepEqual(b.wire(), [legacy]);
    assert.deepEqual(idsOnly.wire(), [legacy]);
    h.hub.broadcast([versioned]);
    assert.deepEqual(a.wire(), [offered === caps ? versioned : legacy]);
    assert.deepEqual(b.wire(), [legacy]);
    assert.deepEqual(idsOnly.wire(), [legacy]);
  }
  assert.deepEqual(browserOutput(versioned), [legacy]);
});

const typing = (active: boolean): Event => ({ kind: "typing", data: { convId, active } });

test("typing and session changes that OpenClaw raises outside the plugin's runtime scope still reach the devices", async (t) => {
  const { handleMessage } = await import("../src/conversation.ts");
  const { announce } = await import("../src/sessions.ts");
  type Turn = { dispatcherOptions: { typingCallbacks: { onReplyStart(): Promise<void> } } };
  const scope = new AsyncLocalStorage<true>();
  const entered = Promise.withResolvers<Turn>();
  const release = Promise.withResolvers<void>();
  gateway.sessions.set(key, { sessionId: "scoped" });
  gateway.sent.length = 0;
  gateway.runtimeScope = scope;
  gateway.queued = true;
  gateway.run = async (_deliver: unknown, _start: unknown, _ctx: unknown, turn: Turn) => {
    entered.resolve(turn);
    await release.promise;
  };
  t.after(() => Object.assign(gateway, { runtimeScope: undefined, queued: false, run: undefined }));
  const message: Message = { convId, messageId: randomUUID(), text: "question" };
  const h = await scope.run(true, () => GenerationHost.open(agent));
  try {
    assert.equal(await scope.run(true, () => h.bind(message)), true);
    const ctx = { cfg: {}, accountId: "default", agent, mediaMaxBytes: 1, presentationSdk: {}, generations: h };
    const done = scope.run(true, () => handleMessage(ctx as never, message));
    const turn = await entered.promise;
    await turn.dispatcherOptions.typingCallbacks.onReplyStart();
    await h.serial(async () => {});
    assert.deepEqual(gateway.sent.map((e: Event) => e.kind), ["run_started", "typing"]);

    gateway.sessions.set(key, { sessionId: "scoped", label: "Renamed" });
    await announce(agent, convId);
    const update = gateway.sent.at(-1) as Event;
    assert.ok(update.kind === "conv_update");
    assert.equal(update.data.title, "Renamed");
    release.resolve();
    await done;
  } finally {
    release.resolve();
    await scope.run(true, () => h.close());
  }
});

test("a turn whose conversation is reset under it still stops its typing, and sends nothing else", async () => {
  const message: Message = { convId, messageId: randomUUID(), text: "/new" };
  gateway.sessions.set(key, { sessionId: "before-reset" });
  const h = await GenerationHost.open(agent);
  const sent: Event[] = [];
  const emit = (...events: Event[]) => h.emit(message, events, false, out => sent.push(...out));
  try {
    assert.equal(await h.bind(message), true);
    assert.equal(await emit(typing(true)), true);
    gateway.sessions.set(key, { sessionId: "after-reset" });
    const late: Event = { kind: "reply", data: { convId, messageId: randomUUID(), text: "late", ts: 1 } };
    assert.equal(await emit(typing(true), late, typing(false)), false);
    assert.deepEqual(sent.map(e => e.kind === "typing" && e.data.active), [true, false]);
  } finally {
    await h.close();
  }
});

test("only a reply that is not the turn's last asks the hub to keep typing up", async (t) => {
  const { handleMessage, sendConversationText } = await import("../src/conversation.ts");
  type Deliver = (payload: { text: string }, info: { kind: "block" | "final" }) => Promise<void>;
  const replies: [string, boolean][] = [];
  gateway.broadcast = (events: Event[], _generationOnly?: boolean, interim = false) => {
    for (const event of events) if (event.kind === "reply") replies.push([event.data.text, interim]);
  };
  const id = randomUUID();
  gateway.run = async (deliver: Deliver) => {
    await deliver({ text: "Looking" }, { kind: "block" });
    await sendConversationText({ cfg: {}, threadId: id, text: "Halfway" });
    await deliver({ text: "Done" }, { kind: "final" });
  };
  t.after(() => Object.assign(gateway, { broadcast: undefined, run: undefined }));
  await handleMessage({ cfg: {}, accountId: "default", agent, mediaMaxBytes: 1, presentationSdk: {} } as never, { convId: id, messageId: randomUUID(), text: "question" });
  assert.deepEqual(replies, [["Looking", true], ["Halfway", true], ["Done", false]]);
});
