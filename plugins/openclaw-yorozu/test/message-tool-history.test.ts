import assert from "node:assert/strict";
import { test } from "node:test";
import "./genui-hooks.ts";
import { host } from "./genui-host.js";
import type { Event, HistoryItem, Reply } from "../src/envelope.ts";
import type { PresentationSdk } from "../src/presentation.ts";

const { handleMessage } = await import("../src/conversation.ts");
const { historyPage, listConversations, itemText } = await import("../src/history.ts");
const { yorozuPlugin } = await import("../src/channel.ts");

const sdk: PresentationSdk = { normalize: (raw) => raw, tableAlt: () => "", chartAlt: () => "" };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sessionKey = (convId: string) => `agent:main:yorozu:direct:owner:thread:${convId}`;
const reply = "The report is ready: 3 items need your review.";
const warnings: string[] = [];
const log = { info() {}, warn: (line: string) => void warnings.push(line), error() {}, debug() {} };

type SendText = (params: object) => Promise<{ messageId: string }>;
const plugin = yorozuPlugin as unknown as { base: { gateway: { startAccount(ctx: unknown): Promise<void> } }; outbound: { sendText: SendText } };
const account = { accountId: "default", agent: "main", relayUrl: "wss://relay.invalid", directPort: null, directBonjour: false };
await plugin.base.gateway.startAccount({ account, abortSignal: new AbortController().signal, cfg: {}, log, setStatus() {} });
const sendText = (convId: string, text: string) => plugin.outbound.sendText({ cfg: {}, accountId: "default", threadId: convId, text });

const agents = (items: HistoryItem[]) => items.filter((item) => item.kind === "agent");
const liveReplies = () => host.sent.filter((event: Event) => event.kind === "reply").map((event: Event) => event.data as Reply);

type Setup = { convId: string; sessionId: string; userId: string; transcript: Record<string, unknown>[] };
function setup(n: number, user: Record<string, unknown>): Setup {
  const convId = uuid(n * 100);
  const sessionId = `message-tool-${n}`;
  const userId = uuid(n * 100 + 1);
  const now = Date.now();
  const transcript: Record<string, unknown>[] = [
    { type: "message", seq: 0, id: uuid(n * 100 + 2), message: { role: "user", content: "Check the report", timestamp: now - 2000, ...user } },
    {
      type: "message", seq: 1, id: uuid(n * 100 + 3),
      message: { role: "assistant", content: [{ type: "toolCall", id: `call-${n}`, name: "message", arguments: { action: "send", message: reply } }], timestamp: now - 1000 },
    },
  ];
  host.sessions.set(sessionKey(convId), { sessionId });
  host.transcripts.set(sessionId, transcript);
  return { convId, sessionId, userId, transcript };
}
const external = (userId: string) => ({ __openclaw: { transport: { messageId: userId } } });
const toolResult = (n: number, seq: number) => ({
  type: "message", seq, id: uuid(n * 100 + 4),
  message: { role: "toolResult", toolCallId: `call-${n}`, toolName: "message", content: [{ type: "text", text: "sent" }], timestamp: Date.now() },
});

async function sendInTurn(n: number, extra: (setup: Setup) => void = () => {}) {
  const s = setup(n, external(uuid(n * 100 + 1)));
  let sent: string | undefined;
  host.sent.length = 0;
  warnings.length = 0;
  host.run = async () => {
    sent = (await sendText(s.convId, reply)).messageId;
    s.transcript.push(toolResult(n, 2));
    extra(s);
  };
  try {
    await handleMessage({ cfg: {}, accountId: "default", agent: "main", presentationSdk: sdk, log } as never, { convId: s.convId, messageId: s.userId, text: "Check the report" });
  } finally {
    host.run = undefined;
  }
  assert.ok(sent);
  return { ...s, sent };
}

test("sendText-only turn: history returns the sent text with the sendText id", async () => {
  const { convId, sent } = await sendInTurn(1);
  assert.equal(liveReplies().at(-1)?.messageId, sent);
  const items = (await historyPage({} as never, "main", { convId })).items;
  assert.deepEqual(items.map((item) => item.kind), ["user", "tools", "agent"]);
  const [agent] = agents(items);
  assert.equal(agent?.id, sent);
  assert.equal(agent && "text" in agent && agent.text, reply);
});

test("sendText-only turn: catch-up after the tools item seq still returns the reply", async () => {
  const { convId, sent } = await sendInTurn(2);
  const tools = (await historyPage({} as never, "main", { convId })).items.find((item) => item.kind === "tools");
  assert.ok(tools);
  const caughtUp = await historyPage({} as never, "main", { convId, after: tools.seq });
  assert.deepEqual(agents(caughtUp.items).map((item) => [item.id, "text" in item && item.text]), [[sent, reply]]);
  assert.ok(caughtUp.items.every((item) => item.seq > tools.seq));
  assert.equal(caughtUp.more, false);
  const latest = Math.max(...caughtUp.items.map((item) => item.seq));
  assert.deepEqual((await historyPage({} as never, "main", { convId, after: latest })).items, []);
});

test("announce sendText with no running turn: history returns the reply", async () => {
  const s = setup(3, { provenance: { kind: "inter_session" } });
  host.sent.length = 0;
  warnings.length = 0;
  const { messageId } = await sendText(s.convId, reply);
  s.transcript.push(toolResult(3, 2));
  assert.deepEqual(warnings, []);
  assert.equal(liveReplies().at(-1)?.messageId, messageId);
  const items = (await historyPage({} as never, "main", { convId: s.convId })).items;
  assert.deepEqual(agents(items).map((item) => [item.id, "text" in item && item.text]), [[messageId, reply]]);
  const tools = items.find((item) => item.kind === "tools")!;
  const caughtUp = await historyPage({} as never, "main", { convId: s.convId, after: tools.seq });
  assert.deepEqual(agents(caughtUp.items).map((item) => item.id), [messageId]);
});

test("sendText with a same-text delivery-mirror: one agent row with the live id", async () => {
  const { convId, sent } = await sendInTurn(4, ({ transcript }) => transcript.push({
    type: "message", seq: 3, id: uuid(405),
    message: { role: "assistant", content: [{ type: "text", text: reply }], model: "delivery-mirror", provider: "openclaw", timestamp: Date.now() },
  }));
  const items = agents((await historyPage({} as never, "main", { convId })).items);
  assert.deepEqual(items.map((item) => [item.id, "text" in item && item.text]), [[sent, reply]]);
});

test("sendText still delivers when the card store throws, and warns", async () => {
  host.register = "reject";
  try {
    const { sent } = await sendInTurn(5);
    assert.equal(liveReplies().at(-1)?.messageId, sent);
    assert.equal(liveReplies().at(-1)?.text, reply);
    assert.ok(warnings.some((line) => /not stored/.test(line)), `warnings: ${JSON.stringify(warnings)}`);
  } finally {
    host.register = undefined;
  }
});

function scheduled(n: number, empty = false) {
  const s = setup(n, external(uuid(n * 100 + 1)));
  s.transcript.splice(empty ? 0 : 1);
  return s;
}

test("scheduled sendText is recovered without a transcript anchor, with the notification id", async () => {
  const { convId } = scheduled(10, true);
  const previous = await historyPage({}, "main", { convId });
  assert.deepEqual(previous.items, []);
  const { messageId } = await sendText(convId, reply);
  const outbound = plugin.outbound as unknown as { afterDeliverPayload(params: object): Promise<void> };
  host.notifications.length = 0;
  await outbound.afterDeliverPayload({ target: { threadId: convId }, payload: { text: reply }, results: [{ messageId }] });
  assert.deepEqual(host.notifications.at(-1)?.slice(0, 3), [convId, messageId, reply]);
  const page = await historyPage({}, "main", { convId, after: previous.rev });
  assert.deepEqual(agents(page.items).map((item) => [item.id, "text" in item && item.text]), [[messageId, reply]]);
  assert.ok(page.rev > previous.rev);
  assert.equal(await itemText({}, "main", convId, messageId), reply);
  assert.equal((await historyPage({}, "main", { convId })).items[0]?.id, messageId);
});

test("offline catch-up is discoverable in the conversation list and future transcript cursors stay ahead", async () => {
  const { convId, transcript } = scheduled(11);
  const before = await historyPage({}, "main", { convId });
  const first = before.items.at(-1)!;
  const { messageId } = await sendText(convId, reply);
  const summary = (await listConversations("main")).conversations.find((row) => row.convId === convId)!;
  assert.ok(summary.rev > before.rev);
  const caughtUp = await historyPage({}, "main", { convId, after: first.seq });
  const recovered = caughtUp.items.find((item) => item.id === messageId)!;
  assert.ok(recovered && recovered.seq > first.seq);
  assert.equal(caughtUp.rev, summary.rev);
  transcript.push({ type: "message", seq: 1, id: uuid(1199), message: { role: "assistant", content: "Next transcript reply", timestamp: Date.now() } });
  const next = await historyPage({}, "main", { convId, after: recovered.seq });
  assert.deepEqual(next.items.map((item) => item.id), [uuid(1199)]);
  assert.ok(next.items[0]!.seq > recovered.seq);
  const again = await historyPage({}, "main", { convId });
  assert.equal(again.items.find((item) => item.id === messageId)?.seq, recovered.seq);
  assert.equal(again.items.find((item) => item.id === first.id)?.seq, first.seq);
});

test("late automation mirror deduplicates without moving the recovered cursor", async () => {
  const { convId, transcript } = scheduled(12);
  const { messageId } = await sendText(convId, reply);
  const initial = agents((await historyPage({}, "main", { convId })).items)[0]!;
  transcript.push({ type: "message", seq: 1, id: uuid(1299), message: {
    role: "assistant", model: "automation-result", content: reply, timestamp: initial.ts,
  } });
  const page = await historyPage({}, "main", { convId });
  assert.deepEqual(agents(page.items).map((item) => [item.id, item.seq]), [[messageId, initial.seq]]);
  assert.deepEqual((await historyPage({}, "main", { convId, after: initial.seq })).items, []);
});

test("identical scheduled replies stay distinct and page in both directions", async () => {
  const { convId } = scheduled(13, true);
  const ids: string[] = [];
  for (let i = 0; i < 65; i++) ids.push((await sendText(convId, reply)).messageId);
  const latest = await historyPage({}, "main", { convId });
  assert.equal(latest.items.length, 60);
  assert.equal(latest.more, true);
  const older = await historyPage({}, "main", { convId, before: latest.items[0]!.seq });
  assert.equal(older.more, false);
  assert.deepEqual([...older.items, ...latest.items].map((item) => item.id), ids);
  const first = await historyPage({}, "main", { convId, after: 0 });
  assert.equal(first.items.length, 60);
  assert.equal(first.more, true);
  const rest = await historyPage({}, "main", { convId, after: first.items.at(-1)!.seq });
  assert.equal(rest.more, false);
  assert.deepEqual([...first.items, ...rest.items].map((item) => item.id), ids);
  assert.equal(new Set([...first.items, ...rest.items].map((item) => item.seq)).size, 65);
  assert.equal(await itemText({}, "main", convId, ids[0]!), reply);
});

test("simultaneous pages reserve a single durable slot per delivery", async () => {
  const { convId, sessionId } = scheduled(14, true);
  const { messageId } = await sendText(convId, reply);
  const pages = await Promise.all([historyPage({}, "main", { convId }), historyPage({}, "main", { convId })]);
  assert.deepEqual(pages[0], pages[1]);
  const cursor = host.stores.get("history-cursors")?.get(convId);
  assert.equal(cursor?.sessionId, sessionId);
  assert.equal(cursor?.slots.length, 1);
  assert.equal(cursor?.slots[0]?.id, messageId);
  assert.equal(cursor?.slots[0]?.seq, pages[0]!.items[0]!.seq);
});

test("old-session deliveries cannot leak into a replacement session", async () => {
  const { convId, sessionId } = scheduled(15, true);
  await sendText(convId, reply);
  assert.equal((await historyPage({}, "main", { convId })).items.length, 1);
  host.sessions.set(sessionKey(convId), { sessionId: sessionId + "-new" });
  host.transcripts.set(sessionId + "-new", []);
  assert.deepEqual((await historyPage({}, "main", { convId })).items, []);
});
