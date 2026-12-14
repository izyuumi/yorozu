import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

const pairing = readFileSync(new URL("./Pairing.tsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const devices = readFileSync(new URL("./Devices.tsx", import.meta.url), "utf8");
const api = readFileSync(new URL("../api.ts", import.meta.url), "utf8");
const driver = readFileSync(new URL("../../../core/src/driver.rs", import.meta.url), "utf8");
const status =readFileSync(new URL("./Status.tsx", import.meta.url), "utf8");

test("Mac import waits for a click and sends only the chosen command", async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../..", import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    const { Pairing } = await vite.ssrLoadModule("/src/screens/Pairing.tsx");
    const { I18nProvider } = await vite.ssrLoadModule("/src/i18n/index.ts");
    const skip = "Pair as a new device instead";
    const retry = "Use Mac app's pairing";
    for (const [state, label, expected] of [
      ["importOffer", "Continue", "import_pairing"],
      ["importOffer", skip, "skip_import"],
      ["importing", skip, "skip_import"],
      ["unpaired", retry, "import_pairing"],
    ] as const) {
      await t.test(state + " — " + label, async () => {
        const commands: string[] = [];
        const tasks: Promise<void>[] = [];
        mockIPC((name) => { commands.push(name); });
        const submit = (task: Promise<void>) => { tasks.push(task); };
        const render = (canImportMacPairing: boolean) => act(() => root.render(createElement(I18nProvider, {
          locale: "en",
          children: createElement(Pairing, { pairing: { state }, canImportMacPairing, act: submit }),
        })));
        if (state === "unpaired") {
          await render(false);
          assert.ok(![...document.querySelectorAll("button")].some(button => button.textContent === retry));
        }
        await render(true);
        const buttons = [...document.querySelectorAll("button")];
        if (state === "importOffer") {
          assert.equal(document.querySelector("h1")?.textContent, "Use your Mac app's pairing?");
          assert.match(document.body.textContent, /macOS will ask you to allow it\./);
        } else if (state === "importing") {
          assert.equal(document.querySelector("h1")?.textContent, "Waiting for Keychain access…");
          assert.deepEqual(buttons.map(button => button.textContent), [skip]);
        }
        if (state !== "unpaired") assert.match(document.body.textContent, /"Allow" once is enough/);
        assert.deepEqual(commands, []);
        const button = buttons.find(button => button.textContent === label);
        assert.ok(button);
        await act(() => button.click());
        assert.equal(tasks.length, 1);
        await tasks[0];
        assert.deepEqual(commands, [expected]);
      });
    }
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

test("App passes the Mac import retry flag through to Pairing", () => {
  assert.match(app, /canImportMacPairing=\{!!snapshot\.canImportMacPairing\}/);
});

test("New-device pairing screen offers Pair with this Mac and shows the search in progress", () => {
  assert.match(pairing, /!mode && canPairWithThisMac/);
  assert.match(pairing, /command\("pair_with_this_mac"\)/);
  assert.match(pairing, /Pair with the Gateway on this Mac/);
  assert.match(pairing, /disabled=\{findingLocalHost\}/);
  assert.match(app, /canPairWithThisMac=\{snapshot\.canPairWithThisMac\}/);
});

test("Pair with this Mac is rendered only from the core's snapshot flag, which the core omits while Direct is off", () => {
  assert.equal(pairing.match(/pair_with_this_mac/g)?.length, 1);
  assert.match(pairing, /\{!mode && canPairWithThisMac && \(\s*<div className="import-retry">\s*<button[^\n]*command\("pair_with_this_mac"\)/);
  assert.match(pairing, /canPairWithThisMac=\{!!canPairWithThisMac\}/);
  assert.match(api, /canPairWithThisMac\?: boolean;/);
  assert.doesNotMatch(pairing + app, /DIRECT_ENABLED|directEnabled/i);
  assert.match(driver, /can_pair_with_this_mac =\s*self\.direct\.enabled\(\) && self\.pairing == pairing::State::Unpaired/);
  assert.match(driver, /fn pair_with_this_mac\(&mut self\) \{\s*if !self\.direct\.enabled\(\)/);
});

test("Devices warns that revoking an imported pairing signs out both apps and that Forget keeps the host entry", () => {
  assert.match(app, /imported=\{!!snapshot\.importedPairing\}/);
  assert.match(devices, /imported \? t\("Revoke access for both Yorozu apps\?"\)/);
  assert.match(devices, /revoking it signs out both apps/);
  assert.match(devices, /Revoke removes the shared device on the host and signs out both apps\./);
  assert.match(devices, /The Yorozu Mac app stays paired, and its device stays listed on the host\./);
  assert.match(devices, /Revoke this device’s access\?/);
});

test("4102 replaced state shows the in-use banner and Retry control", () => {
  assert.match(app, /snapshot\.replaced/);
  assert.match(app, /command\("retry_connection"\)/);
  assert.match(status, /snapshot\.replaced/);
  assert.match(status, /t\("Retry"\)/);
});
