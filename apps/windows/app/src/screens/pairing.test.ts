import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const pairing = readFileSync(new URL("./Pairing.tsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const devices = readFileSync(new URL("./Devices.tsx", import.meta.url), "utf8");
const api = readFileSync(new URL("../api.ts", import.meta.url), "utf8");
const status = readFileSync(new URL("./Status.tsx", import.meta.url), "utf8");

test("normal shell setup and invoke routes have no legacy pairing access", () => {
  const shell = readFileSync(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const commands = readFileSync(new URL("../../src-tauri/src/commands.rs", import.meta.url), "utf8");
  assert.doesNotMatch(shell + commands, /with_macos_importer|import_macos|import_pairing|skip_import/);
  assert.doesNotMatch(api + app + pairing, /canImportMacPairing|importOffer|import_pairing|skip_import/);
});

test("New-device pairing screen offers Pair with this Mac and shows the search in progress", () => {
  assert.match(pairing, /!mode && canPairWithThisMac/);
  assert.match(pairing, /command\("pair_with_this_mac"\)/);
  assert.match(pairing, /Pair with the Gateway on this Mac/);
  assert.match(pairing, /disabled=\{findingLocalHost\}/);
  assert.match(app, /canPairWithThisMac=\{snapshot\.canPairWithThisMac\}/);
});

test("Pair with this Mac uses the core's snapshot flag", () => {
  assert.match(pairing, /canPairWithThisMac=\{!!canPairWithThisMac\}/);
  assert.match(api, /canPairWithThisMac\?: boolean;/);
  assert.doesNotMatch(pairing + app, /DIRECT_ENABLED|directEnabled/i);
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
