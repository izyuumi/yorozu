import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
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
