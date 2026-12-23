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

test("an ordinary status warning appears after a snapshot refresh and can be dismissed", async t => {
  let notice: Snapshot["notice"] = null;
  mockIPC(name => {
    if (name === "snapshot") return {
      pairing: { state: "paired" }, list: [], open: null, status: null, notice,
      version: "test", build: "test", attachmentsAvailable: false,
    } satisfies Snapshot;
  }, { shouldMockEvents: true });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
    clearMocks();
  });
  await act(() => root.render(createElement(I18nProvider, { locale: "en" }, createElement(App))));
  const warning = "Couldn't remove cached attachments from this PC.";
  const visible = () => [...container.querySelectorAll('[role="status"]')].some(node => node.textContent === warning);
  assert.equal(visible(), false);
  notice = { seq: 1, text: warning };
  await act(() => emit("changed", { scope: "chat" }));
  assert.equal(visible(), true);
  const dismiss = container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss status"]');
  assert.ok(dismiss);
  await act(() => dismiss.click());
  assert.equal(visible(), false);
  await act(() => emit("changed", { scope: "chat" }));
  assert.equal(visible(), false, "the same dismissed warning must not reappear on refresh");
});
