import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";
import type { DownloadView } from "../api";
import { nativeDrag, pastDragThreshold } from "../components/nativeDrag.ts";
import { DEFAULT_FILTER, asAttachment, availableFilter, fileKind, filterDownloads, threads } from "./downloadsModel.ts";

const entry = (over: Partial<DownloadView>): DownloadView => ({
  attachmentId: "a", filename: "report.pdf", mimeType: "application/pdf", sizeBytes: 2048, downloadedAtMs: 1_000,
  conversationId: "c1", conversationTitle: "Quarterly", messageId: "m1", senderKind: "agent",
  localPath: "/data/attachments/a/report.pdf", existsOnDisk: true, ...over,
});

const sample = [
  entry({ attachmentId: "old", filename: "notes.txt", mimeType: "text/plain", downloadedAtMs: 1_000 }),
  entry({ attachmentId: "photo", filename: "beach.png", mimeType: "image/png", downloadedAtMs: 3_000, conversationId: "c2", conversationTitle: "Holiday" }),
  entry({ attachmentId: "mine", filename: "upload.zip", mimeType: "application/zip", downloadedAtMs: 4_000, senderKind: "user" }),
  entry({ attachmentId: "report", downloadedAtMs: 2_000 }),
];

test("file kinds group images, documents and everything else", () => {
  assert.equal(fileKind("image/png"), "images");
  assert.equal(fileKind("application/pdf"), "documents");
  assert.equal(fileKind("text/csv"), "documents");
  assert.equal(fileKind("application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "documents");
  assert.equal(fileKind("application/zip"), "other");
});

test("the default filter shows agent files newest first", () => {
  const ids = filterDownloads(sample, DEFAULT_FILTER).map(d => d.attachmentId);
  assert.deepEqual(ids, ["photo", "report", "old"]);
  const all = filterDownloads(sample, { ...DEFAULT_FILTER, includeMine: true }).map(d => d.attachmentId);
  assert.deepEqual(all, ["mine", "photo", "report", "old"]);
});

test("search matches file names and thread titles, and filters combine", () => {
  const ids = (filter: Partial<typeof DEFAULT_FILTER>) => filterDownloads(sample, { ...DEFAULT_FILTER, ...filter }).map(d => d.attachmentId);
  assert.deepEqual(ids({ query: "BEACH" }), ["photo"]);
  assert.deepEqual(ids({ query: "quarter" }), ["report", "old"]);
  assert.deepEqual(ids({ kind: "images" }), ["photo"]);
  assert.deepEqual(ids({ kind: "documents" }), ["report", "old"]);
  assert.deepEqual(ids({ kind: "other" }), []);
  assert.deepEqual(ids({ kind: "other", includeMine: true }), ["mine"]);
  assert.deepEqual(ids({ convId: "c2" }), ["photo"]);
  assert.deepEqual(ids({ convId: "c1", query: "notes" }), ["old"]);
  assert.deepEqual(threads(sample), [{ convId: "c1", title: "Quarterly" }, { convId: "c2", title: "Holiday" }]);
  assert.deepEqual(asAttachment(sample[0]), { id: "old", name: "notes.txt", mime: "text/plain", size: 2048 });
});

test("a conversation filter resets once its conversation has no visible entries", () => {
  const mineOnly = [entry({ attachmentId: "mine", conversationId: "c3", senderKind: "user" }), ...sample];
  const chosen = { ...DEFAULT_FILTER, includeMine: true, convId: "c3" };
  assert.equal(availableFilter(mineOnly, chosen), chosen);
  assert.equal(availableFilter(mineOnly, { ...chosen, includeMine: false }).convId, "");
  assert.equal(availableFilter(sample, chosen).convId, "");
  assert.equal(availableFilter(sample, { ...DEFAULT_FILTER, convId: "c2" }).convId, "c2");
});

test("a drag starts only once the pointer moves past the threshold", () => {
  assert.equal(pastDragThreshold({ x: 10, y: 10 }, { x: 12, y: 12 }), false);
  assert.equal(pastDragThreshold({ x: 10, y: 10 }, { x: 14, y: 10 }), true);
});

test("a native drag follows only its own held pointer and swallows the click that ends it", () => {
  const window = new Window();
  const target = window.document.body.appendChild(window.document.createElement("button"));
  let started = 0;
  let clicks = 0;
  target.addEventListener("click", () => { clicks += 1; });
  const drag = nativeDrag(() => { started += 1; });
  const press = (pointerId = 1) => drag.onPointerDown({
    button: 0, pointerType: "mouse", pointerId, clientX: 0, clientY: 0, currentTarget: target,
  } as unknown as Parameters<typeof drag.onPointerDown>[0]);
  const move = (init: PointerEventInit) =>
    window.dispatchEvent(new window.PointerEvent("pointermove", { pointerId: 1, buttons: 1, clientX: 20, clientY: 0, ...init }));
  try {
    press();
    move({ pointerId: 2 });
    assert.equal(started, 0, "another pointer is ignored");
    move({ buttons: 0 });
    move({});
    assert.equal(started, 0, "a released button ends the gesture");

    press();
    window.dispatchEvent(new window.Event("blur"));
    move({});
    assert.equal(started, 0, "losing focus ends the gesture");

    press();
    window.dispatchEvent(new window.PointerEvent("pointercancel", { pointerId: 2 }));
    window.dispatchEvent(new window.PointerEvent("pointerup", { pointerId: 1 }));
    move({});
    assert.equal(started, 0, "its own pointerup ends the gesture");

    target.click();
    assert.equal(clicks, 1, "an ordinary click still activates");
    press();
    move({});
    assert.equal(started, 1);
    target.click();
    assert.equal(clicks, 1, "the click that ends a drag is swallowed");
    target.click();
    assert.equal(clicks, 2);

    press();
    move({});
    assert.equal(started, 2);
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter" }));
    target.click();
    assert.equal(clicks, 3, "keyboard activation after a drag still works");
  } finally {
    window.close();
  }
});

test("the downloads page lists, filters and acts on entries", async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../..", import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const copied: string[] = [];
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { copied.push(text); } },
  });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    const { Downloads } = await vite.ssrLoadModule("/src/screens/Downloads.tsx");
    const { I18nProvider } = await vite.ssrLoadModule("/src/i18n/index.ts");
    let list = [
      entry({ attachmentId: "report" }),
      entry({ attachmentId: "gone", filename: "lost.csv", mimeType: "text/csv", existsOnDisk: false, downloadedAtMs: 500 }),
      entry({ attachmentId: "mine", filename: "upload.zip", mimeType: "application/zip", senderKind: "user", downloadedAtMs: 1_500 }),
    ];
    const calls: { command: string; args: unknown }[] = [];
    mockIPC((command, args) => {
      calls.push({ command, args });
      if (command === "list_downloads") return list;
      if (command === "remove_downloads") list = list.filter(d => !(args as { attachmentIds: string[] }).attachmentIds.includes(d.attachmentId));
      if (command === "open_attachment") return true;
      if (command === "save_attachment_as") return "saved";
    }, { shouldMockEvents: true });
    const errors: unknown[] = [];
    const opened: [string, string][] = [];
    const run = (task: Promise<void>) => { void task.catch(error => errors.push(error)); };
    await act(() => root.render(createElement(I18nProvider, {
      locale: "en",
      children: createElement(Downloads, {
        act: run, open: (convId: string, messageId: string) => opened.push([convId, messageId]),
        attachmentsAvailable: true, header: { navigation: null, actions: null },
      }),
    })));
    const flush = () => act(() => new Promise(resolve => setTimeout(resolve, 0)));
    await flush();
    const names = () => [...document.querySelectorAll(".download-name")].map(n => n.textContent);
    const row = (name: string) => [...document.querySelectorAll(".download-row")].find(r => r.querySelector(".download-name")?.textContent === name)!;
    const button = (name: string, label: string) => [...row(name).querySelectorAll("button")].find(b => b.textContent === label)!;
    const click = async (target: Element) => { await act(() => { (target as HTMLElement).click(); }); await flush(); };
    const attachment = { id: "report", name: "report.pdf", mime: "application/pdf", size: 2048 };

    assert.deepEqual(names(), ["report.pdf", "lost.csv"]);
    assert.equal(document.querySelector("h1")?.textContent, "Downloads");
    assert.ok(row("lost.csv").classList.contains("missing"));
    assert.match(row("lost.csv").textContent ?? "", /File missing/);
    assert.equal(button("report.pdf", "Download Again"), undefined);

    const mine = document.querySelector<HTMLInputElement>(".downloads-mine input")!;
    await click(mine);
    assert.deepEqual(names(), ["upload.zip", "report.pdf", "lost.csv"]);
    await click(mine);

    const search = document.querySelector<HTMLInputElement>("input[type=search]")!;
    await act(() => {
      search.focus();
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search, "lost");
      search.dispatchEvent(new window.KeyboardEvent("keyup", { bubbles: true }));
    });
    assert.deepEqual(names(), ["lost.csv"]);
    await act(() => {
      search.focus();
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search, "");
      search.dispatchEvent(new window.KeyboardEvent("keyup", { bubbles: true }));
    });
    const kind = document.querySelector<HTMLSelectElement>("select")!;
    await act(() => {
      kind.value = "documents";
      kind.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    assert.deepEqual(names(), ["report.pdf", "lost.csv"]);

    await click(button("report.pdf", "Open"));
    await click(button("report.pdf", "Show in Folder"));
    await click(button("report.pdf", "Save As…"));
    await click(button("report.pdf", "Copy Path"));
    assert.deepEqual(copied, ["/data/attachments/a/report.pdf"]);
    assert.match(row("report.pdf").textContent ?? "", /Path copied/);
    await click(button("report.pdf", "Go to Message"));
    assert.deepEqual(opened, [["c1", "m1"]]);
    await click(button("lost.csv", "Download Again"));
    const sent = (command: string) => calls.filter(c => c.command === command).map(c => c.args);
    assert.deepEqual(sent("open_attachment"), [{ attachment }]);
    assert.deepEqual(sent("reveal_attachment"), [{ attachment }]);
    assert.deepEqual(sent("save_attachment_as"), [{ attachment }]);
    assert.deepEqual(sent("fetch_attachment"), [{ attachment: { id: "gone", name: "lost.csv", mime: "text/csv", size: 2048 } }]);

    const main = row("report.pdf").querySelector(".download-main")!;
    const pointer = (type: string, init: PointerEventInit) => new window.PointerEvent(type, { pointerId: 1, buttons: 1, pointerType: "mouse", ...init });
    await act(() => {
      main.dispatchEvent(pointer("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      window.dispatchEvent(pointer("pointermove", { clientX: 11, clientY: 11 }));
    });
    assert.deepEqual(sent("start_attachment_drag"), []);
    await act(() => { window.dispatchEvent(pointer("pointermove", { clientX: 30, clientY: 10 })); });
    await flush();
    assert.deepEqual(sent("start_attachment_drag"), [{ attachment }]);
    await click(main);
    assert.equal(sent("open_attachment").length, 1, "the click that ends a drag does not open the file");
    await click(main);
    assert.equal(sent("open_attachment").length, 2);

    await click(button("report.pdf", "Remove from List"));
    assert.deepEqual(sent("remove_downloads"), [{ attachmentIds: ["report"] }]);
    assert.deepEqual(names(), ["lost.csv"]);

    list = [...list, entry({ attachmentId: "fresh", filename: "fresh.pdf", downloadedAtMs: 9_000 })];
    await act(() => emit("downloads-changed"));
    await flush();
    assert.deepEqual(names(), ["fresh.pdf", "lost.csv"]);

    const clear = [...document.querySelectorAll("button")].find(b => b.textContent === "Clear List")!;
    await click(clear);
    assert.deepEqual(sent("remove_downloads").at(-1), { attachmentIds: ["fresh", "gone"] });
    assert.match(document.body.textContent ?? "", /No downloads/);
    await act(() => {
      kind.value = "all";
      kind.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await click(mine);
    assert.deepEqual(names(), ["upload.zip"], "clearing agent files keeps the hidden files you sent");
    const conversation = document.querySelectorAll<HTMLSelectElement>("select")[1];
    await act(() => {
      conversation.value = "c1";
      conversation.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    assert.equal(conversation.value, "c1");
    await click(mine);
    await click(mine);
    assert.equal(conversation.value, "", "hiding the last entry of a conversation drops its filter");
    assert.deepEqual(names(), ["upload.zip"]);
    assert.deepEqual(errors, []);
  } finally {
    await act(() => root.unmount());
    clearMocks();
    window.close();
    Reflect.deleteProperty(globalThis.navigator, "clipboard");
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await vite.close();
  }
});

test("a failed first read offers a retry and odd timestamps still render", async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../..", import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    const { Downloads } = await vite.ssrLoadModule("/src/screens/Downloads.tsx");
    const { I18nProvider } = await vite.ssrLoadModule("/src/i18n/index.ts");
    let reads = 0;
    mockIPC(command => {
      if (command !== "list_downloads") return;
      reads += 1;
      if (reads === 1) throw new Error("unreadable");
      return [entry({ attachmentId: "far", filename: "far.pdf", downloadedAtMs: 9e15 })];
    }, { shouldMockEvents: true });
    const errors: unknown[] = [];
    const run = (task: Promise<void>) => { void task.catch(error => errors.push(error)); };
    await act(() => root.render(createElement(I18nProvider, {
      locale: "en",
      children: createElement(Downloads, {
        act: run, open: () => {}, attachmentsAvailable: true, header: { navigation: null, actions: null },
      }),
    })));
    const flush = () => act(() => new Promise(resolve => setTimeout(resolve, 0)));
    await flush();
    assert.equal(errors.length, 1);
    assert.match(document.body.textContent ?? "", /Couldn’t read the downloads list\./);
    assert.doesNotMatch(document.body.textContent ?? "", /Loading/);
    const retry = [...document.querySelectorAll("button")].find(b => b.textContent === "Try Again")!;
    await act(() => { (retry as HTMLElement).click(); });
    await flush();
    assert.deepEqual([...document.querySelectorAll(".download-name")].map(n => n.textContent), ["far.pdf"]);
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
