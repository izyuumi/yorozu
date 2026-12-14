import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import type { AttachmentDragEvent } from "../api";
import { MAX_ATTACHMENTS } from "../components/attachmentsModel.ts";

test("only a drop over the open conversation stages a file at 150% scaling", async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../..", import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  const window = new Window();
  window.devicePixelRatio = 1.5;
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    const { Conversation } = await vite.ssrLoadModule("/src/screens/Conversation.tsx");
    const { I18nProvider } = await vite.ssrLoadModule("/src/i18n/index.ts");
    const drops: unknown[] = [];
    mockIPC((command, args) => {
      if (command === "stage_dropped_attachments") {
        drops.push(args);
        return { staged: [{ id: "file", name: "notes.txt", mime: "text/plain", size: 12, isImage: false }], errors: [] };
      }
    }, { shouldMockEvents: true });
    await act(() => root.render(createElement(I18nProvider, {
      locale: "en",
      children: createElement(Conversation, {
        conversation: { convId: "chat", title: "Chat", items: [], olderMore: false, typing: false },
        memory: { draft: "" }, transfers: [], attachmentsAvailable: true, mediaMaxBytes: 1024,
        canReact: false, act: assert.fail, actions: null, status: null, navigation: null,
      }),
    })));

    const sidebar = document.body.appendChild(document.createElement("aside"));
    const transcript = document.querySelector(".transcript");
    assert.ok(transcript);
    document.elementFromPoint = (x, y) => {
      if (x === 180 && y === 80) return sidebar;
      if (x === 220 && y === 80) return transcript;
      assert.fail(`Unexpected CSS coordinates: ${x}, ${y}`);
    };
    const drag = (event: AttachmentDragEvent) => act(() => emit("attachments-drag", event));
    const overlayVisible = () => document.querySelector(".drop-overlay") !== null;
    const overChat = { x: 330, y: 120 };
    const overSidebar = { x: 270, y: 120 };

    await drag({ type: "enter", ...overChat });
    assert.equal(overlayVisible(), true);
    await drag({ type: "leave" });
    assert.equal(overlayVisible(), false);

    await drag({ type: "enter", ...overSidebar });
    assert.equal(overlayVisible(), false);
    await drag({ type: "over", ...overChat });
    assert.equal(overlayVisible(), true);
    await drag({ type: "drop", dropId: "sidebar", ...overSidebar });
    assert.equal(overlayVisible(), false);
    await drag({ type: "drop", dropId: "no-position" });
    const dialog = document.body.appendChild(document.createElement("dialog"));
    dialog.showModal();
    await drag({ type: "enter", ...overChat });
    assert.equal(overlayVisible(), false);
    await drag({ type: "drop", dropId: "dialog", ...overChat });
    dialog.close();
    assert.deepEqual(drops, []);

    await drag({ type: "enter", ...overChat });
    assert.equal(overlayVisible(), true);
    await drag({ type: "drop", dropId: "accepted", ...overChat });
    assert.equal(overlayVisible(), false);
    assert.deepEqual(drops, [{ dropId: "accepted", remaining: MAX_ATTACHMENTS }]);
    assert.equal(document.querySelector(".staged-chip-name")?.textContent, "notes.txt");
  } finally {
    await act(() => root.unmount());
    clearMocks();
    window.close();
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await vite.close();
  }
});
