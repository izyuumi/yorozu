import assert from "node:assert/strict";
import { after, test } from "node:test";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import type { Snapshot } from "../src/api.ts";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, matchMedia: window.matchMedia.bind(window), IS_REACT_ACT_ENVIRONMENT: true });
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(async () => {
  await vite.close();
  await window.happyDOM.close();
});
const { App } = await vite.ssrLoadModule("/src/App.tsx");
const { I18nProvider } = await vite.ssrLoadModule("/src/i18n/index.ts");
const first = { convId: "11111111-1111-4111-8111-111111111111", title: "First chat", items: [], olderMore: false, typing: false };
const reply = { ...first, convId: "22222222-2222-4222-8222-222222222222", title: "Reply chat" };

for (const [cover, initial] of [
  ["Connection", first], ["Connection", reply], ["Automations", first], ["Show chats", first],
] as const) {
  test(`a notification reveals its conversation from ${cover} over ${initial.title}`, async t => {
    let open: Snapshot["open"] = initial;
    const selections: unknown[] = [];
    mockIPC((name, args) => {
      if (name === "snapshot") return {
        pairing: { state: "paired" }, list: [first, reply], open, crons: { jobs: [], error: null },
        status: null, notice: null, version: "test", build: "test", attachmentsAvailable: false,
      } satisfies Snapshot;
      if (name === "open_conversation") {
        selections.push(args);
        open = null;
      }
    }, { shouldMockEvents: true });

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    t.after(async () => {
      await act(() => root.unmount());
      container.remove();
      clearMocks();
    });
    await act(() => root.render(createElement(I18nProvider, { locale: "en" }, createElement(App))));
    const button = [...container.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") || b.textContent) === cover);
    assert.ok(button);
    await act(() => button.click());
    const refresh = () => act(() => emit("changed", { scope: "chat" }));
    await refresh();
    assert.ok(container.querySelector(cover === "Automations" ? "#crons-title" : "dialog[open]"));

    open = reply;
    if (cover === "Automations") await refresh();
    await act(() => emit("notification-open"));
    if (cover !== "Automations") await refresh();
    assert.equal(container.querySelector(".chat-heading h1")?.textContent, reply.title);
    assert.ok(!container.querySelector("dialog[open]"), "a dialog still covers the chat");
    assert.deepEqual(selections, cover === "Automations" ? [{ convId: null }] : []);
  });
}
