import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { SearchResults } from "../api.ts";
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

  const removedUrl = transpileDataUrl(
    new URL("../screens/Removed.tsx", import.meta.url),
    [
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "\.\.\/api"/g, `from "${apiStubUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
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
  assert.match(jaHtml, /This PC was removed from your host\./);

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

test("desktop-only English strings resolve in en and fall back to English in every other locale", () => {
  const xcstringsEn = JSON.parse(readFileSync(new URL("./en.json", import.meta.url), "utf8")) as Record<string, unknown>;
  const desktopEn = JSON.parse(readFileSync(new URL("./desktop/en.json", import.meta.url), "utf8")) as Record<string, string>;
  const keys = Object.keys(desktopEn);
  assert.ok(keys.length > 0);
  for (const key of keys) {
    assert.equal(Object.hasOwn(xcstringsEn, key), false, `duplicate key with xcstrings: ${key}`);
    assert.equal(Object.hasOwn(catalogs.en, key), true, `missing desktop key in merged en: ${key}`);
    for (const locale of SUPPORTED_LOCALES) {
      const t = createTranslator(locale);
      assert.equal(t(key), desktopEn[key], `${locale} fallback mismatch for ${key}`);
    }
  }
  const missingKey = "nonexistent.desktop.key %@";
  for (const locale of SUPPORTED_LOCALES) {
    assert.equal(createTranslator(locale)(missingKey, "42"), "nonexistent.desktop.key 42");
  }
});

test("screens render in English, Japanese and French with English fallback for desktop-only strings", async (t) => {
  const reactUrl = import.meta.resolve("react");
  const jsxUrl = import.meta.resolve("react/jsx-runtime");
  const coreUrl = new URL("./core.ts", import.meta.url).href;
  const i18nUrl = transpileDataUrl(new URL("./index.ts", import.meta.url), [
    [/from "react"/g, `from "${reactUrl}"`],
    [/from "\.\/core"/g, `from "${coreUrl}"`],
  ]);
  const apiStubUrl = `data:text/javascript,${encodeURIComponent(
    [
      "export const command = () => Promise.resolve();",
      "export const fetchAttachment = () => Promise.resolve();",
      "export const openAttachment = () => Promise.resolve(true);",
      "export const readAttachmentPreview = () => Promise.resolve({ local: false });",
      "export const saveAttachmentAs = () => Promise.resolve('cancelled');",
      "export const pickAttachments = () => Promise.resolve({ staged: [], errors: [] });",
      "export const stageDroppedAttachments = () => Promise.resolve({ staged: [], errors: [] });",
      "export const stagePastedAttachment = () => Promise.resolve({});",
      "export const discardStagedAttachment = () => Promise.resolve();",
      "export const sendAttachments = () => Promise.resolve();",
      "export const onAttachmentDrag = () => () => {};",
    ].join("\n"),
  )}`;
  const sharedLabelsUrl = transpileDataUrl(
    new URL("../components/shared/labels.ts", import.meta.url),
    [[/from "react"/g, `from "${reactUrl}"`]],
  );
  const clientUiUrl = transpileDataUrl(
    new URL("../components/shared/ClientUI.tsx", import.meta.url),
    [
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "react"/g, `from "${reactUrl}"`],
      [/from "\.\/labels"/g, `from "${sharedLabelsUrl}"`],
    ],
  );
  const pairingQrUrl = transpileDataUrl(
    new URL("../components/shared/PairingQr.tsx", import.meta.url),
    [
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "react"/g, `from "${reactUrl}"`],
      [/from "\.\/labels"/g, `from "${sharedLabelsUrl}"`],
    ],
  );
  const localizedSharedUrl = transpileDataUrl(
    new URL("../components/LocalizedShared.tsx", import.meta.url),
    [
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
      [/from "\.\/shared\/labels"/g, `from "${sharedLabelsUrl}"`],
    ],
  );
  const formatLocaleUrl = formatLocaleModuleUrl();
  const pairingUrl = transpileDataUrl(
    new URL("../screens/Pairing.tsx", import.meta.url),
    [
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "react"/g, `from "${reactUrl}"`],
      [/from "\.\.\/api"/g, `from "${apiStubUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
      [/from "\.\.\/components\/LocalizedShared"/g, `from "${localizedSharedUrl}"`],
      [/from "\.\.\/components\/shared\/ClientUI"/g, `from "${clientUiUrl}"`],
      [/from "\.\.\/components\/shared\/PairingQr"/g, `from "${pairingQrUrl}"`],
    ],
  );
  const hostLogicUrl = new URL("../screens/hostLogic.ts", import.meta.url).href;
  const hostUrl = transpileDataUrl(
    new URL("../screens/Host.tsx", import.meta.url),
    [
      [/^import "\.\/host\.css";$/m, ""],
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "react"/g, `from "${reactUrl}"`],
      [/from "\.\.\/api"/g, `from "${apiStubUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
      [/from "\.\.\/formatLocale"/g, `from "${formatLocaleUrl}"`],
      [/from "\.\/hostLogic"/g, `from "${hostLogicUrl}"`],
    ],
  );
  const automationUrl = new URL("../screens/automation.ts", import.meta.url).href;
  const cronsUrl = transpileDataUrl(
    new URL("../screens/Crons.tsx", import.meta.url),
    [
      [/^import "\.\/crons\.css";$/m, ""],
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "react"/g, `from "${reactUrl}"`],
      [/from "\.\.\/api"/g, `from "${apiStubUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
      [/from "\.\.\/formatLocale"/g, `from "${formatLocaleUrl}"`],
      [/from "\.\.\/components\/shared\/ClientUI"/g, `from "${clientUiUrl}"`],
      [/from "\.\/automation"/g, `from "${automationUrl}"`],
    ],
  );
  const searchUrl = new URL("../screens/search.ts", import.meta.url).href;
  const listUrl = transpileDataUrl(
    new URL("../screens/List.tsx", import.meta.url),
    [
      [/^import "\.\.\/components\/conversations\.css";$/m, ""],
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "react"/g, `from "${reactUrl}"`],
      [/from "\.\.\/api"/g, `from "${apiStubUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
      [/from "\.\.\/formatLocale"/g, `from "${formatLocaleUrl}"`],
      [/from "\.\/Crons"/g, `from "${cronsUrl}"`],
      [/from "\.\/search"/g, `from "${searchUrl}"`],
    ],
  );
  const addDeviceUrl = new URL("../screens/addDevice.ts", import.meta.url).href;
  const devicesUrl = transpileDataUrl(
    new URL("../screens/Devices.tsx", import.meta.url),
    [
      [/^import "\.\/devices\.css";$/m, ""],
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "react"/g, `from "${reactUrl}"`],
      [/from "\.\.\/api"/g, `from "${apiStubUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
      [/from "\.\.\/formatLocale"/g, `from "${formatLocaleUrl}"`],
      [/from "\.\.\/components\/LocalizedShared"/g, `from "${localizedSharedUrl}"`],
      [/from "\.\.\/components\/shared\/PairingQr"/g, `from "${pairingQrUrl}"`],
      [/from "\.\/addDevice"/g, `from "${addDeviceUrl}"`],
    ],
  );
  const settingsFileUrl = new URL("../screens/Settings.tsx", import.meta.url);
  const settingsUrl = transpileDataUrl(
    settingsFileUrl,
    [
      [/^import "\.\/settings\.css";$/m, ""],
      [/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`],
      [/from "react"/g, `from "${reactUrl}"`],
      [/from "\.\.\/i18n"/g, `from "${i18nUrl}"`],
      [/import\.meta\.url/g, JSON.stringify(settingsFileUrl.href)],
    ],
  );

  const { I18nProvider } = await import(i18nUrl);
  const { Pairing } = await import(pairingUrl);
  const { Host } = await import(hostUrl);
  const { Crons } = await import(cronsUrl);
  const { List } = await import(listUrl);
  const { Devices } = await import(devicesUrl);
  const { Settings } = await import(settingsUrl);
  const act = () => {};

  const renderAll = (locale: Locale) => renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale },
      createElement(Pairing, { pairing: { state: "unpaired" }, act }),
      createElement(Pairing, { pairing: { state: "confirming", fingerprint: "AA BB", relayHost: "relay.example" }, act }),
      createElement(Host, { host: { connected: true, relay: "relay.example", fingerprint: "AA BB", signIn: [] }, status: null }),
      createElement(Crons, {
        crons: { jobs: [{ id: "j1", name: "Morning", enabled: true, schedule: { kind: "daily", hour: 9, minute: 0 }, scheduleText: "0 9 * * *", nextRunAt: null, lastRunAt: null, lastStatus: "ok", lastError: null, convId: null }], error: null },
        ready: true,
        offline: "",
        open: () => {},
        edit: () => {},
        act,
        header: { navigation: null, actions: null },
      }),
      createElement(List, { conversations: [], act, automations: { current: false, show: () => {} } }),
      createElement(Devices, {
        view: { available: true, inviteAvailable: true, ready: true, roster: 1, answered: 1, complete: true, devices: [{ id: "d1", name: "Mac", pairedAt: 0, push: true, current: true }], error: null, invite: null, invitePending: false, inviteAsked: 0, revoke: null, unconfirmed: [] },
        act,
      }),
      createElement(Settings, {}),
    ),
  );

  const enHtml = renderAll("en");
  assert.match(enHtml, /Scan QR Code/);
  assert.match(enHtml, /Connect to your Mac/);
  assert.match(enHtml, /Automations/);
  assert.match(enHtml, /New Conversation/);
  assert.match(enHtml, /No conversations yet\./);
  assert.match(enHtml, /Paired Devices/);
  assert.match(enHtml, /General settings will appear here\./);
  assert.match(enHtml, /No sign-in problems found\./);

  const jaHtml = renderAll("ja");
  assert.match(jaHtml, /QR コードをスキャン/);
  assert.match(jaHtml, /自動化/);
  assert.match(jaHtml, /新しい会話/);
  assert.match(jaHtml, /ペアリング済みのデバイス/);
  assert.match(jaHtml, /サインインの問題は見つかりませんでした。/);
  assert.match(jaHtml, /Connect to your Mac/);
  assert.match(jaHtml, /General settings will appear here\./);

  const frHtml = renderAll("fr");
  assert.match(frHtml, /Scanner le code QR/);
  assert.match(frHtml, /Automatisations/);
  assert.match(frHtml, /Nouvelle conversation/);
  assert.match(frHtml, /Appareils jumelés/);
  assert.match(frHtml, /Général/);
  assert.match(frHtml, /Connect to your Mac/);

  const { PairingMethods } = await import(pairingQrUrl);
  const { ComposerFields, FingerprintConfirmation, PairLinkForm, TextMessage } = await import(clientUiUrl);
  const { setLocale } = await import(i18nUrl);
  const methodProps = { onMode: () => {}, onScan: async () => true, receiver: null, showHint: "show", scanHint: "scan", focusPaste: () => {} };
  let browserHtml: string;
  try {
    setLocale("ja");
    browserHtml = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(PairingMethods, { ...methodProps, mode: null }),
        createElement(PairingMethods, { ...methodProps, mode: "scan" }),
        createElement(PairingMethods, { ...methodProps, mode: "show", receiver: { link: "x", expiresAt: 0 } }),
        createElement(PairLinkForm, { inputId: "pair-link", label: "Pairing link", rows: 1, continueLabel: "Continue", heading: "Connect to your Mac", description: "d" }),
        createElement(FingerprintConfirmation, { fingerprint: "AA BB", confirmLabel: "Pair" }),
        createElement(ComposerFields, { rows: 1, label: "Message", sendLabel: "Send" }),
        createElement(TextMessage, { kind: "user", text: "hi" }),
        createElement(TextMessage, { kind: "agent", text: "hello" }),
      ),
    );
  } finally {
    setLocale(null);
  }
  assert.match(browserHtml, /<button type="button">Scan QR code<\/button><button type="button">Show QR code<\/button>/);
  assert.match(browserHtml, /<h1 tabindex="-1">Scan QR code<\/h1>/);
  assert.match(browserHtml, /<h1 tabindex="-1">Show QR code<\/h1>/);
  assert.match(browserHtml, /aria-label="QR pairing"/);
  assert.match(browserHtml, /aria-label="Scan an invitation"/);
  assert.match(browserHtml, /aria-label="Show a pairing request"/);
  assert.match(browserHtml, /Opening your camera…/);
  assert.match(browserHtml, /aria-label="Camera preview"/);
  assert.match(browserHtml, /Choose QR image/);
  assert.match(browserHtml, /This code expired\./);
  assert.match(browserHtml, /Get a new QR code/);
  assert.match(browserHtml, /Paste invite link instead/);
  assert.match(browserHtml, /Step 1 of 2/);
  assert.match(browserHtml, /Step 2 of 2/);
  assert.match(browserHtml, /Confirm host fingerprint/);
  assert.match(browserHtml, />Cancel</);
  assert.match(browserHtml, /placeholder="Write a message…"/);
  assert.match(browserHtml, /<span class="speaker">You<\/span>/);
  assert.match(browserHtml, /<span class="speaker">Yorozu<\/span>/);

  for (const file of ["ClientUI.tsx", "PairingQr.tsx", "labels.ts"]) {
    const source = readFileSync(new URL(`../components/shared/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /i18n/, `${file} must not import the desktop i18n runtime`);
  }

  await t.test("sidebar renders unread and attention in all shipped locales", () => {
    const conversations = [
      { convId: "a", title: "Alpha", unread: true },
      { convId: "b", title: "Beta", unread: true, needsAttention: true },
      { convId: "c", title: "Gamma", unread: false, needsAttention: true },
      { convId: "d", title: "Delta" },
    ];
    for (const locale of SUPPORTED_LOCALES) {
      const html = renderToStaticMarkup(createElement(I18nProvider, { locale },
        createElement(List, { conversations, activeId: "d", act }),
      ));
      const rows = [...html.matchAll(/<button class="conv-item"([^>]*)>(.*?)<\/button>/g)];
      assert.equal(rows.length, conversations.length, locale);
      for (const [index, [, attributes, body]] of rows.entries()) {
        const { title, unread, needsAttention } = conversations[index]!;
        const label = `${locale}: ${title}`;
        assert.ok(attributes.includes(`title="${title}"`), label);
        assert.equal(attributes.includes('aria-current="true"'), index === 3, label);
        assert.ok(attributes.includes('aria-haspopup="menu"'), label);
        const status = needsAttention ? "Needs attention" : unread ? "Unread" : undefined;
        const dots = [...body.matchAll(/<span class="([^"]+)" role="img" aria-label="([^"]+)"/g)];
        assert.deepEqual(dots.map(([, className, name]) => [className, name]), status
          ? [[needsAttention ? "attention-dot" : "unread-dot", catalogs[locale][status]]]
          : [], label);
        const titleClass = unread ? "conv-title unread" : "conv-title";
        assert.ok(body.includes(`<span class="${titleClass}">${title}</span>`), label);
      }
    }
  });

  await t.test("sidebar renders exactly one localized New Conversation button throughout search", () => {
    const conversations = [{ convId: "a", title: "Recent conversation" }];
    const query = "match";
    const noResults: SearchResults = { query, truncated: false, groups: [] };
    const matches: SearchResults = {
      ...noResults,
      groups: [{
        convId: "b",
        title: "Matched conversation",
        archived: false,
        hits: [{ convId: "b", messageId: "m1", ts: 0, snippet: "A match", highlights: [[2, 7]] }],
      }],
    };
    const failures: string[] = [];
    for (const locale of SUPPORTED_LOCALES) {
      const translate = createTranslator(locale);
      const recent = '<span class="conv-title">Recent conversation</span>';
      const cases = [
        { state: "empty query", query: "", expected: recent },
        { state: "whitespace query", query: "  ", expected: recent },
        { state: "quoted empty query", query: '""', expected: recent },
        { state: "searching", query, expected: `<p role="status">${translate("Searching…")}</p>` },
        { state: "no results", query, search: noResults, expected: `<h2>${translate("No Results for “%@”", query)}</h2>` },
        { state: "matched results", query, search: matches, expected: `aria-label="${translate("Search results")}"` },
      ];
      for (const scenario of cases) {
        const label = `${locale} / ${scenario.state}`;
        const html = renderToStaticMarkup(createElement(I18nProvider, { locale },
          createElement(List, { conversations, act, field: { query: scenario.query, setQuery: () => {} }, search: scenario.search }),
        ));
        assert.ok(html.includes(scenario.expected), label);
        assert.equal(html.includes(recent), scenario.expected === recent, label);
        if (scenario.search === matches) {
          assert.ok(html.includes("Matched conversation"), label);
          assert.ok(html.includes("<mark>match</mark>"), label);
        }
        const buttons = [...html.matchAll(/<button class="new-chat"[^>]*>(.*?)<\/button>/g)];
        const expected = `<span aria-hidden="true">＋</span> ${catalogs[locale]["New Conversation"]}`;
        if (buttons.length !== 1 || buttons[0]?.[1] !== expected) {
          failures.push(`${label}: found ${buttons.length} New Conversation buttons, expected one with the localized label`);
        }
      }
    }
    assert.deepEqual(failures, []);
  });
});

function formatLocaleModuleUrl(): string {
  return transpileDataUrl(new URL("../formatLocale.ts", import.meta.url), [
    [/from "\.\/i18n\/core"/g, `from "${new URL("./core.ts", import.meta.url).href}"`],
  ]);
}

test("formatLocale keeps the user's region for the active language and ignores other languages", async () => {
  const { formatLocale } = await import(formatLocaleModuleUrl());
  assert.equal(formatLocale("en", ["en-GB", "en-US"]), "en-GB");
  assert.equal(formatLocale("ja", ["en-GB", "ja-JP"]), "ja-JP");
  assert.equal(formatLocale("ja", ["en-GB"]), "ja");
  assert.equal(formatLocale("en", ["sv-SE"]), "en");
  assert.equal(formatLocale("zh-Hant", ["zh-CN", "zh-HK"]), "zh-HK");
  assert.equal(formatLocale("pt-BR", ["pt-PT"]), "pt-PT");
  assert.equal(formatLocale("en", ["not a tag", ""]), "en");
  const time = (locale: string) =>
    new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(Date.UTC(1970, 0, 1, 17, 0));
  assert.equal(time(formatLocale("en", ["en-GB"])), "17:00");
});

test("Version unavailable resolves through the desktop English catalog and falls back to English elsewhere", () => {
  const key = "Version unavailable";
  const desktopEn = JSON.parse(readFileSync(new URL("./desktop/en.json", import.meta.url), "utf8")) as Record<string, string>;
  assert.equal(desktopEn[key], "Version unavailable");
  assert.equal(Object.hasOwn(catalogs.en, key), true);
  assert.equal(createTranslator("en")(key), "Version unavailable");
  for (const locale of SUPPORTED_LOCALES) {
    if (locale === DEFAULT_LOCALE) continue;
    const withoutKey: Partial<Record<Locale, Catalog>> = { en: { [key]: catalogs.en[key] }, [locale]: {} };
    assert.equal(createTranslator(locale, withoutKey)(key), "Version unavailable");
  }

  const settings = readFileSync(new URL("../screens/Settings.tsx", import.meta.url), "utf8");
  assert.match(settings, /: t\("Version unavailable"\)\}/);
  assert.doesNotMatch(settings.replaceAll('t("Version unavailable")', ""), /Version unavailable/);
});

const MAC_PAIRING_DESKTOP_KEYS: Record<string, string[]> = {
  "../screens/Devices.tsx": [
    "This app uses the Yorozu Mac app’s pairing. Forget clears only this app’s copy. Revoke removes the shared device on the host and signs out both apps.",
    "Clears this app’s copy of the pairing and cached chats here. The Yorozu Mac app stays paired, and its device stays listed on the host.",
    "Revoke access for both Yorozu apps?",
    "This app uses the Yorozu Mac app’s pairing, so revoking it signs out both apps. Once the host confirms, the pairing and cached chats here are cleared, and the Mac app has to pair again.",
  ],
  "../../src-tauri/src/local_network.rs": [
    "Couldn’t open Privacy › Local Network. Open System Settings › Privacy & Security › Local Network.",
  ],
};

const SWIFT_KEYS: Record<string, string[]> = {
  "../screens/Status.tsx": ["Retry"],
  "../screens/Pairing.tsx": ["Continue", "Finding the Gateway…", "Pair with the Gateway on this Mac"],
  "../screens/localNetworkLogic.ts": [
    "Connect directly on Wi-Fi?",
    "When this device and your host are on the same network, Yorozu can talk to the host directly. It’s faster, and keeps working when the relay is slow. Messages stay end-to-end encrypted either way.",
    "macOS may ask for Local Network access next.",
    "Continue",
    "Not Now",
    "Direct on Local Network",
    "Local Network access is off for Yorozu, so it connects through the relay or Tailscale.",
    "Open Privacy › Local Network",
    "Connects straight to your host when both are on the same network. Messages stay end-to-end encrypted.",
  ],
  "../screens/hostLogic.ts": ["Direct (Wi-Fi)", "Direct (local network)", "Direct (Tailscale)", "Direct (this Mac)", "Relay"],
};

const translated = (key: string) => [JSON.stringify(key), `'${key}'`, `\`${key}\``].map(literal => `t(${literal})`);

test("Mac pairing, Local Network and route strings resolve in English to the text they had as literals", () => {
  const xcstringsEn = JSON.parse(readFileSync(new URL("./en.json", import.meta.url), "utf8")) as Record<string, unknown>;
  const desktopEn = JSON.parse(readFileSync(new URL("./desktop/en.json", import.meta.url), "utf8")) as Record<string, string>;
  const en = createTranslator("en");
  const ja = createTranslator("ja");
  for (const key of Object.values(MAC_PAIRING_DESKTOP_KEYS).flat()) {
    assert.equal(desktopEn[key], key, `desktop catalog lacks ${key}`);
    assert.equal(Object.hasOwn(xcstringsEn, key), false, `${key} already ships from the Swift catalog`);
    assert.equal(en(key), key);
    assert.equal(ja(key), key);
  }
  for (const key of Object.values(SWIFT_KEYS).flat()) {
    assert.equal(xcstringsEn[key], key, `Swift catalog lacks ${key}`);
    assert.equal(Object.hasOwn(desktopEn, key), false, `${key} duplicated in the desktop catalog`);
    assert.equal(en(key), key);
    assert.notEqual(ja(key), key, `${key} has no Japanese translation`);
  }
});

test("the Mac pairing, Devices, Status and Local Network sources keep no raw literal of the localized strings", () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  for (const [file, keys] of Object.entries({ ...MAC_PAIRING_DESKTOP_KEYS, "../screens/localNetworkLogic.ts": SWIFT_KEYS["../screens/localNetworkLogic.ts"] })) {
    if (file.endsWith(".rs")) continue;
    let source = read(file);
    for (const key of keys) {
      const calls = translated(key).filter(call => source.includes(call));
      assert.equal(calls.length, 1, `${file} must translate ${key}`);
      source = source.replaceAll(calls[0], "");
    }
    for (const key of keys) assert.equal(source.includes(key), false, `${file} keeps a raw ${key}`);
  }
  const pairing = read("../screens/Pairing.tsx");
  assert.match(pairing, /\{findingLocalHost \? t\("Finding the Gateway…"\) : t\("Pair with the Gateway on this Mac"\)\}/);
  assert.doesNotMatch(pairing, />[^<>{}]*[A-Za-z][^<>{}]*<\/(h1|p|button)>/);
  const devices = read("../screens/Devices.tsx");
  assert.doesNotMatch(devices, /imported\s*\? "/);
  const status = read("../screens/Status.tsx");
  assert.match(status, /snapshot\.replaced && <button[^\n]*>\{t\("Retry"\)\}<\/button>/);
  assert.doesNotMatch(status, />Retry</);
  assert.match(read("../App.tsx"), /snapshot\.replaced && [^\n]*>\{t\("Retry"\)\}<\/button>/);
  const localNetwork = read("../screens/LocalNetwork.tsx");
  assert.match(localNetwork, /explainerCopy\(t\)/);
  assert.match(localNetwork, /footer\(view, t\)/);
  assert.match(localNetwork, /toggleLabel\(t\)/);
  assert.match(read("../screens/hostLogic.ts"), /t \? t\(routeLabels\[route\]\) : routeLabels\[route\]/);
  const tauri = read("../../src-tauri/src/local_network.rs");
  assert.match(tauri, /Err\(i18n::t\(OPEN_FAILED\)\.to_owned\(\)\)/);
  assert.equal(tauri.split(MAC_PAIRING_DESKTOP_KEYS["../../src-tauri/src/local_network.rs"][0]).length, 2);
});

test("I18nProvider is mounted once at each React root and nowhere below it", () => {
  const srcUrl = new URL("../", import.meta.url);
  const roots: Record<string, string> = { "main.tsx": "App", "settings.tsx": "Settings" };
  for (const [file, component] of Object.entries(roots)) {
    const source = readFileSync(new URL(file, srcUrl), "utf8").replace(/\s+/g, "");
    assert.ok(
      source.includes(
        `createRoot(document.getElementById("root")!).render(<StrictMode><I18nProvider><${component}/></I18nProvider></StrictMode>,);`,
      ),
      `${file} must render <${component} /> inside a root I18nProvider`,
    );
  }
  const sources = readdirSync(srcUrl, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /\.tsx?$/.test(file) && !file.endsWith(".test.ts"))
    .map((file) => [file, readFileSync(new URL(file, srcUrl), "utf8")] as const);
  const filesMatching = (pattern: RegExp) => sources.filter(([, source]) => pattern.test(source)).map(([file]) => file).sort();
  assert.deepEqual(filesMatching(/createRoot\(/), Object.keys(roots).sort());
  assert.deepEqual(filesMatching(/<I18nProvider\b/), Object.keys(roots).sort());
});
