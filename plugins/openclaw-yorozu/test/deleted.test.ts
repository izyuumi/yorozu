import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Event, Message, ReadCursor } from "../src/envelope.ts";
import { host as store } from "./genui-host.js";
import { hello, host as hubHost } from "./hub-host.ts";

const stub = new URL("./genui-host.js", import.meta.url).href;
const gateway = /\/src\/(runtime|relay|push|activity|attachments|reactions|keys|cron|updates)\.(js|ts)$/;
registerHooks({
  resolve(specifier, context, next) {
    const target = /^(\.|file:)/.test(specifier) && context.parentURL ? new URL(specifier, context.parentURL).href : specifier;
    if (specifier.startsWith("openclaw/") || gateway.test(target)) return { url: stub, shortCircuit: true };
    if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL) {
      const ts = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(ts)) return next(ts.href, context);
    }
    return next(specifier, context);
  },
});

const deleted = await import("../src/deleted.ts");
const { admit, gone, isDeleted, keepReopenable, takeCursor } = deleted;
const { applyPatch, retireIfDeleted } = await import("../src/sessions.ts");
const { answerRequest, listConversations } = await import("../src/history.ts");
const { runParked, park } = await import("../src/retry.ts");
const { handleMessage } = await import("../src/conversation.ts");
const { mergeCursor } = await import("../src/reads.ts");

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sessionKey = (convId: string) => `agent:main:yorozu:direct:owner:thread:${convId}`;
const settle = async () => {
  for (let i = 0; i < 20; i++) await setImmediate();
};
const rows = (namespace: string): Map<string, unknown> => store.stores.get(namespace) ?? new Map();
const log = { info() {}, warn() {}, error() {}, debug() {} };
const ctx = { cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1, presentationSdk: {}, log } as never;

function live(n: number) {
  const convId = uuid(n);
  store.sessions.set(sessionKey(convId), { sessionId: `session-${n}`, label: "Trip" });
  store.transcripts.set(`session-${n}`, []);
  return convId;
}

async function deletedConversation(n: number) {
  const convId = live(n);
  assert.equal(await applyPatch("main", { convId, deleted: true }), undefined);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
  store.sent.length = 0;
  return convId;
}

const cursor = (convId: string, ts = 10, unread = false): ReadCursor => ({ convId, messageId: uuid(9_999), ts, unread });

beforeEach(() => {
  store.sent.length = 0;
  store.register = undefined;
  store.lookup = undefined;
  store.delete = undefined;
  store.entries = undefined;
});

function hub() {
  const claims: string[] = [];
  const h = hubHost({ admit, claim: (message) => { claims.push(message.messageId); return undefined; } });
  return { ...h, claims };
}

test("a send, a wire replay and a retry with a new id to a deleted conversation are refused before claim, Delivered and onMessage", async () => {
  const convId = await deletedConversation(1);
  const h = hub();
  const device = await h.connect();
  await device.send(hello);
  for (const messageId of [uuid(11), uuid(11), uuid(12)]) {
    await device.send({ kind: "message", data: { convId, messageId, text: "again" } });
    assert.deepEqual(device.drain(), [gone(convId)], messageId);
  }
  assert.deepEqual(h.claims, []);
  assert.deepEqual(h.messages, []);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
});

test("a never-seen conversation still takes its first message and its empty first history page", async () => {
  const convId = uuid(2);
  const h = hub();
  const device = await h.connect();
  await device.send(hello);
  const message: Message = { convId, messageId: uuid(21), text: "first" };
  await device.send({ kind: "message", data: message });
  assert.deepEqual(device.drain(), [{ kind: "delivered", data: { convId, messageId: message.messageId } }]);
  assert.deepEqual(h.claims, [message.messageId]);
  assert.deepEqual(h.messages, [message]);
  assert.deepEqual(await answerRequest({} as never, "main", { kind: "history", data: { convId } }),
    { kind: "history", data: { convId, items: [], more: false, rev: 0 } });
  assert.equal(await isDeleted(convId), false);
});

test("a parked retry for a deleted conversation is dropped without running", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const convId = live(3);
  const kept = live(4);
  await park({ convId, messageId: uuid(31), text: "parked" }, 0);
  await park({ convId: kept, messageId: uuid(41), text: "parked" }, 0);
  await applyPatch("main", { convId, deleted: true });
  const ran: string[] = [];
  const controller = new AbortController();
  runParked(controller.signal, (message) => ran.push(message.messageId));
  t.mock.timers.tick(5_000);
  await settle();
  controller.abort();
  assert.deepEqual(ran, [uuid(41)]);
  assert.equal(rows("retry").has(uuid(31)), false);
});

test("a read cursor for a deleted conversation is refused and purged; a never-seen one still merges", async () => {
  const convId = await deletedConversation(5);
  await mergeCursor(cursor(convId));
  const published: ReadCursor[] = [];
  assert.equal(await takeCursor(cursor(convId, 20), (merged) => published.push(merged)), false);
  assert.deepEqual(published, []);
  assert.equal(rows("read").has(convId), false);
  const fresh = uuid(6);
  assert.equal(await takeCursor(cursor(fresh), (merged) => published.push(merged)), true);
  assert.deepEqual(published, [cursor(fresh)]);
  assert.equal(rows("read").has(fresh), true);
});

test("the handshake cursor replay skips and purges cursors of deleted conversations", async () => {
  const kept = live(7);
  const convId = live(8);
  await mergeCursor(cursor(kept));
  await mergeCursor(cursor(convId));
  rows("deleted").set(convId, 1);
  const restarted = await import("../src/deleted.ts?replay");
  assert.deepEqual((await restarted.liveCursors()).map((c) => c.convId).filter((id) => id === kept || id === convId), [kept]);
  assert.equal(rows("read").has(convId), false);
  assert.equal(rows("read").has(kept), true);
});

test("rename, archive and pin of a deleted conversation answer deleted without side effects; a repeated delete stays harmless", async () => {
  const convId = await deletedConversation(9);
  const before = structuredClone([...store.sessions]);
  for (const patch of [{ title: "New" }, { archived: false }, { archived: true }, { pinned: true }]) {
    assert.deepEqual(await applyPatch("main", { convId, ...patch }), gone(convId), JSON.stringify(patch));
  }
  assert.deepEqual([...store.sessions], before);
  assert.deepEqual(store.sent, []);
  store.sessions.set(sessionKey(convId), { sessionId: "session-again" });
  assert.equal(await applyPatch("main", { convId, deleted: true }), undefined);
  assert.equal(await applyPatch("main", { convId, deleted: true }), undefined);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
  assert.deepEqual(store.sent, [gone(convId), gone(convId)]);
});

test("history of a deleted conversation answers an empty page then deleted; the list leaves it out", async () => {
  const convId = await deletedConversation(10);
  store.sessions.set(sessionKey(convId), { sessionId: "session-10" });
  const answer = await answerRequest({} as never, "main", { kind: "history", data: { convId, before: 5 } });
  assert.deepEqual(answer, [{ kind: "history", data: { convId, before: 5, items: [], more: false, rev: 0 } }, gone(convId)]);
  assert.equal((await listConversations("main")).conversations.some((c) => c.convId === convId), false);
});

test("a deletion survives a restart of the plugin", async () => {
  const convId = await deletedConversation(11);
  assert.equal(rows("deleted").has(convId), true);
  const restarted = await import("../src/deleted.ts?restart");
  assert.equal(await restarted.isDeleted(convId), true);
  assert.equal(await restarted.isDeleted(uuid(12)), false);
  assert.equal(await restarted.admit(convId, async () => assert.fail("admitted")), false);
});

test("the deletion is recorded before cleanup, so a delete that fails halfway still fences and a retry finishes it", async () => {
  const convId = live(13);
  await mergeCursor(cursor(convId));
  store.delete = async (namespace: string) => {
    if (namespace === "read") throw new Error("store down");
  };
  const failed = await applyPatch("main", { convId, deleted: true });
  store.delete = undefined;
  assert.equal(failed?.kind, "error");
  assert.equal(rows("read").has(convId), true);
  assert.equal(await isDeleted(convId), true);
  assert.equal(await admit(convId, async () => assert.fail("admitted")), false);
  assert.equal(await applyPatch("main", { convId, deleted: true }), undefined);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
  assert.equal(rows("read").has(convId), false);
});

test("the sign-in conversation is never remembered as deleted", async () => {
  const convId = live(14);
  keepReopenable(convId);
  assert.equal(await applyPatch("main", { convId, deleted: true }), undefined);
  assert.equal(await isDeleted(convId), false);
  assert.equal(await admit(convId, async () => {}), true);
});

test("a delete that wins fences a send and a cursor queued behind it", async () => {
  const convId = live(15);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  store.register = async (namespace: string) => {
    if (namespace === "deleted") await held;
  };
  const order: string[] = [];
  const deleting = applyPatch("main", { convId, deleted: true }).then(() => order.push("delete"));
  await settle();
  const sending = admit(convId, async () => { order.push("send"); }).then((ok) => order.push(`send ${ok}`));
  const reading = takeCursor(cursor(convId), () => order.push("cursor")).then((ok) => order.push(`cursor ${ok}`));
  await settle();
  assert.deepEqual(order, []);
  release();
  await Promise.all([deleting, sending, reading]);
  store.register = undefined;
  assert.deepEqual(order, ["delete", "send false", "cursor false"]);
  assert.equal(rows("read").has(convId), false);
});

test("a create that wins still gets retired by a delete queued behind it", async () => {
  const convId = uuid(16);
  let release!: () => void;
  const claimed = new Promise<void>((resolve) => { release = resolve; });
  const order: string[] = [];
  const sending = admit(convId, async () => {
    await claimed;
    order.push("send");
  }).then((ok) => order.push(`send ${ok}`));
  await settle();
  const deleting = applyPatch("main", { convId, deleted: true }).then(() => order.push("delete"));
  const reading = takeCursor(cursor(convId), () => order.push("cursor")).then((ok) => order.push(`cursor ${ok}`));
  await settle();
  assert.deepEqual(order, []);
  release();
  await Promise.all([sending, deleting, reading]);
  assert.deepEqual(order, ["send", "send true", "delete", "cursor false"]);
  store.sessions.set(sessionKey(convId), { sessionId: "recorded-late" });
  store.sent.length = 0;
  assert.equal(await retireIfDeleted("main", convId), true);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
  assert.deepEqual(store.sent, [gone(convId)]);
  assert.equal(await retireIfDeleted("main", uuid(17)), false);
});

test("a turn running when its conversation is deleted sends no reply and is retired when it ends", async () => {
  const convId = live(18);
  store.run = async (deliver: (payload: unknown, info: { kind: string }) => Promise<void>) => {
    await applyPatch("main", { convId, deleted: true });
    store.sessions.set(sessionKey(convId), { sessionId: "recorded-by-turn" });
    store.sent.length = 0;
    await deliver({ text: "late reply" }, { kind: "final" });
  };
  try {
    await handleMessage(ctx, { convId, messageId: uuid(181), text: "hello" });
  } finally {
    store.run = undefined;
  }
  await settle();
  const sent = store.sent as Event[];
  assert.deepEqual(sent.filter((event) => event.kind === "reply"), []);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
  assert.ok(sent.some((event) => event.kind === "conv_update" && event.data.deleted === true));
});
