import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createServer } from "vite";
import { MAX_ATTACHMENTS, updateComposerDraft, type ComposerDraftMemory } from "../src/components/attachmentsModel.ts";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const root = createRoot(document.body.appendChild(document.createElement("div")));
const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom" });
const memory: ComposerDraftMemory = { draft: "" };
const sent: unknown[] = [];
const pasted: unknown[] = [];

before(async () => {
  const { Composer } = await vite.ssrLoadModule("/src/components/Composer.tsx");
  const { Settings } = await vite.ssrLoadModule("/src/screens/Settings.tsx");
  mockIPC((command, args) => {
    if (command === "send_message") sent.push(args);
    if (command === "stage_pasted_attachment") {
      const { source } = args as { source: { name?: string; mime?: string } };
      pasted.push(source);
      const name = source.name ?? "explorer.zip";
      return { staged: [{ id: String(pasted.length), name, mime: source.mime ?? "application/zip", size: 1, isImage: false }], errors: [] };
    }
  });
  await act(() => root.render([
    createElement(Settings, { key: "settings" }),
    createElement(Composer, {
      key: "composer", convId: "chat", memory, transfers: [], attachmentsAvailable: true,
      mediaMaxBytes: 1024, act: (task: Promise<void>) => task,
    }),
  ]));
});

after(async () => {
  await act(() => root.unmount());
  clearMocks();
  window.close();
  await vite.close();
});

async function enter(text: string, modifiers: KeyboardEventInit, sends: boolean) {
  await act(() => updateComposerDraft(memory, { draft: text }));
  const event = new window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", ...modifiers });
  await act(() => { document.querySelector("textarea")!.dispatchEvent(event); });
  assert.equal(event.defaultPrevented, sends);
  assert.deepEqual(sent.splice(0), sends ? [{ convId: "chat", text }] : []);
}

test("Enter sends one line, Shift+Enter and multiline Enter keep native newlines, IME never sends", async () => {
  await enter("one", {}, true);
  await enter("one", { shiftKey: true }, false);
  await enter("one\ntwo", {}, false);
  await enter("one\ntwo", { ctrlKey: true }, true);
  await enter("one\ntwo", { metaKey: true }, true);
  await enter("one", { isComposing: true }, false);
  await enter("one", { keyCode: 229, ctrlKey: true }, false);
});

test("General persists Ctrl+Enter mode and storage events update the open composer", async () => {
  const toggle = document.querySelector<HTMLInputElement>('[role="switch"]')!;
  const key = "yorozu.sendWithCtrlEnter";
  assert.equal(toggle.checked, false);
  const change = async () => {
    await act(() => toggle.click());
    await act(() => { window.dispatchEvent(new window.StorageEvent("storage", { key })); });
  };
  await change();
  assert.equal(window.localStorage.getItem(key), "true");
  await enter("one", {}, false);
  await enter("one", { shiftKey: true }, false);
  await enter("one", { ctrlKey: true }, true);
  await enter("one\ntwo", { metaKey: true }, true);
  await enter("one", { ctrlKey: true, isComposing: true }, false);
  await change();
  await enter("one", {}, true);
});

test("paste stages DOM files, uses Explorer fallback for empty events and leaves text alone", async () => {
  const paste = async (clipboardData = new window.DataTransfer()) => {
    const event = new window.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });
    await act(() => { document.querySelector("textarea")!.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  const files = new window.DataTransfer();
  files.items.add(new window.File(["a"], "paper.pdf", { type: "application/pdf" }));
  files.items.add(new window.File(["b"], "notes.txt"));
  const text = new window.DataTransfer();
  text.setData("text/plain", "plain text");
  const ctrlV = (type: "keydown" | "keyup") => act(() => {
    document.querySelector("textarea")!.dispatchEvent(new window.KeyboardEvent(type, {
      key: "v", ctrlKey: true, bubbles: true,
    }));
  });
  await ctrlV("keydown");
  assert.equal(await paste(files), true);
  await ctrlV("keyup");
  assert.equal(await paste(text), false);
  await paste();
  await ctrlV("keydown");
  await ctrlV("keyup");
  assert.deepEqual(pasted, [
    { kind: "file", name: "paper.pdf", mime: "application/pdf", dataBase64: "YQ==" },
    { kind: "file", name: "notes.txt", mime: "application/octet-stream", dataBase64: "Yg==" },
    { kind: "clipboard", remaining: MAX_ATTACHMENTS - 2 },
    { kind: "clipboard", remaining: MAX_ATTACHMENTS - 3 },
  ]);
  assert.deepEqual(memory.attachments?.map(file => file.name), ["paper.pdf", "notes.txt", "explorer.zip", "explorer.zip"]);
});
