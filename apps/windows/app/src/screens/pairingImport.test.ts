import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const pairing = readFileSync(new URL("./Pairing.tsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const devices = readFileSync(new URL("./Devices.tsx", import.meta.url), "utf8");
const status =readFileSync(new URL("./Status.tsx", import.meta.url), "utf8");

test("Pairing screen shows the import card before interactive Keychain read and notes Allow is enough", () => {
  assert.match(pairing, /pairing\.state === "importOffer"/);
  assert.match(pairing, /pairing\.state === "importing"/);
  assert.match(pairing, /Use your Mac app's pairing\?/);
  assert.match(pairing, /macOS will ask you to allow it\./);
  assert.match(pairing, /"Allow" once is enough/);
  assert.match(pairing, /command\("import_pairing"\)/);
  assert.match(pairing, /command\("skip_import"\)/);
  assert.match(pairing, /Pair as a new device instead/);
});

test("New-device pairing screen offers on-demand Mac import retry only when available", () => {
  assert.match(pairing, /!mode && canImportMacPairing/);
  assert.match(pairing, /Use Mac app's pairing/);
  assert.match(app, /canImportMacPairing=\{!!snapshot\.canImportMacPairing\}/);
});

test("New-device pairing screen offers Pair with this Mac and shows the search in progress", () => {
  assert.match(pairing, /!mode && canPairWithThisMac/);
  assert.match(pairing, /command\("pair_with_this_mac"\)/);
  assert.match(pairing, /Pair with the Gateway on this Mac/);
  assert.match(pairing, /disabled=\{findingLocalHost\}/);
  assert.match(app, /canPairWithThisMac=\{snapshot\.canPairWithThisMac\}/);
});

test("Devices warns that revoking an imported pairing signs out both apps and that Forget keeps the host entry", () => {
  assert.match(app, /imported=\{!!snapshot\.importedPairing\}/);
  assert.match(devices, /imported \? "Revoke access for both Yorozu apps\?"/);
  assert.match(devices, /revoking it signs out both apps/);
  assert.match(devices, /Revoke removes the shared device on the host and signs out both apps\./);
  assert.match(devices, /The Yorozu Mac app stays paired, and its device stays listed on the host\./);
  assert.match(devices, /Revoke this device’s access\?/);
});

test("4102 replaced state shows the in-use banner and Retry control", () => {
  assert.match(app, /snapshot\.replaced/);
  assert.match(app, /command\("retry_connection"\)/);
  assert.match(status, /snapshot\.replaced/);
  assert.match(status, /Retry/);
});
