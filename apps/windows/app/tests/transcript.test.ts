import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build, type Plugin } from "vite";
import type { Item, OpenConv } from "../src/api.ts";
import type { ConversationMemory } from "../src/screens/Conversation.tsx";
import { seekStep } from "../src/screens/search.ts";
import { historyControls, pageFlight, transcript, visibleItems } from "../src/screens/transcript.ts";

const entry = "virtual:transcript-render";
const hooksModule = "virtual:transcript-hooks";
const stubs: Plugin = {
  name: "transcript-render",
  enforce: "pre",
  resolveId: (id, importer) => {
    if (id === "react" && importer?.endsWith("/Conversation.tsx")) return `\0${hooksModule}`;
    return id === entry || id === hooksModule || id.endsWith("/Composer") ? `\0${id}` : undefined;
  },
  load: id => id === `\0${entry}`
    ? `
      import { Children, createElement, isValidElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { Conversation } from ${JSON.stringify(new URL("../src/screens/Conversation.tsx", import.meta.url).pathname)};
      import { I18nProvider } from ${JSON.stringify(new URL("../src/i18n/index.ts", import.meta.url).pathname)};
      import { setHooks } from ${JSON.stringify(hooksModule)};
      export const render = (props, table) => renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", table }, createElement(Conversation, props))
      );
      function find(node, label) {
        if (!isValidElement(node)) return;
        if (node.props["aria-label"] === label) return node.props;
        for (const child of Children.toArray(node.props.children)) {
          const found = find(child, label);
          if (found) return found;
        }
      }
      export function renderViewport(props, hooks) {
        let tree;
        setHooks(hooks);
        try {
          renderToStaticMarkup(createElement(() => (tree = Conversation(props))));
        } finally {
          setHooks(undefined);
        }
        return { viewport: find(tree, "Message history"), jump: find(tree, "Jump to Latest") };
      }
    `
    : id === `\0${hooksModule}` ? `
      import * as React from "react";
      let hooks;
      export const setHooks = value => { hooks = value; };
      export const useEffect = (...args) => (hooks ?? React).useEffect(...args);
      export const useLayoutEffect = (...args) => (hooks ?? React).useLayoutEffect(...args);
      export const useRef = (...args) => (hooks ?? React).useRef(...args);
      export const useState = (...args) => (hooks ?? React).useState(...args);
    ` : id.startsWith("\0") && id.endsWith("/Composer") ? "export const Composer = () => null;" : undefined,
};
const bundle = await build({ configFile: false, logLevel: "silent", ssr: { noExternal: true }, plugins: [stubs], build: { ssr: true, write: false, minify: false, rollupOptions: { input: entry } } });
const code = (bundle as { output: { code: string }[] }).output[0].code.replaceAll("import.meta.url", JSON.stringify(import.meta.url));
type ViewportRender = {
  viewport: { ref: { current: unknown }; onScroll: (event: { currentTarget: unknown }) => void };
  jump?: { onClick: () => void };
};
const { render, renderViewport } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`) as {
  render: (props: object, table?: { en: Record<string, string> }) => string;
  renderViewport: (props: object, hooks: object) => ViewportRender;
};
const propsFor = (open: Partial<OpenConv>, memory: ConversationMemory = { draft: "" }) => ({ conversation: { convId: "c1", title: "Chat", items: [], olderMore: false, typing: false, ...open }, canReact: true, transfers: [], attachmentsAvailable: false, mediaMaxBytes: 0, memory, act() {}, actions: null, status: null, navigation: null });
const markup = (open: Partial<OpenConv>) => render(propsFor(open));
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

function viewportFixture(items: Item[], memory: ConversationMemory = { draft: "" }, height = 900) {
  const slots: unknown[] = [];
  let index = 0;
  let layout: (() => void)[] = [];
  let top = 0;
  const node = {
    scrollHeight: height, clientHeight: 400,
    get scrollTop() { return top; },
    set scrollTop(value) { top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); },
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0 }),
    focus: test.mock.fn(),
  };
  const hooks = {
    useEffect() {},
    useLayoutEffect(run: () => void, deps: unknown[]) {
      const slot = index++;
      const old = slots[slot] as unknown[] | undefined;
      if (!old || deps.some((value, i) => !Object.is(value, old[i]))) layout.push(run);
      slots[slot] = deps;
    },
    useRef(value: unknown) { return slots[index++] ??= { current: value }; },
    useState(initial: unknown) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = typeof initial === "function" ? initial() : initial;
      return [slots[slot], (value: unknown) => { slots[slot] = value; }];
    },
  };
  const render = () => {
    index = 0;
    const result = renderViewport(propsFor({ items }, memory), hooks);
    result.viewport.ref.current = node;
    return result;
  };
  const update = () => {
    const result = render();
    if (!layout.length) return result;
    const pending = layout;
    layout = [];
    for (const run of pending) run();
    return render();
  };
  return {
    node, memory, update,
    scrollTo(distance: number) {
      node.scrollTop = node.scrollHeight - node.clientHeight - distance;
      update().viewport.onScroll({ currentTarget: node });
      return update();
    },
    append() {
      node.scrollHeight += 100;
      items = [...items, item("new-reply", "agent")];
      return update();
    },
  };
}

for (const [distance, follows] of [[47, true], [48, true], [48.5, false], [80, false], [139, false], [140, false]] as const) {
  test(`scroll at ${distance}px keeps Jump to Latest and reply following in sync`, () => {
    const fixture = viewportFixture([item("a1", "agent")]);
    fixture.update();
    const { jump } = fixture.scrollTo(distance);
    assert.deepEqual([fixture.memory.scroll?.follows, !!jump], [follows, !follows]);
    const before = fixture.node.scrollTop;
    assert.equal(!!fixture.append().jump, !follows);
    assert.equal(fixture.node.scrollTop, before + (follows ? distance + 100 : 0));
  });

  test(`restoring at ${distance}px updates saved follow state and Jump to Latest before scroll`, () => {
    const top = 500 - distance;
    const memory = { draft: "draft", scroll: { top, follows: false, offset: 0 } };
    const fixture = viewportFixture([item("a1", "agent")], memory);
    assert.deepEqual([!!fixture.update().jump, memory.scroll.follows], [!follows, follows]);
    assert.equal(fixture.node.scrollTop, top);
    assert.equal(memory.draft, "draft");
  });
}

test("Jump to Latest scrolls to the end, focuses history, and resumes following", () => {
  const fixture = viewportFixture([item("a1", "agent")]);
  fixture.update();
  const { jump } = fixture.scrollTo(80);
  assert.ok(jump);
  jump.onClick();
  assert.equal(fixture.node.scrollTop, 500);
  assert.deepEqual(fixture.node.focus.mock.calls.map(call => call.arguments), [[{ preventScroll: true }]]);
  const { viewport } = fixture.update();
  viewport.onScroll({ currentTarget: fixture.node });
  assert.equal(fixture.update().jump, undefined);
  assert.equal(fixture.append().jump, undefined);
  assert.equal(fixture.node.scrollTop, 600);
});

test("empty and short transcripts hide Jump to Latest", () => {
  for (const items of [[], [item("a1", "agent")]]) {
    const fixture = viewportFixture(items, { draft: "" }, 400);
    assert.equal(fixture.update().jump, undefined);
    assert.equal(fixture.scrollTo(0).jump, undefined);
    assert.equal(fixture.memory.scroll?.follows, items.length ? true : undefined);
  }
});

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

const state = { visible: 0, olderMore: false, fresh: false, typing: false };

test("an uncached existing chat never shows Start a chat before the host answers, online or offline", () => {
  assert.deepEqual(historyControls({ ...state, fresh: true }), { older: true, empty: false });
  assert.deepEqual(historyControls({ ...state, fresh: true, typing: true }), { older: true, empty: false });
  for (const visible of [0, 2]) for (const olderMore of [false, true]) for (const typing of [false, true])
    assert.equal(historyControls({ visible, olderMore, fresh: true, typing }).empty, false);
  assert.deepEqual(historyControls({ ...state, visible: 2, fresh: true }), { older: false, empty: false });
});

test("a new chat shows Start a chat once the host has confirmed empty history", () => {
  assert.deepEqual(historyControls(state), { older: false, empty: true });
  assert.deepEqual(historyControls({ ...state, typing: true }), { older: false, empty: false });
  assert.deepEqual(historyControls({ ...state, visible: 1 }), { older: false, empty: false });
  for (const visible of [0, 2]) for (const olderMore of [false, true]) for (const fresh of [false, true]) for (const typing of [false, true])
    assert.equal(historyControls({ visible, olderMore, fresh, typing }).empty, !visible && !olderMore && !fresh && !typing);
});

test("a page of only tools items with older pages shows Load earlier messages, not the empty state", () => {
  const view = transcript([tools("u1"), tools("t2")], false);
  assert.deepEqual(historyControls({ ...state, visible: view.rows.length, olderMore: true }), { older: true, empty: false });
  assert.deepEqual(historyControls({ ...state, visible: view.rows.length, olderMore: true, typing: true }), { older: true, empty: false });
  assert.deepEqual(historyControls({ ...state, visible: 2, olderMore: true }), { older: true, empty: false });
  assert.deepEqual(historyControls({ ...state, visible: view.rows.length }), { older: false, empty: true });
});

test("Load earlier messages cannot stay disabled: a lost answer, a cleanup and a replayed setup all release it", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let released = 0;
  const page = pageFlight(() => { released += 1; });
  assert.equal(page.active(), false);
  assert.equal(page.start(), true);
  assert.equal(page.start(), false);
  assert.equal(page.active(), true);
  context.mock.timers.tick(9_999);
  assert.equal(page.active(), true);
  context.mock.timers.tick(1);
  assert.equal(page.active(), false);
  assert.equal(released, 1);
  assert.equal(page.start(), true);
  page.finish();
  assert.equal(page.active(), false);
  assert.equal(released, 2);
  assert.equal(page.start(), true);
  context.mock.timers.tick(10_000);
  assert.equal(page.active(), false);
  assert.equal(released, 3);
  page.finish();
  assert.equal(page.start(), true);
  page.finish();
  assert.match(conversation, /useEffect\(\(\) => page\.finish, \[\]\);/);
  assert.match(conversation, /if \(!history\.older \|\| !page\.start\(\)\) return;/);
  assert.equal(historyControls({ ...state, visible: 0, fresh: true }).older, true);
  assert.match(conversation, /\.catch\(error => \{ page\.finish\(\); throw error; \}\)/);
  assert.doesNotMatch(conversation, /pageTimer|fillFrom|transcriptStep/);
  assert.equal(count(conversation, "loadEarlier()"), 2);
});

test("the rendered transcript shows Start a chat only for confirmed empty history", () => {
  const cold = markup({ fresh: true });
  assert.equal(count(cold, "empty-chat"), 0);
  assert.equal(count(cold, "history-control"), 1);
  assert.equal(count(cold, "disabled"), 0);
  const page = markup({ items: [tools("u1"), tools("t2")], olderMore: true });
  assert.equal(count(page, "empty-chat"), 0);
  assert.equal(count(page, "<li"), 0);
  assert.equal(count(page, "history-control"), 1);
  assert.equal(count(page, "disabled"), 0);
  const loaded = markup({ items: [item("u1", "user"), tools("u1"), tools("t2")], olderMore: true });
  assert.equal(count(loaded, "empty-chat"), 0);
  assert.equal(count(loaded, "data-message-anchor=\"u1\""), 1);
  const retry = markup({ retry: true });
  assert.equal(count(retry, "history-control"), 1);
  assert.equal(count(retry, "empty-chat"), 0);
  assert.equal(count(markup({}), "empty-chat"), 1);
  assert.equal(count(markup({}), "history-control"), 0);
  assert.equal(count(markup({ items: [tools("t1")] }), "empty-chat"), 1);
  assert.equal(count(markup({ items: [tools("t1")], fresh: true }), "empty-chat"), 0);
  const typing = markup({ items: [tools("t1")], typing: true });
  assert.equal(count(typing, "empty-chat"), 0);
  assert.equal(count(typing, "typing-indicator"), 1);
});

test("Load earlier messages appears beside shown rows when the newest page can be retried", () => {
  const items = [item("u1", "user"), item("a1", "agent")];
  assert.equal(count(markup({ items }), "history-control"), 0);
  assert.equal(count(markup({ items, retry: true }), "history-control"), 1);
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

test("the outgoing delivery mark shows localized queued text alongside its accessible label", () => {
  const act = test.mock.fn();
  const renderMark = (state: "queued" | "sent", table?: { en: Record<string, string> }) =>
    render({ ...propsFor({ items: [item("u1", "user", { mark: { state } })] }), act }, table);
  assert.match(renderMark("queued"), /<div class="mark"><span aria-label="Queued">Queued<\/span><\/div>/);
  assert.match(renderMark("sent"), /<div class="mark"><span aria-label="Sent">✓<\/span><\/div>/);
  assert.match(renderMark("queued", { en: { Queued: "Waiting to send" } }), /<div class="mark"><span aria-label="Waiting to send">Waiting to send<\/span><\/div>/);
  assert.equal(act.mock.callCount(), 0);
});

test("normal delivery marks keep their content and accessibility labels", () => {
  for (const [state, label, content] of [["sent", "Sent", "✓"], ["delivered", "Delivered", "✓✓"], ["read", "Read", "Read"]] as const) {
    const html = markup({ items: [item("u1", "user", { mark: { state } })] });
    assert.ok(html.includes(`<div class="mark"><span aria-label="${label}">${content}</span></div>`));
  }
  const html = markup({ items: [item("u1", "user"), item("a1", "agent"), item("r1", "reset"), item("error:u1", "error", { failure: failure("u1") })] });
  assert.doesNotMatch(html, /class="mark"|Queued/);
});

test("failed delivery and queued attachments keep their own status and controls", () => {
  const failed = markup({ items: [item("u1", "user", { mark: { state: "failed", reason: "Offline" } })] });
  assert.match(failed, /<div class="mark"><span>Not delivered: Offline<\/span> <button>Retry<\/button><\/div>/);

  const attachment = { id: "file1", name: "note.txt", mime: "text/plain", size: 512 };
  const transfer = { ...attachment, attachmentId: attachment.id, direction: "upload", status: { state: "queued" }, doneChunks: 0, totalChunks: 1, progress: 0 };
  const html = render({ ...propsFor({ items: [item("u1", "user", { attachments: [attachment] })] }), transfers: [transfer], attachmentsAvailable: true });
  assert.match(html, /class="attachment-file-main" disabled="" aria-label="note.txt, 512 B · Queued"/);
  assert.match(html, /class="attachment-file-detail">512 B · Queued<\/span>/);
  assert.match(html, /role="progressbar" aria-valuenow="0"/);
  assert.match(html, /<button[^>]*>Save As…<\/button>/);
  assert.doesNotMatch(html, /class="mark"/);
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
