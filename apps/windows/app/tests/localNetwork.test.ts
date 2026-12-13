import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { HostView } from "../src/api.ts";
import { routeLabel, routeLabels } from "../src/screens/hostLogic.ts";
import { decide, explainerCopy, footer, toggle, toggleLabel } from "../src/screens/localNetworkLogic.ts";
import { createTranslator } from "../src/i18n/core.ts";

const en = createTranslator("en");
const ja = createTranslator("ja");

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const recorder = () => {
  const calls: unknown[][] = [];
  return { calls, run: async (...call: unknown[]) => { calls.push(call); } };
};

test("the explainer says what the Swift sheet says", () => {
  assert.deepEqual(explainerCopy(en), {
    title: "Connect directly on Wi-Fi?",
    body: "When this device and your host are on the same network, Yorozu can talk to the host directly. It’s faster, and keeps working when the relay is slow. Messages stay end-to-end encrypted either way.",
    prompt: "macOS may ask for Local Network access next.",
    continue: "Continue",
    notNow: "Not Now",
  });
});

test("the explainer, the toggle, its footers and the route follow the locale", () => {
  assert.deepEqual(explainerCopy(ja), {
    title: ja("Connect directly on Wi-Fi?"),
    body: ja("When this device and your host are on the same network, Yorozu can talk to the host directly. It’s faster, and keeps working when the relay is slow. Messages stay end-to-end encrypted either way."),
    prompt: ja("macOS may ask for Local Network access next."),
    continue: ja("Continue"),
    notNow: ja("Not Now"),
  });
  assert.equal(explainerCopy(ja).title, "Wi-Fi で直接接続しますか？");
  assert.equal(toggleLabel(ja), "ローカルネットワークで直接接続");
  assert.deepEqual(footer({ allowed: true, denied: true, explainer: false }, ja), {
    text: "Yorozu のローカルネットワークへのアクセスがオフのため、リレーまたは Tailscale 経由で接続します。",
    open: "プライバシー › ローカルネットワークを開く",
  });
  assert.equal(footer({ allowed: true, denied: false, explainer: false }, ja).text, ja("Connects straight to your host when both are on the same network. Messages stay end-to-end encrypted."));
  const host: HostView = { connected: true, relay: "relay.example", fingerprint: "0000" };
  assert.equal(routeLabel(host, "wifi", ja), "直接（Wi-Fi）");
  assert.equal(routeLabel(host, "localNetwork", ja), "直接（ローカルネットワーク）");
  assert.equal(routeLabel(host, "tailscale", ja), "直接（Tailscale）");
  assert.equal(routeLabel(host, "thisMac", ja), "直接（この Mac）");
  assert.equal(routeLabel(host, "relay", ja), ja("Relay"));
  for (const route of ["wifi", "localNetwork", "tailscale", "thisMac", "relay"] as const) {
    assert.equal(routeLabel(host, route, en), routeLabels[route]);
  }
});

test("Continue allows the local network and Not Now only marks it explained", async () => {
  const yes = recorder();
  await decide("continue", yes.run);
  assert.deepEqual(yes.calls, [["set_local_network", { allowed: true }]]);
  const later = recorder();
  await decide("notNow", later.run);
  assert.deepEqual(later.calls, [["explain_local_network"]]);
});

test("the toggle turns Direct on Local Network on and off", async () => {
  const { calls, run } = recorder();
  await toggle(true, run);
  await toggle(false, run);
  assert.deepEqual(calls, [["set_local_network", { allowed: true }], ["set_local_network", { allowed: false }]]);
});

test("the toggle and its footers use the Swift Settings wording", () => {
  const fine = { text: "Connects straight to your host when both are on the same network. Messages stay end-to-end encrypted." };
  assert.equal(toggleLabel(en), "Direct on Local Network");
  assert.deepEqual(footer({ allowed: true, denied: false, explainer: false }, en), fine);
  assert.deepEqual(footer({ allowed: true, denied: true, explainer: false }, en), {
    text: "Local Network access is off for Yorozu, so it connects through the relay or Tailscale.",
    open: "Open Privacy › Local Network",
  });
  assert.deepEqual(footer({ allowed: false, denied: true, explainer: false }, en), fine);
  assert.deepEqual(footer({ allowed: false, denied: false, explainer: false }, en), fine);
});

test("route labels match the Swift connection routes", () => {
  assert.deepEqual(routeLabels, {
    wifi: "Direct (Wi-Fi)", localNetwork: "Direct (local network)", tailscale: "Direct (Tailscale)", thisMac: "Direct (this Mac)", relay: "Relay",
  });
  const host: HostView = { connected: true, relay: "relay.example", fingerprint: "0000" };
  assert.equal(routeLabel(host, "wifi"), "Direct (Wi-Fi)");
  assert.equal(routeLabel(host), "Relay");
  assert.equal(routeLabel({ ...host, connected: false }, "wifi"), null);
});

test("the toggle and the explainer are absent without the core's localNetwork view and present with it", () => {
  const app = read("../src/App.tsx");
  const lines = (tag: string) => app.split("\n").filter(line => line.includes(tag)).map(line => line.trim());
  assert.deepEqual(lines("<LocalNetworkToggle"), ["{snapshot.localNetwork && <LocalNetworkToggle view={snapshot.localNetwork} act={act} />}"]);
  assert.deepEqual(lines("<LocalNetworkExplainer"), ["<LocalNetworkExplainer due={!!snapshot.localNetwork?.explainer} act={act} />"]);
  assert.match(read("../src/api.ts"), /^  localNetwork\?: LocalNetworkView;$/m);
  const ui = app + read("../src/screens/LocalNetwork.tsx") + read("../src/screens/localNetworkLogic.ts");
  assert.doesNotMatch(ui, /direct_?enabled/i);
});

test("the explainer and the toggle are wired into the main window", () => {
  const app = read("../src/App.tsx");
  assert.match(app, /<LocalNetworkExplainer due=\{!!snapshot\.localNetwork\?\.explainer\} act=\{act\} \/>/);
  const dialog = app.slice(app.indexOf('className="settings-dialog"'), app.lastIndexOf("</dialog>"));
  assert.match(dialog, /<Host host=\{snapshot\.host\} status=\{snapshot\.status\} via=\{snapshot\.route\} \/>/);
  assert.match(dialog, /\{snapshot\.localNetwork && <LocalNetworkToggle view=\{snapshot\.localNetwork\} act=\{act\} \/>\}/);
  const view = read("../src/screens/LocalNetwork.tsx");
  assert.match(view, /role="switch" checked=\{view\.allowed\}/);
  assert.match(view, /command\("open_local_network_settings"\)/);
  assert.match(view, /onClose=\{\(\) => \{ if \(!decided\.current\) act\(decide\("notNow", command\)\); \}\}/);
});
