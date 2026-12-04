import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import "./genui-hooks.ts";
import type { StaticKey } from "../src/hub.ts";
import type { Session } from "../src/wire.ts";
import { pqInitiator, type Device } from "./pq-initiator.ts";

const { getDevice, mutateDevices, putDevice, setPreviewKey } = await import("../src/devices.ts");
const { Hub } = await import("../src/hub.ts");
const { encodeEvent, parseEvent, PEER_INFO, PQ_PUSH } = await import("../src/envelope.ts");
const { pairer, PendingPairings } = await import("../src/pairing.ts");
const { b64u, decodeFrame, ed25519Keypair, encodeFrame, helloProof, NoiseIK, prologue, roomId, signFrame, x25519Keypair } = await import("../src/wire.ts");

test("peer_info lists pq-push-1", () => {
  assert.equal(PQ_PUSH, "pq-push-1");
  assert.ok(PEER_INFO.capabilities.includes(PQ_PUSH));
});

test("push_preview_key parses only a 32-byte base64url key", () => {
  const event = (key: unknown) => parseEvent(Buffer.from(JSON.stringify({ kind: "push_preview_key", data: { key } })));
  assert.equal(event(b64u(randomBytes(32)))?.kind, "push_preview_key");
  for (const bad of [b64u(randomBytes(31)), b64u(randomBytes(33)), `${b64u(randomBytes(32)).slice(0, 42)}B`, 7, ""]) {
    assert.equal(event(bad)?.kind, "invalid", String(bad));
  }
});

function harness() {
  const keys = { static: x25519Keypair(), room: roomId(ed25519Keypair().publicKey) };
  const pending = new PendingPairings();
  const sent: string[] = [];
  const link = { path: "relay" as const, send: (payloads: string[]) => { sent.push(...payloads); } };
  const pair = pairer({ pending, put: (device) => mutateDevices(async () => putDevice(device)), forget: () => {}, allowlist: async () => [], relaySend: () => null });
  const hub = new Hub({
    keys,
    peerInfo: () => PEER_INFO,
    staticKeyOf: (key) => getDevice(key).then((device): StaticKey => device
      ? { ...(device.browser ? { browser: true as const } : { staticPub: device.staticPub }), ...(device.kex === "pq1" && { kex: device.kex }) }
      : { absent: true }),
    pinPq: (key) => mutateDevices(async () => {
      const device = await getDevice(key);
      if (device && device.kex !== "pq1") await putDevice({ ...device, kex: "pq1" });
    }),
    pair,
    dispatch: async ({ deviceKey, event }) => {
      if (event.kind !== "push_preview_key") return false;
      await setPreviewKey(deviceKey, event.data.key);
      return true;
    },
  });
  const device: Device = { static: x25519Keypair(), signing: ed25519Keypair() };
  const key = b64u(device.signing.publicKey);
  const staticPub = b64u(device.static.publicKey);
  const errors = (session: Session) => sent.splice(0).flatMap((payload) => {
    const frame = decodeFrame(payload);
    const plain = frame?.type === "box" ? session.open(frame) : null;
    const event = plain ? parseEvent(plain) : null;
    return event?.kind === "error" ? [event.data.code] : [];
  });
  async function open(session: Session) {
    const frame = decodeFrame(session.seal(encodeEvent({ kind: "peer_info", data: PEER_INFO })));
    assert.ok(frame);
    const opened = hub.open(frame, link);
    assert.ok(opened);
    await hub.handle(opened);
    sent.length = 0;
  }
  async function send(session: Session, previewKey: string) {
    const frame = decodeFrame(session.seal(encodeEvent({ kind: "push_preview_key", data: { key: previewKey } })));
    assert.ok(frame);
    const opened = hub.open(frame, link);
    assert.ok(opened);
    await hub.handle(opened);
  }
  async function pq() {
    const init = pqInitiator({ device, hostStatic: keys.static.publicKey, room: keys.room });
    assert.equal(await hub.handshake(init.payload, init.sig, link), key);
    const session = init.finish(sent.shift()!);
    await open(session);
    return session;
  }
  async function classical() {
    const noise = new NoiseIK("initiator", device.static, keys.static.publicKey, prologue(keys.room, device.signing.publicKey));
    const message = noise.writeMessage(Buffer.from(JSON.stringify({ ts: Date.now() })));
    const payload = encodeFrame({ type: "init", deviceSigningKey: device.signing.publicKey, message });
    assert.equal(await hub.handshake(payload, signFrame(device.signing.privateKey, payload), link), key);
    const response = decodeFrame(sent.shift()!);
    assert.ok(response?.type === "response");
    noise.readMessage(response.message);
    const session = noise.split(response.sid);
    await open(session);
    return session;
  }
  return { pending, pair, key, staticPub, errors, send, pq, classical };
}

test("a pq1 session stores the preview key, each new key replaces the old, and re-pairing clears it", async () => {
  const h = harness();
  await putDevice({ signingPub: h.key, staticPub: h.staticPub, pairedAt: Date.now() });
  const session = await h.pq();
  const first = b64u(randomBytes(32));
  await h.send(session, first);
  assert.deepEqual(h.errors(session), []);
  assert.equal((await getDevice(h.key))?.previewKey, first, "persisted on the device entry");
  assert.equal((await getDevice(h.key))?.kex, "pq1");

  const next = await h.pq();
  const second = b64u(randomBytes(32));
  await h.send(next, second);
  assert.equal((await getDevice(h.key))?.previewKey, second);

  const secret = h.pending.add(Date.now() + 60_000);
  assert.equal(await h.pair(helloProof(secret, h.staticPub, h.key), h.staticPub, h.key, Date.now(), "relay"), true);
  const entry = await getDevice(h.key);
  assert.ok(entry);
  assert.equal("previewKey" in entry, false);
});

test("a classical session is refused a preview key and stores nothing", async () => {
  const h = harness();
  await putDevice({ signingPub: h.key, staticPub: h.staticPub, pairedAt: Date.now() });
  const session = await h.classical();
  await h.send(session, b64u(randomBytes(32)));
  assert.deepEqual(h.errors(session), ["unsupported"]);
  const entry = await getDevice(h.key);
  assert.ok(entry);
  assert.equal("previewKey" in entry, false);
});
