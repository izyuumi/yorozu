import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

test("the transcript shows a localized ellipsis status only while typing", async t => {
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    await vite.close();
    await window.happyDOM.close();
  });
  const { Conversation } = await vite.ssrLoadModule("/src/screens/Conversation.tsx");
  const { I18nProvider } = await vite.ssrLoadModule("/src/i18n/index.ts");
  const memory = { draft: "" };
  const render = (typing: boolean, locale = "en") => act(() => root.render(
    createElement(I18nProvider, { locale }, createElement(Conversation, {
      conversation: { convId: "c1", title: "Chat", items: [], olderMore: false, awaiting: true, typing },
      canReact: false, transfers: [], attachmentsAvailable: false, mediaMaxBytes: 0, memory,
      act: () => assert.fail("unexpected action"), actions: null, status: null, navigation: null,
    })),
  ));
  const indicator = () => container.querySelector('.transcript .typing-indicator[role="status"]');
  await render(false);
  assert.equal(indicator(), null);
  await render(true);
  const status = indicator()!;
  assert.equal(status.getAttribute("aria-label"), "The agent is typing");
  assert.equal(status.textContent, "");
  assert.equal(status.querySelectorAll('svg[aria-hidden="true"] circle').length, 3);
  await render(true, "ja");
  assert.equal(indicator(), status);
  assert.equal(status.getAttribute("aria-label"), "エージェントが入力中");
  await render(false, "ja");
  assert.equal(indicator(), null);
});
