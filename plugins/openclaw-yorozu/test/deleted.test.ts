import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { after, beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Event, Message, ReadCursor } from "../src/envelope.ts";
import type { HubOptions } from "../src/hub.ts";
import type { RelayHostOptions } from "../src/relay.ts";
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

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sessionKey = (convId: string) => `agent:main:yorozu:direct:owner:thread:${convId}`;
const log = { info() {}, warn() {}, error() {}, debug() {} };
const ctx = { cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1, presentationSdk: {}, log } as never;

function live(n: number) {
  const convId = uuid(n);
  store.sessions.set(sessionKey(convId), { sessionId: `session-${n}`, label: "Trip" });
  store.transcripts.set(`session-${n}`, []);
  return convId;
}

const seeded = live(60);
const deleted = await import("../src/deleted.ts");
const { admit, gone, keepReopenable, life, replayCursors, resumeDeletes, takeCursor } = deleted;
const { listConversations } = await import("../src/history.ts");
const { requeue, runParked } = await import("../src/retry.ts");
const { dropTurn, handleMessage, liveTurn } = await import("../src/conversation.ts");
const { routeMessage } = await import("../src/hermes-turn.ts");
const { mergeCursor } = await import("../src/reads.ts");
const { yorozuPlugin } = await import("../src/channel.ts");

const plugin = yorozuPlugin as unknown as { base: { gateway: { startAccount(ctx: unknown): Promise<void> } } };
const account = { accountId: "default", agent: "main", relayUrl: "wss://relay.invalid", directPort: null, directBonjour: false };
const started = new AbortController();
store.holdRelay = true;
const running = plugin.base.gateway.startAccount({ account, abortSignal: started.signal, cfg: {}, log, setStatus() {} });
while (!store.relay) await Promise.race([running, setImmediate()]);
after(async () => {
  started.abort();
  await running;
});
const relay = store.relay as RelayHostOptions;

const settle = async () => {
  for (let i = 0; i < 30; i++) await setImmediate();
};
const rows = (namespace: string): Map<string, unknown> => store.stores.get(namespace) ?? new Map();
const cursor = (convId: string, ts = 10, unread = false): ReadCursor => ({ convId, messageId: uuid(9_999), ts, unread });
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
};
const deletedUpdates = () => (store.sent as Event[]).filter((event) => event.kind === "conv_update" && event.data.deleted)
  .map(({ data }) => gone(data.convId));
const refusal = (convId: string, messageId: string): Event[] => [
  { kind: "error", data: { code: "bad_request", message: "this conversation was deleted", messageId } },
  gone(convId),
];
const request = async (event: Event, versioned = false) => {
  const replies: Event[] = [];
  const answer = await relay.onRequest!(event, (events) => replies.push(...events), versioned);
  return [...replies, ...(Array.isArray(answer) ? answer : answer ? [answer] : [])];
};
const remove = (convId: string) => request({ kind: "conv_patch", data: { convId, deleted: true } });

async function deletedConversation(n: number) {
  const convId = live(n);
  assert.deepEqual(await remove(convId), []);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
  assert.equal(await life(convId), "deleted");
  store.sent.length = 0;
  return convId;
}

beforeEach(() => {
  store.sent.length = 0;
  store.register = undefined;
  store.lookup = undefined;
  store.delete = undefined;
  store.entries = undefined;
  store.record = undefined;
  store.run = undefined;
  store.stage = undefined;
  store.listing = undefined;
  store.calls = undefined;
});

async function connected(claim: HubOptions["claim"] = relay.claim) {
  const claims: string[] = [];
  const h = hubHost({
    admit,
    bind: relay.bind,
    onMessage: store.relayMessage,
    claim: (message, deviceKey) => {
      claims.push(message.messageId);
      return claim!(message, deviceKey);
    },
  });
  const device = await h.connect();
  await device.send(hello);
  return { device, claims };
}

const dispatched = () => (store.calls ?? []).filter((call: { kind: string }) => call.kind === "dispatch");

test("a send, a wire replay and a retry with a new id to a deleted conversation get a message-scoped bad_request and the deleted update, before claim, Delivered and dispatch", async () => {
  const convId = await deletedConversation(1);
  store.calls = [];
  const { device, claims } = await connected();
  for (const messageId of [uuid(11), uuid(11), uuid(12)]) {
    await device.send({ kind: "message", data: { convId, messageId, text: "again" } });
    assert.deepEqual(device.drain(), refusal(convId, messageId), messageId);
  }
  await settle();
  assert.deepEqual(claims, []);
  assert.deepEqual(dispatched(), []);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
});

test("a never-seen conversation still takes its first message and its empty first history page", async () => {
  const convId = uuid(2);
  store.calls = [];
  const { device } = await connected();
  const message: Message = { convId, messageId: uuid(21), text: "first" };
  await device.send({ kind: "message", data: message });
  await settle();
  assert.deepEqual(device.drain(), [{ kind: "delivered", data: { convId, messageId: message.messageId } }]);
  assert.deepEqual(dispatched().map((call: { messageId: string }) => call.messageId), [message.messageId]);
  assert.deepEqual(await request({ kind: "history", data: { convId } }), [{ kind: "history", data: { convId, items: [], more: false, rev: 0 } }]);
  assert.equal(await life(convId), "live");
});

test("a delete arriving during the first record waits for the record and the dispatch handoff, then retires the new session and fences the reply", async () => {
  const convId = uuid(30);
  const { device } = await connected();
  const record = gate();
  const order: string[] = [];
  store.record = async () => {
    order.push("record");
    await record.opened;
    store.sessions.set(sessionKey(convId), { sessionId: "first-30" });
  };
  const replied = gate();
  store.run = async (deliver: (payload: unknown, info: { kind: string }) => Promise<void>) => {
    order.push("dispatched");
    await replied.opened;
    await deliver({ text: "late reply" }, { kind: "final" });
  };
  const sending = device.send({ kind: "message", data: { convId, messageId: uuid(301), text: "first" } });
  await settle();
  const deleting = remove(convId).then(() => order.push("deleted"));
  await settle();
  assert.deepEqual(order, ["record"]);
  record.open();
  await Promise.all([sending, deleting]);
  assert.deepEqual(order, ["record", "dispatched", "deleted"]);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
  replied.open();
  await settle();
  assert.deepEqual(deletedUpdates(), [gone(convId)]);
  assert.equal((store.sent as Event[]).some((event) => event.kind === "reply"), false);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
  store.calls = [];
  await device.send({ kind: "message", data: { convId, messageId: uuid(302), text: "again" } });
  assert.deepEqual(device.drain().slice(-2), refusal(convId, uuid(302)));
  assert.deepEqual(dispatched(), []);
});

test("a delete that wins fences a send and a cursor queued behind it", async () => {
  const convId = live(15);
  const held = gate();
  store.register = async (namespace: string) => {
    if (namespace === "deleted") await held.opened;
  };
  const { device, claims } = await connected();
  const order: string[] = [];
  const deleting = remove(convId).then(() => order.push("delete"));
  await settle();
  const sending = device.send({ kind: "message", data: { convId, messageId: uuid(151), text: "racing" } }).then(() => order.push("send"));
  const reading = takeCursor(cursor(convId), () => order.push("cursor merged")).then((state) => order.push(`cursor ${state}`));
  await settle();
  assert.deepEqual(order, []);
  held.open();
  await Promise.all([deleting, sending, reading]);
  assert.deepEqual(order, ["delete", "send", "cursor deleted"]);
  assert.deepEqual(device.drain(), refusal(convId, uuid(151)));
  assert.deepEqual(claims, []);
  assert.equal(rows("read").has(convId), false);
});

test("a due parked retry whose row removal is paused holds the conversation, so a delete waits and the run is handed off first", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const convId = live(3);
  await requeue({ convId, messageId: uuid(31), text: "parked" });
  const paused = gate();
  store.delete = async (namespace: string) => {
    if (namespace === "retry") await paused.opened;
  };
  const order: string[] = [];
  const controller = new AbortController();
  runParked(controller.signal, (message) => void order.push(`ran ${message.messageId}`));
  t.mock.timers.tick(5_000);
  await settle();
  const deleting = remove(convId).then(() => order.push("deleted"));
  await settle();
  assert.deepEqual(order, []);
  paused.open();
  await deleting;
  controller.abort();
  assert.deepEqual(order, [`ran ${uuid(31)}`, "deleted"]);
});

test("a parked native turn of a deleted conversation is discarded at the executor and its live turn settled", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const convId = live(4);
  const message: Message = { convId, messageId: uuid(41), text: "parked" };
  store.run = async () => {
    throw new Error("503 overloaded");
  };
  await handleMessage(ctx, message);
  assert.equal(rows("retry").has(message.messageId), true);
  assert.ok(liveTurn(convId));
  await remove(convId);
  const ran: string[] = [];
  const controller = new AbortController();
  runParked(controller.signal, (parked) => void ran.push(parked.messageId), dropTurn);
  t.mock.timers.tick(5_000);
  await settle();
  controller.abort();
  assert.deepEqual(ran, []);
  assert.equal(rows("retry").has(message.messageId), false);
  assert.equal(liveTurn(convId), undefined);
});

test("a delete during outbound staging stops the reply, its card and its notification", async () => {
  const convId = live(5);
  const staging = gate();
  store.stage = async () => {
    await staging.opened;
    return { attachments: [], failures: [] };
  };
  store.run = async (deliver: (payload: unknown, info: { kind: string }) => Promise<void>) =>
    deliver({ text: "with media", mediaUrl: "https://example.invalid/a.png" }, { kind: "final" });
  store.notifications.length = 0;
  const turn = handleMessage(ctx, { convId, messageId: uuid(51), text: "hello" });
  await settle();
  await remove(convId);
  staging.open();
  await turn;
  await settle();
  const sent = store.sent as Event[];
  assert.deepEqual(deletedUpdates(), [gone(convId)]);
  assert.equal(sent.some((event) => event.kind === "reply"), false);
  assert.deepEqual(store.notifications, []);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
});

test("routed messages waiting in the Hermes queue are dropped at the executor once their conversation is deleted", async () => {
  const convId = live(6);
  const queue = gate();
  let tail = Promise.resolve();
  const state = {
    serial: (_convId: string, fn: () => Promise<void>) => (tail = tail.then(() => queue.opened).then(fn)),
    routedToHermes: () => false,
    unsettled: () => [],
    session: () => undefined,
  };
  const deps = { client: {}, apiKey: "", state, keys: {}, turn: ctx, park: async () => false, log } as never;
  store.calls = [];
  const first = routeMessage(deps, { convId, messageId: uuid(61), text: "/backend hermes" });
  const second = routeMessage(deps, { convId, messageId: uuid(62), text: "waiting" });
  await settle();
  await remove(convId);
  queue.open();
  await Promise.all([first, second]);
  await settle();
  assert.deepEqual(dispatched(), []);
  assert.deepEqual(deletedUpdates(), [gone(convId)]);
  assert.equal(liveTurn(convId), undefined);
  assert.equal(store.sessions.has(sessionKey(convId)), false);
});

test("a session the Gateway removes is remembered as deleted even after a restart cleared the announcement cache, and a reappearing row is retired", async () => {
  assert.equal(await life(seeded), "live");
  store.sessions.delete(sessionKey(seeded));
  store.sessionChange({ agentId: "main", sessionKey: sessionKey(seeded) });
  await settle();
  assert.equal(await life(seeded), "deleted");
  assert.deepEqual(deletedUpdates(), [gone(seeded)]);
  const { device } = await connected();
  await device.send({ kind: "message", data: { convId: seeded, messageId: uuid(601), text: "stale" } });
  assert.deepEqual(device.drain(), refusal(seeded, uuid(601)));
  store.sent.length = 0;
  store.sessions.set(sessionKey(seeded), { sessionId: "reappeared", label: "Back" });
  store.sessionChange({ agentId: "main", sessionKey: sessionKey(seeded) });
  await settle();
  assert.equal(store.sessions.has(sessionKey(seeded)), false);
  assert.deepEqual(deletedUpdates(), [gone(seeded)]);
  const fresh = uuid(602);
  store.sessionChange({ agentId: "main", sessionKey: sessionKey(fresh) });
  await settle();
  assert.equal(await life(fresh), "live");
});

test("the handshake cursor replay checks each cursor under its own fence: a delete during the replay drops its cursor", async () => {
  const purging = await deletedConversation(7);
  const later = live(8);
  rows("read").set(purging, cursor(purging));
  await mergeCursor(cursor(later));
  const paused = gate();
  store.delete = async (namespace: string, key: string) => {
    if (namespace === "read" && key === purging) await paused.opened;
  };
  const replayed: string[] = [];
  const replay = replayCursors((data) => replayed.push(data.convId));
  await settle();
  store.delete = undefined;
  await remove(later);
  store.delete = async (namespace: string, key: string) => {
    if (namespace === "read" && key === purging) await paused.opened;
  };
  paused.open();
  await replay;
  assert.equal(replayed.includes(later), false);
  assert.equal(rows("read").has(purging), false);
  assert.equal(rows("read").has(later), false);
});

test("a cursor for a deleted conversation is answered deleted even when purging its old cursor fails", async () => {
  const convId = await deletedConversation(9);
  rows("read").set(convId, cursor(convId));
  store.delete = async (namespace: string) => {
    if (namespace === "read") throw new Error("store down");
  };
  const published: ReadCursor[] = [];
  assert.equal(await takeCursor(cursor(convId, 20), (merged) => published.push(merged)), "deleted");
  assert.deepEqual(published, []);
  store.delete = undefined;
  assert.equal(await takeCursor(cursor(convId, 30), (merged) => published.push(merged)), "deleted");
  assert.equal(rows("read").has(convId), false);
  const fresh = uuid(91);
  assert.equal(await takeCursor(cursor(fresh), (merged) => published.push(merged)), "live");
  assert.deepEqual(published, [cursor(fresh)]);
});

test("a history page being built when a delete arrives goes out before the deleted update; later requests get an empty page then deleted", async () => {
  const convId = live(10);
  store.transcripts.set("session-10", [{ type: "message", seq: 0, id: uuid(1001), message: { role: "user", content: "hi", timestamp: 1 } }]);
  const lookup = gate();
  store.lookup = async () => {
    await lookup.opened;
  };
  const order: string[] = [];
  const paging = relay.onRequest!({ kind: "history", data: { convId } }, (events) => order.push(...events.map((event) => event.kind)), false);
  await settle();
  const deleting = remove(convId).then(() => order.push(...(store.sent as Event[]).map((event) => event.kind)));
  await settle();
  assert.deepEqual(order, []);
  lookup.open();
  await Promise.all([paging, deleting]);
  assert.deepEqual(order, ["history", "conv_update"]);
  assert.deepEqual(await request({ kind: "history", data: { convId, before: 5 } }),
    [{ kind: "history", data: { convId, before: 5, items: [], more: false, rev: 0 } }, gone(convId)]);
});

test("the catalog drops a row whose delete completes while the list is being built", async () => {
  const convId = live(11);
  const listing = gate();
  store.listing = () => listing.opened;
  const answer = request({ kind: "conv_list" });
  await settle();
  store.listing = undefined;
  await remove(convId);
  listing.open();
  const [list] = await answer;
  assert.equal(list?.kind, "conv_list");
  assert.equal((list!.data as { conversations: { convId: string }[] }).conversations.some((row) => row.convId === convId), false);
  assert.equal((await listConversations("main")).conversations.some((row) => row.convId === convId), false);
});

test("rename, archive and pin of a deleted conversation answer deleted without side effects; a repeated delete stays harmless", async () => {
  const convId = await deletedConversation(12);
  const before = structuredClone([...store.sessions]);
  for (const patch of [{ title: "New" }, { archived: false }, { archived: true }, { pinned: true }]) {
    assert.deepEqual(await request({ kind: "conv_patch", data: { convId, ...patch } }), [gone(convId)], JSON.stringify(patch));
  }
  assert.deepEqual([...store.sessions], before);
  assert.deepEqual(store.sent, []);
  assert.deepEqual(await remove(convId), []);
  assert.deepEqual(await remove(convId), []);
  assert.deepEqual(deletedUpdates(), [gone(convId), gone(convId)]);
});

test("a delete that fails before the session is removed stays pending: devices get retriable errors, never deleted, and a restart finishes it", async () => {
  const convId = live(13);
  store.lookup = async (namespace: string) => {
    if (namespace === "presentation-index") throw new Error("index down");
  };
  const [failed] = await remove(convId);
  assert.equal(failed?.kind, "error");
  assert.equal(failed?.data.convId, convId);
  assert.equal(store.sessions.has(sessionKey(convId)), true);
  assert.equal(await life(convId), "pending");
  const { device } = await connected();
  await device.send({ kind: "message", data: { convId, messageId: uuid(131), text: "still there?" } });
  assert.deepEqual(device.drain(), [{ kind: "error", data: { code: "internal", message: "this conversation is being deleted; try again", messageId: uuid(131) } }]);
  assert.equal(await takeCursor(cursor(convId), () => assert.fail("merged")), "pending");
  const [history] = await request({ kind: "history", data: { convId } });
  assert.equal(history?.kind, "error");
  assert.equal((await listConversations("main")).conversations.some((row) => row.convId === convId), true);
  const [pendingHistory] = await request({ kind: "history", data: { convId, requestId: uuid(132) } }, true);
  assert.equal(pendingHistory?.kind, "error");
  assert.equal(pendingHistory.data.requestId, uuid(132));
  const [catalog] = await request({ kind: "conv_list", data: {} }, true);
  assert.equal(catalog?.kind, "conv_list");
  assert.ok(catalog.data.conversations.some((row) => row.convId === convId));
  assert.deepEqual(store.sent.filter((event: Event) => event.kind === "conv_update"), []);
  assert.equal((rows("deleted").get(convId) as { done?: true }).done, undefined);
  store.lookup = undefined;
  await resumeDeletes(log);
  assert.equal(await life(convId), "deleted");
  assert.equal(store.sessions.has(sessionKey(convId)), false);
  assert.deepEqual(deletedUpdates(), [gone(convId)]);
  const [erased] = await request({ kind: "history", data: { convId, requestId: uuid(133) } }, true);
  assert.equal(erased?.kind, "history");
  assert.equal(erased.data.requestId, uuid(133));
  assert.equal(erased.data.state, "erased");
  assert.deepEqual(erased.data.items, []);
});

test("a delete that fails after the session is removed stays pending until a repeated delete finishes the cleanup", async () => {
  const convId = live(14);
  await mergeCursor(cursor(convId));
  store.delete = async (namespace: string) => {
    if (namespace === "read") throw new Error("store down");
  };
  const [failed] = await remove(convId);
  store.delete = undefined;
  assert.equal(failed?.kind, "error");
  assert.equal(store.sessions.has(sessionKey(convId)), false);
  assert.equal(await life(convId), "pending");
  assert.equal(rows("read").has(convId), true);
  assert.deepEqual(await remove(convId), []);
  assert.equal(await life(convId), "deleted");
  assert.equal(rows("read").has(convId), false);
});

test("a confirmed deletion survives a restart of the plugin", async () => {
  const convId = await deletedConversation(16);
  const restarted = await import("../src/deleted.ts?restart");
  assert.equal(await restarted.life(convId), "deleted");
  assert.equal(await restarted.life(uuid(17)), "live");
  assert.equal(await restarted.admit({ convId, messageId: uuid(161), text: "x" }, async () => assert.fail("admitted")), "deleted");
});

test("the sign-in conversation fences stale sends and cursors after a delete, and only a fresh explicit sign-in reopens it", async () => {
  const convId = live(18);
  keepReopenable(convId);
  await remove(convId);
  assert.equal(await life(convId), "deleted");
  const { device } = await connected();
  await device.send({ kind: "message", data: { convId, messageId: uuid(181), text: "old send" } });
  assert.deepEqual(device.drain(), refusal(convId, uuid(181)));
  assert.equal(await takeCursor(cursor(convId), () => assert.fail("merged")), "deleted");
  await device.send({ kind: "message", data: { convId, messageId: uuid(182), text: "/login" } });
  await settle();
  assert.deepEqual(device.drain(), [{ kind: "delivered", data: { convId, messageId: uuid(182) } }]);
  assert.equal(await life(convId), "live");
  await remove(convId);
  await device.send({ kind: "message", data: { convId, messageId: uuid(182), text: "/login" } });
  assert.deepEqual(device.drain(), refusal(convId, uuid(182)));
  assert.equal(await life(convId), "deleted");
});
