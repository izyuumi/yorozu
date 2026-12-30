import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { Event, PeerInfo } from "../src/envelope.ts";

class FakeSocket extends EventEmitter {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  sent: Record<string, any>[] = [];
  constructor() {
    super();
    FakeSocket.all.push(this);
  }
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close(code = 1000) {
    if (this.readyState !== FakeSocket.OPEN) return;
    this.readyState = 3;
    this.emit("close", code, Buffer.alloc(0));
  }
  terminate() { this.close(1006); }
}
(globalThis as { __yorozuFakeSocket?: typeof FakeSocket }).__yorozuFakeSocket = FakeSocket;

const stub = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
const genui = new URL("./genui-host.js", import.meta.url).href;
const sdk = stub(`export * from ${JSON.stringify(genui)};
  export const captureEffectAuthority = () => ({ initiate: async (work) => work() });
  export const computeBackoff = () => 0;
  export const sleepWithAbort = async () => {};
  export const WebSocket = globalThis.__yorozuFakeSocket;
  export class WebSocketServer {}`);
const stubs: Record<string, string> = {
  "./runtime.js": genui,
  "./attachments.js": stub("export const receiveUpload = async () => []; export const receiveUploadStatus = async () => []; export const serveDownload = async () => ({});"),
  "./push.js": stub(`export const devicePreviewKey = () => undefined; export const firstLine = (text) => text;
    export const previewPlaintext = () => undefined; export const pushTitle = async () => "";
    export const sealPreview = () => ({}); export const threadRef = (id) => id;`),
  "./direct.js": stub("export const validNonce = () => false; export const bindAddresses = () => []; export const serveDirect = async () => ({ listening: false, close: async () => {} });"),
  "./hints.js": stub("export const watchDirect = async () => async () => {};"),
  "./bonjour.js": stub("export const serveBonjour = async () => ({ update: async () => {}, close: async () => {} });"),
};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("openclaw/")) return { url: sdk, shortCircuit: true };
    if (stubs[specifier] && context.parentURL?.includes("/src/")) return { url: stubs[specifier]!, shortCircuit: true };
    if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL) {
      const ts = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(ts)) return next(ts.href, context);
    }
    return next(specifier, context);
  },
});

const { host } = await import("./genui-host.js");
const { remoteStall, runRelayHost } = await import("../src/relay.ts");
const { encodeEvent, HOST_STATE, REMOTE_CONTROL } = await import("../src/envelope.ts");
const { RemoteControl } = await import("../src/remote-control.ts");
const { execution } = await import("../src/turns.ts");
const { b64u, decodeFrame, ed25519Keypair, encodeFrame, NoiseIK, prologue, roomId, signFrame, x25519Keypair } = await import("../src/wire.ts");

async function until<T>(read: () => T | undefined, description: string): Promise<T> {
  const deadline = Date.now() + 5_000;
  do {
    const value = read();
    if (value !== undefined) return value;
    await delay(5);
  } while (Date.now() < deadline);
  assert.fail(`timed out waiting for ${description}`);
}

for (const mobile of [false, true]) test(mobile ? "relay close and buffered frames cannot make an absent phone a viewer" : "runRelayHost answers a host-state peer, reports turns and a remote-control offer, then tears down cleanly and stops watching turns", { timeout: 20_000 }, async (t) => {
  const status = Object.getOwnPropertyDescriptor(RemoteControl.prototype, "status")!;
  let published = 0;
  Object.defineProperty(RemoteControl.prototype, "status", { ...status, get() { published++; return status.get!.call(this); } });
  t.after(() => void Object.defineProperty(RemoteControl.prototype, "status", status));

  const signing = ed25519Keypair();
  const keys = { signing, static: x25519Keypair(), room: roomId(signing.publicKey) };
  const device = { signing: ed25519Keypair(), static: x25519Keypair() };
  const deviceKey = b64u(device.signing.publicKey);
  host.stores.set("devices", new Map([[deviceKey, { signingPub: deviceKey, staticPub: b64u(device.static.publicKey), pairedAt: Date.now() }]]));

  const controller = new AbortController();
  const before = FakeSocket.all.length;
  const running: Promise<void> = runRelayHost({
    relayUrl: "ws://relay.invalid", keys, signal: controller.signal, mediaMaxBytes: 1024,
    onStatus() {}, onMessage() {}, onReaction() {},
    remoteHost: { probe: async () => ({ locked: false, thumbnail: { jpeg: "/9j/4AAQSkZJRgABAQ==", width: 854, height: 480 } }), open: () => ({ send() {}, close() {} }) },
  });
  const outcome = running.then(() => undefined, (error: unknown) => error);
  t.after(async () => {
    controller.abort();
    await outcome;
  });

  const socket = await until(() => FakeSocket.all[before], "the relay socket");
  socket.emit("message", JSON.stringify({ type: "nonce", nonce: "synthetic-challenge" }));
  await until(() => socket.sent.find((m) => m.type === "register"), "register");
  socket.emit("message", JSON.stringify({ type: "registered" }));
  await until(() => socket.sent.find((m) => m.type === "devices"), "the device allowlist");

  let read = 0;
  const frames = () => socket.sent.flatMap((m) => m.type !== "frame" ? [] : m.frames ? m.frames.map((f: { payload: string }) => f.payload) : [m.payload]);
  const nextFrame = (description: string) => until(() => frames()[read], description).then((payload) => { read++; return decodeFrame(payload); });
  let seq = 0;
  const send = (payload: string) => {
    socket.emit("message", JSON.stringify({ type: "frame", payload, sig: signFrame(device.signing.privateKey, payload), seq: ++seq }));
    return seq;
  };
  const ik = new NoiseIK("initiator", device.static, keys.static.publicKey, prologue(keys.room, device.signing.publicKey));
  const init = ik.writeMessage(Buffer.from(JSON.stringify({ ts: Date.now() })));
  send(encodeFrame({ type: "init", deviceSigningKey: device.signing.publicKey, message: init }));
  const response = await nextFrame("the Noise response");
  assert.ok(response?.type === "response");
  ik.readMessage(response.message);
  const session = ik.split(init.subarray(0, 8));
  const received = async (description: string): Promise<Event> => {
    const box = await nextFrame(description);
    const plain = box?.type === "box" ? session.open(box) : null;
    assert.ok(plain, `the device must decrypt ${description}`);
    return JSON.parse(Buffer.from(plain).toString("utf8")) as Event;
  };
  const hello = await received("the host's peer_info");
  assert.ok(hello.kind === "peer_info" && hello.data.capabilities.includes(HOST_STATE));

  const peer: PeerInfo = { app: "teardown-test", protocolMin: hello.data.protocolMin, protocolMax: hello.data.protocolMax, capabilities: mobile ? [REMOTE_CONTROL] : [HOST_STATE, REMOTE_CONTROL] };
  const acked = send(session.seal(encodeEvent({ kind: "peer_info", data: peer })));
  await until(() => socket.sent.some((m) => m.type === "ack" && m.seq === acked) || undefined, "the peer_info acknowledgement");
  if (mobile) {
    const convId = randomUUID();
    assert.equal((await remoteStall(convId)).state, "pending");
    socket.close();
    await assert.rejects(remoteStall(convId), /no connected device/);
    const next = await until(() => FakeSocket.all.findLast((s) => s.readyState === FakeSocket.OPEN), "reconnect");
    next.emit("message", JSON.stringify({ type: "registered", phones: 0 }));
    const frame = async () => {
      const payload = session.seal(encodeEvent({ kind: "peer_info", data: peer }));
      next.emit("message", JSON.stringify({ type: "frame", payload, sig: signFrame(device.signing.privateKey, payload), seq: ++seq }));
      await until(() => next.sent.some((m) => m.type === "ack" && m.seq === seq) || undefined, "frame acknowledgement");
    };
    await frame();
    await assert.rejects(remoteStall(convId), /no connected device/);
    next.emit("message", JSON.stringify({ type: "phones", count: 1 }));
    await frame();
    assert.equal((await remoteStall(convId)).state, "pending");
    next.emit("message", JSON.stringify({ type: "phones", count: 0 }));
    await frame();
    await assert.rejects(remoteStall(convId), /no connected device/);
    return;
  }
  assert.deepEqual(await received("the host_state snapshot"), { kind: "host_state", data: { turns: [] } },
    "peer_info from a host-state peer is answered with host_state");

  const convId = randomUUID();
  const release = execution(convId);
  assert.deepEqual(await received("the busy host_state"), { kind: "host_state", data: { turns: [convId] } });
  release();
  assert.deepEqual(await received("the idle host_state"), { kind: "host_state", data: { turns: [] } });

  await assert.rejects(remoteStall(convId), /no connected device/, "the Mac alone cannot display a preview");
  const { Hub } = await import("../src/hub.ts");
  const peers = Hub.prototype.peers;
  t.mock.method(Hub.prototype, "peers", function (this: InstanceType<typeof Hub>, capability: string) {
    const keys = peers.call(this, capability);
    return capability === REMOTE_CONTROL ? [...keys, "phone"] : keys;
  });
  const { sessionId } = await remoteStall(convId);
  assert.deepEqual(await received("the offer's host_state"), { kind: "host_state", data: { turns: [], remote: "pending" } });
  const offer = await received("the remote-control offer");
  assert.ok(offer.kind === "remote_session" && offer.data.sessionId === sessionId && offer.data.state === "pending");
  send(session.seal(encodeEvent({ kind: "remote_session", data: { convId, sessionId, action: "end" } })));
  const dismissed = await received("the dismissal");
  assert.ok(dismissed.kind === "remote_session" && dismissed.data.state === "ended");
  assert.deepEqual(await received("the dismissed offer's host_state"), { kind: "host_state", data: { turns: [] } });

  controller.abort();
  assert.equal(await outcome, undefined, "teardown must not throw");
  assert.equal(socket.readyState, 3, "the relay socket is closed");
  published = 0;
  execution(randomUUID())();
  assert.equal(published, 0, "a turn change after teardown reaches no host_state watcher");
});
