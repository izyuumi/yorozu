import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Event, Message } from "../src/envelope.ts";
import type { RunRecord } from "../src/ledger.ts";
import "./genui-hooks.ts";
import { host, yorozuRuntime } from "./genui-host.js";

const retry = new URL("../src/retry.ts?signin", import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./retry.js") return next(retry, context);
  return next(specifier, context);
} });
const { handleMessage } = await import("../src/conversation.ts");
const { encodeEvent } = await import("../src/envelope.ts");
const { downgrade } = await import("../src/hub.ts");
const { historyPage } = await import("../src/history.ts");
const { createLedger } = await import("../src/ledger.ts");
const { openLedger } = await import("../src/runs.ts");
const { hostSignInConversationId } = await import("../src/signin.ts");

const url = "https://auth.openai.com/codex/device";
const note = [
  "OpenAI Codex device code", "",
  "Open this URL in your LOCAL browser and enter the code below.",
  `URL: <${url}>`, "Code: ABCD-12345", "Code expires in 15 minutes. Never share it.",
].join("\n");
const signIn = { url, code: "ABCD-12345", expiresIn: 300 };
const heading = "Sign in with OpenAI. Return here after approving access. Send /login cancel to cancel.";
const displayHeading = "Sign in with OpenAI. Return here after approving access. Tap Cancel or send /stop.";
const presentation = { blocks: [
  { type: "text", text: heading },
  { type: "buttons", buttons: [{ label: "Sign in with OpenAI", action: { type: "url", url } }] },
] };
const headingReply = { text: `${heading}\n${url}`, presentation, presentationTextMode: "fallback" };
const block = { kind: "block" };
const message = (text = "/login codex", convId = randomUUID()): Message => ({ convId, messageId: randomUUID(), text });
const replies = () => host.sent.filter((e) => e.kind === "reply");
const dispatches = () => host.calls.filter((e) => e.kind === "dispatch").map((e) => e.messageId);
const forPeer = (event, capabilities: string[]) => downgrade(event, { app: "test", protocolMin: 3, protocolMax: 3, capabilities });
const store = (namespace: string) => yorozuRuntime.getRuntime().state.openKeyedStore({ namespace });

const context = () => {
  const lines: string[] = [];
  let checks = 0;
  const ctx = {
    cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1024,
    presentationSdk: { normalize: (raw: unknown) => raw },
    log: { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) },
    checkAuthHealth: () => { checks++; },
  } as Parameters<typeof handleMessage>[0];
  return { ctx, lines, checks: () => checks };
};

beforeEach(() => {
  host.run = undefined;
  host.register = undefined;
  host.stage = undefined;
  host.sent.length = 0;
  host.notifications.length = 0;
  host.stores.clear();
  host.calls = [];
});

test("host sign-in conversation id matches the app's known answer", () => {
  assert.equal(hostSignInConversationId("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"), "1a643426-acbe-5ade-97a6-91188fd6b61a");
});

test("device-code reply stays readable for legacy peers and strips only the duplicate heading", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const { ctx, lines, checks } = context();
  host.run = async (deliver) => {
    await deliver(headingReply, block);
    await deliver({ presentation, presentationTextMode: "fallback" }, block);
    await deliver({ text: note }, block);
  };
  await handleMessage(ctx, message());
  const [first, code] = replies();
  assert.deepEqual(replies().map((e) => e.data.text), [`${displayHeading}\n${url}`, note]);
  assert.equal(first.data.presentation, undefined);
  assert.deepEqual(forPeer(code, ["auth-login"]).data.signIn, signIn);
  assert.equal(forPeer(code, ["presentation"]).data.signIn, undefined);
  assert.equal(forPeer(code, ["presentation"]).data.text, note);
  assert.equal(checks(), 1);
  assert.deepEqual(host.notifications, []);
  const log = lines.join("\n");
  assert.ok(!log.includes(url) && !log.includes(signIn.code));
});

test("card countdown is capped at five minutes and preserves shorter lifetimes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const { ctx } = context();
  for (const [text, expiresIn] of [[note, 300], [note.replace("15 minutes", "3 minutes"), 180]] as const) {
    host.run = (deliver) => deliver({ text }, block);
    await handleMessage(ctx, message());
    assert.deepEqual(forPeer(replies().at(-1), ["auth-login"]).data.signIn, { ...signIn, expiresIn });
  }
});

test("card countdown starts when the note reaches the plugin", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const { ctx } = context();
  host.stage = () => {
    t.mock.timers.tick(2_000);
    return { attachments: [], failures: [] };
  };
  host.run = (deliver) => deliver({ text: note }, block);
  await handleMessage(ctx, message());
  assert.deepEqual(forPeer(replies()[0], ["auth-login"]).data.signIn, { ...signIn, expiresIn: 298 });
});

test("card parsing fails closed for out-of-turn, unexpected and expired notes", async () => {
  const { ctx } = context();
  for (const deliverText of [
    note.replace("https:", "http:"),
    note.replace("auth.openai.com", "auth.openai.com.example.test"),
    note.replace("auth.openai.com", "auth.openai.com:8443"),
    note.replace("auth.openai.com", "account@auth.openai.com"),
    note.replace("ABCD-12345", "abc!"),
    note.replace("15 minutes", "0 minutes"),
    note.replace("OpenAI Codex device code", "Other device code"),
  ]) {
    host.run = (deliver) => deliver({ text: deliverText }, block);
    await handleMessage(ctx, message());
    const reply = forPeer(replies().at(-1), ["auth-login"]);
    assert.equal(reply.data.signIn, undefined, deliverText);
    assert.equal(reply.data.text, deliverText);
  }
  host.run = (deliver) => deliver({ text: note }, block);
  await handleMessage(ctx, message("/loginx"));
  assert.equal(replies().at(-1).data.signIn, undefined);
});

test("non-sign-in presentation bytes stay unchanged", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1234 });
  const m = message("normal conversation");
  host.run = (deliver) => deliver({ text: "Summary", presentation: { blocks: [{ type: "text", text: "Details" }] } }, block);
  await handleMessage(context().ctx, m);
  assert.equal(replies().length, 1);
  const reply = replies()[0];
  const bytes = Buffer.from(encodeEvent(forPeer(reply, ["presentation", "auth-login"]))).toString();
  assert.equal(bytes, `{"kind":"reply","data":{"convId":"${m.convId}","messageId":"${reply.data.messageId}","text":"Summary","ts":1234,"presentation":{"blocks":[{"type":"text","text":"Details","alt":"Details"}]}}}`);
  assert.equal(host.notifications.length, 1);
});

test("one concurrent login dispatches and another device gets the remembered card until it expires", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const { ctx } = context();
  const started = Promise.withResolvers<void>();
  const exit = Promise.withResolvers<void>();
  t.after(() => exit.resolve());
  host.run = async (deliver) => {
    await deliver({ text: note }, block);
    started.resolve();
    await exit.promise;
  };
  const m = message("  /LOGIN codex");
  const running = handleMessage(ctx, m);
  const second = handleMessage(ctx, message("/login@bot codex", m.convId));
  await started.promise;
  assert.deepEqual(dispatches(), [m.messageId]);
  await second;
  assert.deepEqual(await store("sign-in").lookup(m.convId), { startedAt: 100_000, expiresAt: 1_000_000 });
  t.mock.timers.tick(30_000);
  const answers: Event[] = [];
  await handleMessage(ctx, message("/login codex", m.convId), 0, (events) => answers.push(...events));
  const remembered = answers[0]!;
  assert.equal(replies().at(-1).data.text, note);
  assert.equal(remembered.data.text, "A sign-in is already running. Use its code, or tap Cancel.");
  assert.deepEqual(forPeer(remembered, ["auth-login"]).data.signIn, { ...signIn, expiresIn: 270 });
  assert.equal(forPeer(remembered, []).data.signIn, undefined);
  t.mock.timers.tick(270_000);
  await handleMessage(ctx, message("/login codex", m.convId));
  assert.equal(replies().at(-1).data.signIn, undefined);
  assert.match(replies().at(-1).data.text, /Send \/stop to cancel it/);
  assert.deepEqual(host.notifications, []);
  exit.resolve();
  await running;
  const next = message("/login codex", m.convId);
  await handleMessage(ctx, next);
  assert.deepEqual(dispatches(), [m.messageId, next.messageId]);
});

test("after restart a persisted record coalesces without a card, and stop or expiry releases it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 300_000 });
  const started = Promise.withResolvers<void>();
  const exit = Promise.withResolvers<void>();
  t.after(() => exit.resolve());
  const original = message();
  host.run = async (deliver) => {
    await deliver({ text: note }, block);
    started.resolve();
    await exit.promise;
  };
  const running = handleMessage(context().ctx, original);
  await started.promise;
  t.mock.timers.tick(700_000);
  const { ctx } = context();
  const m = message("/login codex", original.convId);
  const saved = store("sign-in");
  await handleMessage(ctx, m);
  assert.deepEqual(dispatches(), [original.messageId]);
  assert.equal(replies().at(-1).data.text, "A sign-in is already running. Send /stop to cancel it, or wait 4 min.");
  assert.equal(replies().at(-1).data.signIn, undefined);
  host.run = undefined;
  const stop = message("/stop", m.convId);
  await handleMessage(ctx, stop);
  exit.resolve();
  await running;
  assert.equal(await saved.lookup(m.convId), undefined);
  assert.deepEqual(dispatches(), [original.messageId, stop.messageId]);
  const next = message("/login codex", m.convId);
  await saved.register(m.convId, { startedAt: 100_000, expiresAt: 1_000_000 });
  await handleMessage(ctx, next);
  assert.deepEqual(dispatches(), [original.messageId, stop.messageId, next.messageId]);
});

test("login while another turn runs answers without dispatch", async (t) => {
  const { ctx } = context();
  const exit = Promise.withResolvers<void>();
  t.after(() => exit.resolve());
  host.run = () => exit.promise;
  const other = message("request");
  const active = handleMessage(ctx, other);
  await setImmediate();
  const login = handleMessage(ctx, message("/login", other.convId));
  await setImmediate();
  assert.deepEqual(dispatches(), [other.messageId]);
  assert.equal(replies().at(-1).data.text, "Another reply is running here. Send /stop or wait, then tap Sign in again.");
  exit.resolve();
  await Promise.all([active, login]);
});

test("dispatch failure settles sign-in, rechecks and stays out of retry and restart sweep", async () => {
  const { ctx, checks, lines } = context();
  const runs = () => store("runs");
  const ledger = await openLedger(ctx);
  host.run = () => { throw new Error(`503 overloaded ${url} ${signIn.code}`); };
  const m = message();
  const coalesced = message("/login", m.convId);
  await store("sign-in").register(m.convId, { startedAt: Date.now(), expiresAt: Date.now() + 900_000 });
  assert.equal(await ledger.claim(coalesced, "device-a"), "fresh");
  await handleMessage(ctx, coalesced);
  await store("sign-in").delete(m.convId);
  assert.equal(await ledger.claim(m, "device-b"), "fresh");
  await handleMessage(ctx, m);
  await ledger.idle();
  assert.deepEqual(await store("retry").entries(), []);
  assert.equal(checks(), 1);
  assert.equal((await runs().lookup(m.messageId) as RunRecord).state, "settled");
  assert.equal((await runs().lookup(coalesced.messageId) as RunRecord).state, "settled");
  assert.ok(!lines.join("\n").includes(url) && !lines.join("\n").includes(signIn.code));
  const restarted = createLedger({ runs, now: Date.now, bootId: "test-new-generation", log: ctx.log!, inTranscript: () => "missing" });
  await restarted.load();
  await restarted.sweep(() => assert.fail("sign-in must never be redispatched by sweep"));
  assert.equal(await restarted.claim(m, "device-b"), "duplicate");
  assert.equal(await restarted.claim(coalesced, "device-a"), "duplicate");
  assert.deepEqual(dispatches(), [m.messageId]);
});

test("the ledger waits for durable settlement and refuses dispatch when it cannot write", async (t) => {
  const runs = () => store("runs");
  const ledger = createLedger({ runs, now: Date.now, bootId: "ledger-test", log: context().ctx.log!, inTranscript: () => "missing" });
  await ledger.load();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  host.register = (namespace: string) => namespace === "runs" ? release.promise : undefined;
  let decided = false;
  const claimed = Promise.resolve(ledger.claim(message(), "device-a")).then((result) => {
    decided = true;
    return result;
  });
  await setImmediate();
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(decided, false);
  release.resolve();
  assert.equal(await claimed, "fresh");
  host.register = () => { throw new Error("synthetic write failure"); };
  assert.equal(await ledger.claim(message(), "device-a"), "unavailable");
});

test("OpenClaw's login heading points to Cancel and /stop live and in history", async () => {
  const { ctx } = context();
  const login = message();
  const { convId } = login;
  host.run = (deliver) => deliver({ text: heading }, block);
  await handleMessage(ctx, login);
  const wire = JSON.stringify(replies());
  assert.ok(!wire.includes("Send /login cancel"));
  assert.match(wire, /Tap Cancel or send \/stop/);
  assert.equal(replies()[0].data.text, displayHeading);

  const sessionId = "sign-in-heading-fixture";
  host.sessions.set(`agent:main:yorozu:direct:owner:thread:${convId}`, { sessionId });
  host.transcripts.set(sessionId, [
    { type: "message", message: { role: "user", content: "/login codex" } },
    { type: "message", message: { role: "assistant", content: heading } },
    { type: "message", message: { role: "assistant", content: displayHeading } },
  ]);
  const history = await historyPage(ctx.cfg, ctx.agent, { convId });
  assert.deepEqual(history.items.filter((item) => item.kind === "agent").map((item) => item.text), [displayHeading, displayHeading]);
  assert.ok(!JSON.stringify(history).includes("Send /login cancel"));
});

test("OpenClaw's login completion does not expose the new profile id", async () => {
  const { ctx } = context();
  const privateId = "openai:fixture-account@example.test";
  const raw = `OpenAI login complete. This chat kept its previous account. To use the new sign-in, send \x60/model "openai/fixture-model"@"${privateId}" -s\x60.`;
  host.run = (deliver) => deliver({ text: raw }, { kind: "final" });
  await handleMessage(ctx, message());
  const wire = JSON.stringify(replies());
  assert.ok(!wire.includes(privateId));
  assert.equal(replies()[0].data.text, "OpenAI login complete. This chat kept its previous account. Send /models to review the available models.");
  const { convId } = replies()[0].data;
  const sessionId = "sign-in-fixture";
  host.sessions.set(`agent:main:yorozu:direct:owner:thread:${convId}`, { sessionId });
  host.transcripts.set(sessionId, [
    { type: "message", message: { role: "user", content: "/login codex" } },
    { type: "message", message: { role: "assistant", content: raw } },
  ]);
  const history = await historyPage(ctx.cfg, ctx.agent, { convId });
  assert.equal(history.items.at(-1)?.text, replies()[0].data.text);
  assert.ok(!JSON.stringify(history).includes(privateId));
});
