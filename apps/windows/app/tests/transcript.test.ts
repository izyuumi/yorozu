import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build, type Plugin } from "vite";
import type { Item, OpenConv } from "../src/api.ts";
import { seekStep } from "../src/screens/search.ts";
import { transcript, transcriptStep, visibleItems } from "../src/screens/transcript.ts";

const entry = "virtual:transcript-render";
const stubs: Plugin = {
  name: "transcript-render",
  enforce: "pre",
  resolveId: id => id === entry || id.endsWith("/Composer") ? `\0${id}` : undefined,
  load: id => id === `\0${entry}`
    ? `import { createElement } from "react"; import { renderToStaticMarkup } from "react-dom/server"; import { Conversation } from ${JSON.stringify(new URL("../src/screens/Conversation.tsx", import.meta.url).pathname)}; export const render = props => renderToStaticMarkup(createElement(Conversation, props));`
    : id.startsWith("\0") && id.endsWith("/Composer") ? "export const Composer = () => null;" : undefined,
};
const bundle = await build({ configFile: false, logLevel: "silent", ssr: { noExternal: true }, plugins: [stubs], build: { ssr: true, write: false, minify: false, rollupOptions: { input: entry } } });
const code = (bundle as { output: { code: string }[] }).output[0].code.replaceAll("import.meta.url", JSON.stringify(import.meta.url));
const { render } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`) as { render: (props: object) => string };
const markup = (open: Partial<OpenConv>) => render({ conversation: { convId: "c1", title: "Chat", items: [], olderMore: false, typing: false, ...open }, canReact: true, transfers: [], attachmentsAvailable: false, mediaMaxBytes: 0, memory: { draft: "" }, act() {}, actions: null, status: null, navigation: null });
const count = (html: string, part: string) => html.split(part).length - 1;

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

const state = { items: 2, visible: 0, olderMore: true, typing: false, fresh: false, loading: false, stalled: false };

test("the transcript decides between rows, the empty state, loading older pages and waiting", () => {
  assert.equal(transcriptStep({ ...state, visible: 1 }), "rows");
  assert.equal(transcriptStep({ ...state, visible: 1, olderMore: false, typing: true, loading: true, stalled: true }), "rows");
  assert.equal(transcriptStep({ ...state, items: 0, olderMore: false }), "empty");
  assert.equal(transcriptStep({ ...state, items: 0, olderMore: false, fresh: true }), "empty");
  assert.equal(transcriptStep({ ...state, items: 0, olderMore: false, typing: true }), "wait");
  assert.equal(transcriptStep({ ...state, items: 0 }), "wait");
  assert.equal(transcriptStep({ ...state, olderMore: false }), "empty");
  assert.equal(transcriptStep({ ...state, olderMore: false, typing: true }), "wait");
  assert.equal(transcriptStep({ ...state, olderMore: false, fresh: true }), "wait");
  assert.equal(transcriptStep(state), "load");
  assert.equal(transcriptStep({ ...state, typing: true }), "load");
  assert.equal(transcriptStep({ ...state, fresh: true }), "wait");
  assert.equal(transcriptStep({ ...state, loading: true }), "wait");
  assert.equal(transcriptStep({ ...state, stalled: true }), "wait");
  for (const typing of [false, true]) for (const fresh of [false, true]) for (const loading of [false, true]) for (const stalled of [false, true]) for (const items of [0, 2])
    assert.notEqual(transcriptStep({ items, visible: 0, olderMore: true, typing, fresh, loading, stalled }), "empty");
});

const fill = (newest: Item[], older: (Item[] | undefined)[]) => {
  let items = newest, olderMore = true, from: string | undefined, requests = 0;
  const steps: string[] = [];
  for (;;) {
    const view = transcript(items, false);
    const step = transcriptStep({ items: items.length, visible: view.rows.length, olderMore, typing: false, fresh: false, loading: false, stalled: from === view.pageEdge });
    steps.push(step);
    if (step !== "load") return { step, steps, requests, rows: ids(view.rows) };
    from = view.pageEdge;
    requests += 1;
    const page = older.shift();
    if (page) items = [...page, ...items];
    olderMore = older.length > 0;
  }
};

test("a page of only tools items loads older pages until the user's message shows", () => {
  assert.deepEqual(fill([tools("u1"), tools("t2")], [[item("u1", "user")], [item("u0", "user")]]), { step: "rows", steps: ["load", "rows"], requests: 1, rows: ["u1"] });
  assert.deepEqual(fill([tools("t3")], [[tools("t2")], [tools("t1")], [item("u1", "user")], [item("u0", "user")]]), { step: "rows", steps: ["load", "load", "load", "rows"], requests: 3, rows: ["u1"] });
  assert.deepEqual(fill([tools("t2")], [[tools("t1")]]), { step: "empty", steps: ["load", "empty"], requests: 1, rows: [] });
});

test("a failed or stalled older page is asked for once and never shows the empty state", () => {
  assert.deepEqual(fill([tools("t2")], [undefined, [item("u1", "user")]]), { step: "wait", steps: ["load", "wait"], requests: 1, rows: [] });
  assert.deepEqual(fill([tools("t3")], [[tools("t2")], undefined, [item("u1", "user")]]), { step: "wait", steps: ["load", "load", "wait"], requests: 2, rows: [] });
  assert.match(conversation, /if \(pageTimer\.current \|\| !c\.olderMore\) return;/);
  assert.match(conversation, /pageTimer\.current = setTimeout\(finishPage, 10_000\);/);
});

test("the rendered transcript keeps Start a chat for confirmed empty history", () => {
  const page = markup({ items: [tools("u1"), tools("t2")], olderMore: true });
  assert.equal(count(page, "empty-chat"), 0);
  assert.equal(count(page, "<li"), 0);
  assert.equal(count(page, "history-control"), 1);
  const loaded = markup({ items: [item("u1", "user"), tools("u1"), tools("t2")], olderMore: true });
  assert.equal(count(loaded, "empty-chat"), 0);
  assert.equal(count(loaded, "data-message-anchor=\"u1\""), 1);
  assert.equal(count(markup({}), "empty-chat"), 1);
  assert.equal(count(markup({ items: [tools("t1")] }), "empty-chat"), 1);
  assert.equal(count(markup({ items: [tools("t1")], fresh: true }), "empty-chat"), 0);
  const typing = markup({ items: [tools("t1")], typing: true });
  assert.equal(count(typing, "empty-chat"), 0);
  assert.equal(count(typing, "typing-indicator"), 1);
});

test("Message and Conversation render no tools row", () => {
  assert.doesNotMatch(message, /tools/);
  assert.match(message, /item: VisibleItem;/);
  assert.doesNotMatch(css, /\.tools/);
  const html = markup({ items: [tools("t0"), item("u1", "user"), tools("u1"), tools("t2"), item("r1", "reset"), item("a1", "agent"), tools("t3")] });
  assert.equal(count(html, "<li"), 3);
  assert.deepEqual([...html.matchAll(/data-message-anchor="([^"]*)"/g)].map(match => match[1]), ["u1", "a1"]);
  assert.equal(count(html, "session-divider"), 1);
  assert.equal(count(html, "exec"), 0);
  assert.equal(count(html, "running"), 0);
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
  assert.equal(transcript(page, false).pageEdge, "user:u1");
  assert.equal(transcript(older, false).pageEdge, "tools:t0");
  assert.deepEqual(ids(transcript(older, false).rows), ids(transcript(page, false).rows));
  assert.equal(transcript([], false).pageEdge, undefined);
  const shared = [tools("u1"), item("a1", "agent")];
  assert.equal(shared[0].id, item("u1", "user").id);
  assert.notEqual(transcript([item("u1", "user"), ...shared], false).pageEdge, transcript(shared, false).pageEdge);
  assert.equal(seekStep({ found: false, fresh: false, olderMore: true, loading: false, items: 3, stalled: transcript([item("u1", "user"), ...shared], false).pageEdge === transcript(shared, false).pageEdge }), "load");
  assert.match(conversation, /const first = `\$\{target\.nonce\}:\$\{view\.pageEdge\}`;/);
  assert.match(conversation, /const prepended = !!old\.first && first !== old\.first && c\.items\.some\(item => itemKey\(item\) === old\.first\);/);
  assert.match(conversation, /seekStep\(\{ items: c\.items\.length, /);
  const seek = { found: false, fresh: false, olderMore: true, loading: false };
  assert.equal(seekStep({ ...seek, items: older.length, stalled: transcript(older, false).pageEdge === transcript(page, false).pageEdge }), "load");
  assert.equal(seekStep({ ...seek, items: 1, stalled: false }), "load");
});

test("the reading anchor is stored only when a visible row exists", () => {
  assert.match(conversation, /if \(!view\.rows\.length\) return;/);
  assert.match(message, /<TextMessage kind=\{item\.kind\} text=\{item\.text\} itemId=\{item\.id\}/);
});
