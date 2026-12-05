import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { HostView } from "../api.ts";
import { bannerProviders, command, copy, routeLabel, statusLabel } from "./hostLogic.ts";

const host = (over: Partial<HostView> = {}): HostView => ({ connected: true, relay: "relay.example", fingerprint: "0000", ...over });
const openai = { id: "openai", status: "expired" as const };

test("an open session reads Connected with the Relay route", () => {
  assert.equal(statusLabel(host(), null), "Connected");
  assert.equal(routeLabel(host()), "Relay");
});

test("a reconnecting session shows the outage text and no route", () => {
  const down = host({ connected: false });
  assert.equal(statusLabel(down, "Connecting…"), "Connecting…");
  assert.equal(statusLabel(down, "Your host is offline."), "Your host is offline.");
  assert.equal(statusLabel(down, null), "Offline");
  assert.equal(routeLabel(down), null);
});

test("the banner follows the dismissal's expiry", () => {
  assert.deepEqual(bannerProviders(host({ signIn: [openai] }), 1000), [openai]);
  assert.deepEqual(bannerProviders(host({ signIn: [openai], signInHiddenUntil: 2000 }), 1000), []);
  assert.deepEqual(bannerProviders(host({ signIn: [openai], signInHiddenUntil: 2000 }), 2000), [openai]);
  assert.deepEqual(bannerProviders(host({ signIn: [] }), 1000), []);
  assert.deepEqual(bannerProviders(undefined, 1000), []);
});

test("the copied command is the local one", () => {
  assert.equal(command(openai), "openclaw models auth login --provider openai");
});

test("eight providers at the minimum window height leave the chat most of the window", () => {
  const css = readFileSync(new URL("./host.css", import.meta.url), "utf8");
  const rule = (selector: string) => css.match(new RegExp(`^${selector.replace(".", "\\.")} \\{([^}]*)\\}`, "m"))?.[1] ?? "";
  const minHeight = JSON.parse(readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8")).app.windows[0].minHeight;
  const banner = rule(".sign-in-banner");
  assert.match(banner, /flex: none;/);
  const vh = Number(banner.match(/max-height: (\d+)vh;/)?.[1]);
  assert.ok(vh > 0 && (minHeight * vh) / 100 <= minHeight / 3, `banner may take ${vh}vh of ${minHeight}px`);
  assert.match(banner, /overflow-y: auto;/);
  assert.doesNotMatch(css, /\.sign-in-banner-list/);
  assert.doesNotMatch(rule(".sign-in-banner-head"), /overflow|max-height/);
  assert.match(rule(".sign-in-banner-head p"), /min-width: 0;.*overflow-wrap: anywhere;/);
  const tsx = readFileSync(new URL("./Host.tsx", import.meta.url), "utf8");
  const start = tsx.indexOf('<div className="sign-in-banner"');
  const markup = tsx.slice(start, tsx.indexOf("</div>;\n}", start));
  assert.match(markup, /providers\.map\(p => <ProviderRow/);
  assert.doesNotMatch(markup, /className="[^"]*(list|scroll)/);
});

test("eight long provider ids stay reachable with the chats list open", () => {
  const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
  const dialog = app.slice(app.indexOf('id="win-mobile-chats"'), app.indexOf("</dialog>", app.indexOf('id="win-mobile-chats"')));
  assert.match(dialog, /<SignInBanner snapshot=\{snapshot\} act=\{act\} \/>/);
  const main = app.slice(app.indexOf("<main>"), app.indexOf('<div className="chat">'));
  assert.match(main, /<SignInBanner snapshot=\{snapshot\} act=\{act\} \/>/);
  const ids = Array.from({ length: 8 }, (_, i) => `${String(i)}${"p".repeat(63)}`);
  const signIn = ids.map(id => ({ id, status: "expired" as const }));
  assert.deepEqual(bannerProviders(host({ signIn }), 0).map(p => p.id), ids);
});

test("a rejected clipboard write reports failure", async () => {
  let got = "";
  assert.equal(await copy("x", async t => { got = t; }), true);
  assert.equal(got, "x");
  assert.equal(await copy("x", () => Promise.reject(new Error("denied"))), false);
  assert.equal(await copy("x", () => { throw new Error("no clipboard"); }), false);
});
