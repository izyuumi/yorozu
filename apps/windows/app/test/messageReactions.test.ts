import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build, createServer } from "vite";
import type { VisibleItem } from "../src/screens/transcript";

test("attachment-only messages show React when supported, without enabling it for empty rows", async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { Message } = await vite.ssrLoadModule("/src/components/Message.tsx");
    const { I18nProvider } = await vite.ssrLoadModule("/src/i18n/index.ts");
    const render = (item: VisibleItem, canReact = true) => renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(Message, { item, convId: "test-chat", act: () => {}, canReact }),
      }),
    );
    const row: VisibleItem = { kind: "agent", id: "test-message", text: "", tools: [], mark: null, runFailed: false };
    const attachment = { id: "test-file", name: "notes.pdf", mime: "application/pdf", size: 1_024 };
    for (const kind of ["agent", "user"] as const) {
      const withFile: VisibleItem = { ...row, kind, attachments: [attachment] };
      assert.match(render(withFile), /notes\.pdf/);
      assert.match(render(withFile), /<button[^>]+aria-label="React"/, `${kind} attachment-only row`);
      assert.doesNotMatch(render(withFile, false), /<button[^>]+aria-label="React"/);
    }
    assert.match(render({ ...row, text: "Hello" }), /<button[^>]+aria-label="React"/);
    assert.doesNotMatch(render({ ...row, attachments: [] }), /<button[^>]+aria-label="React"/);
  } finally {
    await vite.close();
  }
});

test("one Tab closes the reaction menu and focuses the next control", {
  skip: !process.env.YOROZU_CHROMIUM_PATH && "Install apps/web/browser dependencies and set YOROZU_CHROMIUM_PATH",
}, async t => {
  const { chromium } = createRequire(new URL("../../../web/browser/package.json", import.meta.url))("playwright-core");
  const bundle = await build({
    configFile: false, logLevel: "silent",
    build: { write: false, rollupOptions: { input: "test/reactionPicker.fixture.tsx", output: { format: "iife" } } },
  });
  assert.ok("output" in bundle);
  const browser = await chromium.launch({ executablePath: process.env.YOROZU_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(5000);
  for (const file of bundle.output) {
    if (file.type === "asset" && file.fileName.endsWith(".css")) await page.addStyleTag({ content: file.source.toString() });
    if (file.type === "chunk") await page.addScriptTag({ content: file.code });
  }

  const trigger = page.getByRole("button", { name: "React" });
  await trigger.waitFor();
  await page.keyboard.press("Tab");
  assert.ok(await trigger.evaluate((el: Element) => el === document.activeElement));
  await page.keyboard.press("Enter");
  await page.locator('[role="menu"] [role="menuitemradio"]:focus').waitFor();
  await page.keyboard.press("Tab");
  await page.locator('[role="menu"]').waitFor({ state: "detached" });
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  const next = page.getByRole("button", { name: "Next" });
  assert.ok(await next.evaluate((el: Element) => el === document.activeElement), "Tab should leave focus on Next");
});
