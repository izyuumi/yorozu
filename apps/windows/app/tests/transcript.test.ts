import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Item } from "../src/api.ts";
import { seekStep } from "../src/screens/search.ts";
import { transcript, visibleItems } from "../src/screens/transcript.ts";

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const api = read("api.ts");
const message = read("components/Message.tsx");
const conversation = read("screens/Conversation.tsx");
const css = read("components/chat.css");

const item = (id: string, kind: Item["kind"], more: Partial<Item> = {}): Item => ({ id, kind, text: kind === "tools" ? "" : id, tools: [], mark: null, runFailed: false, ...more });
const tools = (id: string) => item(id, "tools", { tools: [{ callId: `${id}-call`, name: "exec", status: "running" }] });
const failure = (originalMessageId: string) => ({ originalMessageId, errorCode: "run_failed", resent: false, offersResend: true, canResend: true });
const ids = (items: Item[]) => items.map(i => i.id);

test("tools items stay in the snapshot types and in the data handed to the transcript", () => {
  assert.match(api, /export type Item = \{ id: string; kind: "user" \| "agent" \| "tools" \| "reset" \| "error"; text: string; tools: \{callId:string;name:string;status:string\}\[\];/);
  assert.match(api, /export type OpenConv = \{[^}]*items: Item\[\];/);
  assert.match(conversation, /const view = transcript\(c\.items, c\.typing\);/);
  const items = [item("u1", "user"), tools("t1"), item("a1", "agent")];
  const before = structuredClone(items);
  visibleItems(items);
  transcript(items, true);
  assert.deepEqual(items, before);
  assert.equal(items[1].tools[0].name, "exec");
});

test("the visible projection has no tools item, wherever it sits", () => {
  assert.deepEqual(ids(visibleItems([item("u1", "user"), tools("t1"), item("a1", "agent")])), ["u1", "a1"]);
  assert.deepEqual(ids(visibleItems([tools("t0"), item("u1", "user"), item("a1", "agent")])), ["u1", "a1"]);
  assert.deepEqual(ids(visibleItems([item("u1", "user"), item("a1", "agent"), tools("t9")])), ["u1", "a1"]);
  assert.deepEqual(ids(visibleItems([item("u1", "user"), tools("t1"), tools("t2"), item("a1", "agent"), tools("t3"), item("a2", "agent")])), ["u1", "a1", "a2"]);
  assert.deepEqual(visibleItems([tools("t1"), tools("t2")]), []);
  assert.deepEqual(visibleItems([]), []);
  const all = [item("u1", "user"), tools("t1"), item("r1", "reset"), item("e1", "error"), item("a1", "agent")];
  assert.equal(transcript(all, false).rows.some(row => (row.kind as string) === "tools"), false);
});

test("a chat of only tools items is empty, and the typing indicator replaces the empty state", () => {
  assert.equal(transcript([], false).empty, true);
  assert.equal(transcript([tools("t1"), tools("t2")], false).empty, true);
  assert.equal(transcript([tools("t1")], true).empty, false);
  assert.equal(transcript([item("u1", "user"), tools("t1")], false).empty, false);
  assert.match(conversation, /\{view\.empty && <div className="empty-chat">/);
  assert.match(conversation, /\{c\.typing && <p className="typing-indicator" role="status">/);
});

test("Message and Conversation render no tools row", () => {
  assert.doesNotMatch(message, /tools/);
  assert.match(message, /item: VisibleItem;/);
  assert.doesNotMatch(css, /\.tools/);
  assert.match(conversation, /<ol aria-label=\{t\("Messages"\)\}>\{view\.rows\.map\(item => <Message /);
  assert.doesNotMatch(conversation, /c\.items\.(map|at|filter)|\[\.\.\.c\.items\]|c\.items\.length === 0|c\.items\[0\]/);
});

test("actionable rows still render: failed turn, presentation card, delivery retry, session divider", () => {
  assert.match(message, /if \(item\.kind === "error"\) return <FailedTurnRow item=\{item\} convId=\{convId\} act=\{act\} \/>;/);
  assert.match(message, /\{item\.presentation && <Card card=\{item\.presentation\} \/>\}/);
  assert.match(message, /command\("retry_message", \{ convId, messageId: item\.id \}\)/);
  assert.match(message, /if \(item\.kind === "reset"\) return <li className="session-divider">/);
  const rows = transcript([item("u1", "user"), tools("t1"), item("error:u1", "error", { failure: failure("u1") }), item("r1", "reset"), item("a1", "agent", { presentation: {} as Item["presentation"] })], false).rows;
  assert.deepEqual(rows.map(row => row.kind), ["user", "error", "reset", "agent"]);
  assert.ok(rows[3].presentation);
});

test("scroll-follow tracks the last visible row, not a trailing tools item", () => {
  const before = [item("u1", "user"), item("a1", "agent")];
  assert.equal(transcript(before, false).last, "a1");
  assert.equal(transcript([...before, tools("t1")], true).last, "a1");
  assert.equal(transcript([...before, tools("t1"), item("a2", "agent")], false).last, "a2");
  assert.equal(transcript([tools("t1")], true).last, undefined);
  assert.match(conversation, /const first = view\.pageEdge, last = view\.last;/);
});

test("the latest-reply marker skips tools items and waits for typing to end", () => {
  const items = [item("u1", "user"), item("a1", "agent"), tools("t1"), item("a2", "agent"), tools("t2")];
  assert.equal(transcript(items, false).latestAgent?.id, "a2");
  assert.equal(transcript(items, true).latestAgent, undefined);
  assert.equal(transcript([tools("t1")], false).latestAgent, undefined);
  assert.match(conversation, /latest=\{item === view\.latestAgent\}/);
});

test("failed-turn targets are found across hidden tools items", () => {
  const view = transcript([item("u1", "user"), tools("t1"), item("error:u1", "error", { failure: failure("u1") }), item("u2", "user"), tools("t2")], false);
  assert.deepEqual([...view.errorTargets], ["u1"]);
  assert.match(conversation, /hasErrorRow=\{item\.kind === "user" && view\.errorTargets\.has\(item\.id\)\}/);
});

test("paging and search seek follow the stored page edge, so a page of only tools items still counts as progress", () => {
  const page = [item("u1", "user"), item("a1", "agent")];
  const older = [tools("t0"), ...page];
  assert.equal(transcript(page, false).pageEdge, "u1");
  assert.equal(transcript(older, false).pageEdge, "t0");
  assert.deepEqual(ids(transcript(older, false).rows), ids(transcript(page, false).rows));
  assert.equal(transcript([], false).pageEdge, undefined);
  assert.match(conversation, /const first = `\$\{target\.nonce\}:\$\{view\.pageEdge\}`;/);
  assert.match(conversation, /seekStep\(\{ items: c\.items\.length, /);
  const seek = { found: false, fresh: false, olderMore: true, loading: false };
  assert.equal(seekStep({ ...seek, items: older.length, stalled: transcript(older, false).pageEdge === transcript(page, false).pageEdge }), "load");
  assert.equal(seekStep({ ...seek, items: 1, stalled: false }), "load");
});

test("the reading anchor is stored only when a visible row exists", () => {
  assert.match(conversation, /if \(!view\.rows\.length\) return;/);
  assert.match(message, /<TextMessage kind=\{item\.kind\} text=\{item\.text\} itemId=\{item\.id\}/);
});
