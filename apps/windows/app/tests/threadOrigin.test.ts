import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import type { Item } from "../src/api.ts";

test("the first sending device labels the thread, not its individual messages", async t => {
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true } });
  const container = document.createElement("div");
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    await vite.close();
    await window.happyDOM.close();
  });
  const { List } = await vite.ssrLoadModule("/src/screens/List.tsx");
  const { Conversation } = await vite.ssrLoadModule("/src/screens/Conversation.tsx");
  const { I18nProvider } = await vite.ssrLoadModule("/src/i18n/index.ts");
  const devices = [
    { id: "phone", name: "Phone", pairedAt: 1, push: true, current: false },
    { id: "mac", name: "Mac", pairedAt: 2, push: true, current: true },
  ];
  const rows = [
    { convId: "c1", title: "Phone thread", originDeviceId: "phone", originDeviceName: "Old phone name" },
    { convId: "c2", title: "Mac thread", originDeviceId: "mac" },
    { convId: "c3", title: "Legacy thread" },
    { convId: "c4", title: "Old thread", originDeviceId: "removed", originDeviceName: "Retired tablet" },
  ];
  const items: Item[] = [
    { id: "u1", kind: "user", text: "first", senderDeviceId: "phone", tools: [], mark: null, runFailed: false },
    { id: "a1", kind: "agent", text: "reply", tools: [], mark: null, runFailed: false },
    { id: "u2", kind: "user", text: "follow-up", senderDeviceId: "mac", tools: [], mark: null, runFailed: false },
    { id: "a2", kind: "agent", text: "final", tools: [], mark: null, runFailed: false },
  ];
  const noAction = () => assert.fail("unexpected command");
  const render = (currentItems: Item[]) => act(() => root.render(createElement(I18nProvider, { locale: "en" },
    createElement(List, { devices, conversations: rows, activeId: "c1", act: noAction }),
    createElement(Conversation, {
      conversation: { convId: "c1", title: "Phone thread", items: currentItems, fresh: true, olderMore: false, typing: false },
      devices, canReact: false, transfers: [], attachmentsAvailable: false, mediaMaxBytes: 0, memory: { draft: "" },
      act: noAction, actions: null, status: null, navigation: null,
    }))));
  await render(items.slice(0, 2));
  const startedLabels = () => Array.from(container.querySelectorAll(".conv-origin")).map(el => el.textContent);
  assert.deepEqual(startedLabels(), ["Phone", "Mac", "Retired tablet"]);
  await render(items);
  assert.deepEqual(startedLabels(), ["Phone", "Mac", "Retired tablet"]);
  const chat = container.querySelector(".conversation")!;
  assert.equal(chat.querySelector(".thread-filter"), null);
  assert.equal(chat.querySelector(".sender-device, .device-heading"), null);
  assert.deepEqual(Array.from(chat.querySelectorAll("[data-message-anchor]")).map(el => el.getAttribute("data-message-anchor")), ["u1", "a1", "u2", "a2"]);
  const filter = container.querySelector(".conversations select")!;
  await act(() => {
    filter.value = "devices";
    filter.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  const phoneRow = Array.from(container.querySelectorAll(".conv-item")).find(el => el.textContent?.includes("Phone thread"))!;
  assert.equal(phoneRow.closest("ul")?.previousElementSibling?.textContent, "Phone");
  assert.equal(phoneRow.querySelector(".conv-origin"), null);
  assert.equal(Array.from(container.querySelectorAll(".conv-item")).length, 4);
});
