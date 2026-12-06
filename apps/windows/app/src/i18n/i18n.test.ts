import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  catalogs,
  createTranslator,
  DEFAULT_LOCALE,
  detectLocale,
  formatTemplate,
  resolveLocale,
  selectPlural,
  SUPPORTED_LOCALES,
  type Catalog,
  type Locale,
} from "./core.ts";

test("resolveLocale matches all nine shipped locales and Chinese script/region tags", () => {
  assert.equal(SUPPORTED_LOCALES.length, 9);
  assert.equal(resolveLocale("en-US"), "en");
  assert.equal(resolveLocale("ja-JP"), "ja");
  assert.equal(resolveLocale("ja_JP.UTF-8"), "ja");
  assert.equal(resolveLocale("zh-Hans"), "zh-Hans");
  assert.equal(resolveLocale("zh-Hans-TW"), "zh-Hans");
  assert.equal(resolveLocale("zh-CN"), "zh-Hans");
  assert.equal(resolveLocale("zh-SG"), "zh-Hans");
  assert.equal(resolveLocale("zh"), "zh-Hans");
  assert.equal(resolveLocale("zh-Hant"), "zh-Hant");
  assert.equal(resolveLocale("zh-Hant-CN"), "zh-Hant");
  assert.equal(resolveLocale("zh-TW"), "zh-Hant");
  assert.equal(resolveLocale("zh-HK"), "zh-Hant");
  assert.equal(resolveLocale("zh-MO"), "zh-Hant");
  assert.equal(resolveLocale("zh-CN-x-tw"), "zh-Hans");
  assert.equal(resolveLocale("zh-TW-u-ca-chinese"), "zh-Hant");
  assert.equal(resolveLocale("ko-KR"), "ko");
  assert.equal(resolveLocale("es-MX"), "es");
  assert.equal(resolveLocale("fr-CA"), "fr");
  assert.equal(resolveLocale("de-AT"), "de");
  assert.equal(resolveLocale("pt-BR"), "pt-BR");
  assert.equal(resolveLocale("pt-PT"), "pt-BR");
  assert.equal(resolveLocale("pt"), "pt-BR");
});

test("resolveLocale respects preference order and falls back to English", () => {
  assert.equal(resolveLocale(["it-IT", "fr-CA", "ja-JP"]), "fr");
  assert.equal(resolveLocale(["", "  ", "ru-RU", "ko-KR"]), "ko");
  assert.equal(resolveLocale(["it-IT", "ru-RU"]), DEFAULT_LOCALE);
  assert.equal(resolveLocale(["C", "POSIX"]), DEFAULT_LOCALE);
  assert.equal(resolveLocale([]), DEFAULT_LOCALE);
  assert.equal(resolveLocale(""), DEFAULT_LOCALE);
  assert.equal(resolveLocale(null), DEFAULT_LOCALE);
  assert.equal(resolveLocale(undefined), DEFAULT_LOCALE);
});

test("detectLocale reads navigator.languages before navigator.language", () => {
  assert.equal(detectLocale({ languages: ["it-IT", "ja-JP"], language: "de-DE" }), "ja");
  assert.equal(detectLocale({ languages: [], language: "de-DE" }), "de");
  assert.equal(detectLocale({ language: "zh-TW" }), "zh-Hant");
  assert.equal(detectLocale({}), "en");
});

test("shipped catalogs translate across all nine locales and fall back to English then key", () => {
  for (const locale of SUPPORTED_LOCALES) {
    const t = createTranslator(locale);
    assert.ok(t("Settings").length > 0, locale);
  }
  assert.equal(createTranslator("en")("Settings"), "Settings");
  assert.equal(createTranslator("ja")("Settings"), "設定");
  assert.equal(createTranslator("zh-Hans")("Settings"), "设置");
  assert.equal(createTranslator("zh-Hant")("Settings"), "設定");
  assert.equal(createTranslator("ko")("Settings"), "설정");
  assert.equal(createTranslator("es")("Settings"), "Ajustes");
  assert.equal(createTranslator("fr")("Settings"), "Réglages");
  assert.equal(createTranslator("de")("Settings"), "Einstellungen");
  assert.equal(createTranslator("pt-BR")("Settings"), "Ajustes");

  assert.equal(createTranslator("en")("Yorozu finished."), "Your host is back online.");
  assert.equal(createTranslator("ja")("Yorozu finished."), "ホストがオンラインに戻りました。");

  assert.equal(createTranslator("ja")("Details"), "詳細");
  assert.equal(createTranslator("fr")("Details"), "Details");
  assert.equal(createTranslator("de")("Details"), "Details");

  const custom: Partial<Record<Locale, Catalog>> = {
    en: { greeting: "Hello %@" },
    ja: {},
  };
  assert.equal(createTranslator("ja", custom)("greeting", "Yorozu"), "Hello Yorozu");
  assert.equal(createTranslator("ja", custom)("Unknown %@", "value"), "Unknown value");
  assert.equal(createTranslator("ja")("toString"), "toString");
  assert.equal(createTranslator("ja")("constructor"), "constructor");
  assert.equal(createTranslator("ja")("__proto__"), "__proto__");
});

test("formatTemplate handles sequential, positional, escaped, named and single-pass interpolation", () => {
  const ja = createTranslator("ja");
  const en = createTranslator("en");
  assert.equal(en("Version %@", "0.15.0 (abc1234)"), "Version 0.15.0 (abc1234)");
  assert.equal(ja("Version %@", "0.15.0 (abc1234)"), "バージョン 0.15.0 (abc1234)");
  assert.equal(ja("Paused at %@ of %@", "4 MB", "10 MB"), "一時停止中（10 MB 中 4 MB）");
  assert.equal(en("Paused at %@ of %@", "4 MB", "10 MB"), "Paused at 4 MB of 10 MB");
  assert.equal(
    ja("The model is %@ by %@, under the %@ license.", "Whisper", "OpenAI", "MIT"),
    "モデルは OpenAI の Whisper で、MIT ライセンスです。",
  );
  assert.equal(
    en("Monthly on day %lld at %@", 15, "09:00"),
    "Monthly on day 15 at 09:00",
  );

  assert.equal(formatTemplate("%lld%% complete (%@)", [50, "ok"]), "50% complete (ok)");
  assert.equal(formatTemplate("50% off %@", ["today"]), "50% off today");
  assert.equal(formatTemplate("100% ready", []), "100% ready");
  assert.equal(formatTemplate("Not sent: %@", ["%@ %1$@ %%"]), "Not sent: %@ %1$@ %%");
  assert.equal(formatTemplate("%1$@ and %2$@", ["only"]), "only and %2$@");
  assert.equal(formatTemplate("%@ and %@", ["only"]), "only and %@");

  assert.equal(
    formatTemplate("Hello {name}, {{literal}} {missing} {toString}", {
      name: "{other}",
      other: "NO",
    }),
    "Hello {other}, {literal} {missing} {toString}",
  );
});

test("plural selection follows the matched locale and supports zero overrides", () => {
  const en = createTranslator("en");
  const ja = createTranslator("ja");
  const fr = createTranslator("fr");
  const ptBR = createTranslator("pt-BR");

  assert.equal(en("%lld tool calls", 0), "0 tool calls");
  assert.equal(en("%lld tool calls", 1), "1 tool call");
  assert.equal(en("%lld tool calls", 3), "3 tool calls");
  assert.equal(ja("%lld tool calls", 1), "ツール呼び出し 1 件");
  assert.equal(ja("%lld tool calls", 3), "ツール呼び出し 3 件");
  assert.equal(fr("%lld tool calls", 0), "0 appel d’outil");
  assert.equal(fr("%lld tool calls", 1), "1 appel d’outil");
  assert.equal(fr("%lld tool calls", 2), "2 appels d’outils");
  assert.equal(ptBR("%lld tool calls", 1), "1 chamada de ferramenta");
  assert.equal(ptBR("%lld tool calls", 2), "2 chamadas de ferramentas");

  const fallbackPlurals: Partial<Record<Locale, Catalog>> = {
    en: {
      "%lld items": { one: "%lld item", other: "%lld items" },
      "zero-aware": { zero: "No items", one: "%lld item", other: "%lld items" },
    },
    fr: {},
  };
  assert.equal(createTranslator("fr", fallbackPlurals)("%lld items", 0), "0 items");
  assert.equal(createTranslator("en", fallbackPlurals)("zero-aware", 0), "No items");
  assert.equal(selectPlural({ one: "1", other: "many" }, 2, "en"), "many");
  assert.ok(Object.keys(catalogs.en).length > 500);
});

function transpileDataUrl(fileUrl: URL, rewrites: Array<[RegExp, string]>): string {
  const source = readFileSync(fileUrl, "utf8");
  let code = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  for (const [pattern, replacement] of rewrites) {
    code = code.replace(pattern, replacement);
  }
  return `data:text/javascript,${encodeURIComponent(code)}`;
}

test("React I18nProvider and useI18n localize proof components with fallback", async () => {
  const reactUrl = import.meta.resolve("react");
  const jsxUrl = import.meta.resolve("react/jsx-runtime");
  const coreUrl = new URL("./core.ts", import.meta.url).href;
  const i18nUrl = transpileDataUrl(new URL("./index.ts", import.meta.url), [
    [/from "react"/g, `from "${reactUrl}"`],
    [/from "\.\/core"/g, `from "${coreUrl}"`],
  ]);
  const apiStubUrl = `data:text/javascript,${encodeURIComponent(
    "export const command = () => Promise.resolve();",
  )}`;
  const failedRowUrl = transpileDataUrl(
    new URL("../components/FailedTurnRow.tsx", import.meta.url),
    [
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "react"/g, `from "${reactUrl}"`],
      [/from "\.\.\/api"/g, `from "${apiStubUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
    ],
  );
  const statusUrl = transpileDataUrl(
    new URL("../screens/Status.tsx", import.meta.url),
    [
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "\.\.\/api"/g, `from "${apiStubUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
    ],
  );

  const stringsUrl = new URL("../strings.ts", import.meta.url).href;
  const removedUrl = transpileDataUrl(
    new URL("../screens/Removed.tsx", import.meta.url),
    [
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "\.\.\/api"/g, `from "${apiStubUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
      [/from "\.\.\/strings"/g, `from "${stringsUrl}"`],
    ],
  );

  const { I18nProvider } = await import(i18nUrl);
  const { FailedTurnRow } = await import(failedRowUrl);
  const { Status } = await import(statusUrl);
  const { Removed } = await import(removedUrl);

  const item = {
    kind: "error",
    id: "e1",
    text: "Failed",
    failure: {
      reason: "failed",
      originalMessageId: "m1",
      command: "openclaw login",
      rawMessage: "err",
      offersResend: true,
      canResend: true,
      resent: false,
    },
  };
  const act = () => {};

  const jaHtml = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: "ja" },
      createElement(FailedTurnRow, { item, convId: "c1", act }),
      createElement(Status, { snapshot: { status: null, updateRequired: true }, act }),
      createElement(Removed, { reason: "revoked", act }),
    ),
  );
  assert.match(jaHtml, /コピー/);
  assert.match(jaHtml, /詳細/);
  assert.match(jaHtml, /再送信/);
  assert.match(jaHtml, /再試行/);
  assert.match(jaHtml, /もう一度ペアリング/);

  const frHtml = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: "fr" },
      createElement(FailedTurnRow, { item, convId: "c1", act }),
      createElement(Status, { snapshot: { status: null, updateRequired: true }, act }),
      createElement(Removed, { reason: "revoked", act }),
    ),
  );
  assert.match(frHtml, /Copier/);
  assert.match(frHtml, /Réessayer/);
  assert.match(frHtml, /Jumeler à nouveau/);
  assert.match(frHtml, />Details</);
  assert.match(frHtml, />Resend</);
});
