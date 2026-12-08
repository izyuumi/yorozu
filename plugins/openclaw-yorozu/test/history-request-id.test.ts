import assert from "node:assert/strict";
import { test } from "node:test";
import "./genui-hooks.ts";
import { host as gateway } from "./genui-host.js";
import { hello, host, peer } from "./hub-host.ts";
import type { Event } from "../src/envelope.ts";

const { answerRequest } = await import("../src/history.ts");
const { encodeEvent, HISTORY_REPAIR, HISTORY_REQUEST_ID, LIMITS, parseEvent, PEER_INFO, rejection } = await import("../src/envelope.ts");

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const requestId = Buffer.alloc(16, 7).toString("base64url");
const conv = uuid(9120);
const unknown = uuid(9121);
const broken = uuid(9122);
const sessionKey = (convId: string) => `agent:main:yorozu:direct:owner:thread:${convId}`;
const TS = 1_700_000_000_000;
const texts = ["one", "two", "three", "four"];

gateway.sessions.set(sessionKey(conv), { sessionId: "request-id" });
gateway.transcripts.set("request-id", texts.map((text, n) => n % 2 === 0
  ? { type: "message", id: `user-${n}`, message: { role: "user", content: text, timestamp: TS + n * 1000, __openclaw: { transport: { messageId: uuid(n + 1) } } } }
  : { type: "message", id: uuid(n + 1), message: { role: "assistant", content: text, timestamp: TS + n * 1000 } }));
gateway.sessions.set(sessionKey(broken), { sessionId: "request-id-broken" });
gateway.transcripts.set("request-id-broken", { get length(): number { throw new Error("transcript unreadable"); } });

const item = (n: number) => `{"kind":"${n % 2 === 0 ? "user" : "agent"}","id":"${uuid(n + 1)}","seq":${n},"ts":${TS + n * 1000},"text":"${texts[n]}"}`;
const page = (convId: string, items: number[], rev: number, cursor = "") =>
  `{"kind":"history","data":{"convId":"${convId}","items":[${items.map(item).join(",")}],"more":false,"rev":${rev}${cursor}}}`;
const error = (code: string, message: string, convId?: string) =>
  `{"kind":"error","data":{"code":"${code}","message":${JSON.stringify(message)}${convId ? `,"convId":"${convId}"` : ""}}}`;
const refused = `"history" was refused: it breaks the protocol's limits (${LIMITS})`;
const tagged = (frame: string) => frame.replace(/\}\}$/, `,"requestId":"${requestId}"}}`);

const before = {
  newest: page(conv, [0, 1, 2, 3], 4),
  before: page(conv, [0, 1], 4, `,"before":2`),
  after: page(conv, [2, 3], 4, `,"after":1`),
  unknown: page(unknown, [], 0),
  internal: error("internal", "Error: transcript unreadable", broken),
  invalid: error("bad_request", refused, conv),
  unsupported: error("unsupported", 'a device cannot send "history"'),
};

async function session(answers = true) {
  let requests = 0;
  const h = host(answers ? {
    dispatch: async ({ event, reply }) => {
      requests++;
      const answer = await answerRequest({} as never, "main", event);
      if (answer) reply([answer]);
      return true;
    },
  } : {});
  const device = await h.connect();
  await device.send(hello);
  assert.deepEqual(device.sent, []);
  const ask = async (data: object) => {
    await device.send({ kind: "history", data } as Event);
    return device.plaintext();
  };
  return { ask, requests: () => requests };
}

test("the host lists history-request-id for native peers", () => {
  assert.equal(HISTORY_REQUEST_ID, "history-request-id");
  assert.ok(PEER_INFO.capabilities.includes(HISTORY_REQUEST_ID));
  assert.ok(PEER_INFO.capabilities.includes(HISTORY_REPAIR));
});

test("a history request without requestId is answered byte-for-byte as before", async () => {
  const { ask } = await session();
  assert.deepEqual(await ask({ convId: conv }), [before.newest]);
  assert.deepEqual(await ask({ convId: conv, before: 2 }), [before.before]);
  assert.deepEqual(await ask({ convId: conv, after: 1 }), [before.after]);
  assert.deepEqual(await ask({ convId: unknown }), [before.unknown]);
  assert.deepEqual(await ask({ convId: broken }), [before.internal]);
  assert.deepEqual(await ask({ convId: conv, before: "2" }), [before.invalid]);
  assert.deepEqual(await (await session(false)).ask({ convId: conv }), [before.unsupported]);
  for (const frame of Object.values(before)) assert.doesNotMatch(frame, /requestId/);
});

test("a page echoes the request's id: newest, before, after and an unknown conversation's empty page", async () => {
  const { ask } = await session();
  assert.deepEqual(await ask({ convId: conv, requestId }), [tagged(before.newest)]);
  assert.deepEqual(await ask({ convId: conv, before: 2, requestId }), [tagged(before.before)]);
  assert.deepEqual(await ask({ convId: conv, after: 1, requestId }), [tagged(before.after)]);
  assert.deepEqual(await ask({ convId: unknown, requestId }), [tagged(before.unknown)]);
  assert.deepEqual(await ask({ convId: conv }), [before.newest], "the id of an earlier request is not kept");
});

test("the error answering a history request echoes its id: internal, bad_request and unsupported", async () => {
  const { ask, requests } = await session();
  assert.deepEqual(await ask({ convId: broken, requestId }), [tagged(before.internal)]);
  assert.equal(requests(), 1);
  assert.deepEqual(await ask({ convId: conv, before: "2", requestId }), [tagged(before.invalid)]);
  assert.deepEqual(await ask({ convId: "not-an-id", requestId }), [tagged(error("bad_request", refused))]);
  assert.equal(requests(), 1, "a refused request gets no page");
  assert.deepEqual(await (await session(false)).ask({ convId: conv, requestId }), [tagged(before.unsupported)]);
});

for (const capabilities of [[], [HISTORY_REQUEST_ID]]) {
  for (const [outcome, convId, legacy] of [["page", conv, before.newest], ["internal", broken, before.internal], ["unsupported", conv, before.unsupported]] as const) {
    for (const [id, repair] of [[requestId, false], [undefined, false], [requestId, true]] as const) {
      test(`a ${repair ? "repair" : id ? "tagged" : "untagged"} history request answered after its session was replaced: ${outcome}, replacement lists ${JSON.stringify(capabilities)}`, async () => {
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const listPending = Promise.withResolvers<void>();
        const finishList = Promise.withResolvers<void>();
        const list: Event = { kind: "conv_list", data: { conversations: [{ convId, updatedAt: TS, rev: 4 }] } };
        const h = host({ dispatch: async ({ event, reply }) => {
          if (event.kind === "conv_list") {
            listPending.resolve();
            await finishList.promise;
            reply([list]);
            return true;
          }
          entered.resolve();
          await resume.promise;
          if (outcome === "unsupported") return false;
          const answer = await answerRequest({} as never, "main", event);
          if (answer) reply([answer]);
          return true;
        } });
        const a = await h.connect();
        await a.send({ kind: "peer_info", data: { ...peer, capabilities: [HISTORY_REQUEST_ID, ...(repair ? [HISTORY_REPAIR] : [])] } });
        const handling = a.send({ kind: "history", data: { convId, ...(id ? { requestId: id } : {}) } });
        await entered.promise;
        const b = await h.connect();
        await b.send({ kind: "peer_info", data: { ...peer, capabilities } });
        const listing = b.send({ kind: "conv_list", data: {} });
        await listPending.promise;
        resume.resolve();
        await handling;
        finishList.resolve();
        await listing;
        assert.deepEqual(a.sent, [], "the replaced session receives nothing");
        const expected = repair || (id && outcome !== "page") ? [] : [legacy];
        assert.deepEqual(b.plaintext(), [...expected, JSON.stringify(list)]);
      });
    }
  }
}

test("an invalid requestId is refused without an echo and without a page", async () => {
  const { ask, requests } = await session();
  for (const bad of [requestId.slice(1), `${requestId}A`, `${requestId.slice(1)}+`, `${requestId.slice(1)}=`, "", 5, null, [requestId]]) {
    assert.deepEqual(await ask({ convId: conv, requestId: bad }), [before.invalid], JSON.stringify(bad));
    assert.deepEqual(await ask({ convId: "not-an-id", requestId: bad }), [error("bad_request", refused)], JSON.stringify(bad));
  }
  assert.equal(requests(), 0);
});

test("only a history request's id reaches a rejection", () => {
  const parse = (kind: string, data: object) => parseEvent(encodeEvent({ kind, data } as never));
  assert.deepEqual(parse("history", { convId: conv, after: 1.5, requestId }), { kind: "invalid", name: "history", convId: conv, requestId });
  const patch = parse("conv_patch", { convId: conv, title: 5, requestId });
  assert.deepEqual(patch, { kind: "invalid", name: "conv_patch", convId: conv });
  assert.deepEqual(rejection(patch as never), { code: "bad_request", message: refused.replace("history", "conv_patch"), convId: conv });
  assert.deepEqual(parse("history", { convId: conv, requestId }), { kind: "history", data: { convId: conv, requestId } });
});
