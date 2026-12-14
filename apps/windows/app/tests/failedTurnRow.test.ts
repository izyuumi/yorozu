import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(async () => {
  await vite.close();
  await window.happyDOM.close();
});
const { FailedTurnRow } = await vite.ssrLoadModule("/src/components/FailedTurnRow.tsx");
const { I18nProvider } = await vite.ssrLoadModule("/src/i18n/index.ts");

const command = "openclaw login";
const guidance = "Couldn’t copy. Select the command and copy it yourself.";

async function mount(t: TestContext, writeText?: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: writeText && { writeText } });
  const item = {
    id: "e1", kind: "error", text: "Failed", tools: [], mark: null, runFailed: false,
    failure: { command, originalMessageId: "m1", errorCode: "run_failed", resent: false, offersResend: false, canResend: false },
  };
  const list = document.createElement("ul");
  const root = createRoot(list);
  t.after(async () => {
    await act(() => root.unmount());
    Reflect.deleteProperty(navigator, "clipboard");
  });
  await act(() => root.render(createElement(I18nProvider, { locale: "ja" },
    createElement(FailedTurnRow, { item, convId: "c1", act: () => assert.fail("unexpected action") }))));
  const button = list.querySelector("button")!;
  const alert = () => list.querySelector('[role="alert"]')?.textContent;
  assert.equal(button.textContent, "コピー");
  assert.equal(alert(), undefined);
  return { list, button, alert, click: () => act(async () => button.click()) };
}

test("denied Copy keeps the command visible and a successful retry clears the alert", async t => {
  const writes: string[] = [];
  const retry = Promise.withResolvers<void>();
  const { list, button, alert, click } = await mount(t, async text => {
    writes.push(text);
    if (writes.length === 1) throw new DOMException("Denied", "NotAllowedError");
    await retry.promise;
  });
  await click();
  assert.deepEqual(writes, [command]);
  assert.equal(alert(), guidance);
  assert.equal(list.querySelector("code")?.textContent, command);
  assert.equal(button.textContent, "コピー");
  await click();
  assert.deepEqual(writes, [command, command]);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "コピー");
  await act(async () => retry.resolve());
  assert.equal(button.disabled, false);
  assert.equal(alert(), undefined);
  assert.equal(button.textContent, "コピーしました");
});

test("a successful Copy shows Copied for two seconds", async t => {
  let clipboard = "";
  const { button, alert, click } = await mount(t, async text => { clipboard = text; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await click();
  assert.equal(clipboard, command);
  assert.equal(alert(), undefined);
  await act(() => t.mock.timers.tick(1999));
  assert.equal(button.textContent, "コピーしました");
  await act(() => t.mock.timers.tick(1));
  assert.equal(button.textContent, "コピー");
});

test("an unavailable clipboard also shows the manual copy instructions", async t => {
  const { alert, click } = await mount(t);
  await click();
  assert.equal(alert(), guidance);
});

test("a failed second write replaces Copied and survives the old timeout", async t => {
  let attempts = 0;
  const { button, alert, click } = await mount(t, () => {
    if (++attempts === 2) throw new Error("Clipboard unavailable");
    return Promise.resolve();
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await click();
  assert.equal(button.textContent, "コピーしました");
  await click();
  assert.equal(button.textContent, "コピー");
  assert.equal(alert(), guidance);
  await act(() => t.mock.timers.tick(2000));
  assert.equal(alert(), guidance);
});
