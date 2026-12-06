import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Event, PeerInfo } from "../src/envelope.ts";
import type { Link, StaticKey } from "../src/hub.ts";
import { pqInitiator, type Device } from "./pq-initiator.ts";
import { INPUT_FIELDS, VECTORS, vectors, type VectorInputs } from "./pq-vectors.ts";

const { Hub } = await import("../src/hub.ts");
const { encodeEvent, HISTORY_REQUEST_ID, parseEvent, PEER_INFO, PQ_KEX } = await import("../src/envelope.ts");
const { pairer, pairingQuery, PendingPairings } = await import("../src/pairing.ts");
const {
  b64u, decodeFrame, dh, ed25519Keypair, encodeFrame, helloProof, MLKEM768, NoiseIK, NoiseIKhfs, PQ_FRAME, PQ_RESPONSE_PAYLOAD,
  prologue, respondHandshake, roomId, signFrame, x25519Keypair,
} = await import("../src/wire.ts");
const { ml_kem768 } = await import("../src/vendor/noble/post-quantum/ml-kem.js");

const fixture = JSON.parse(readFileSync(VECTORS, "utf8")) as Record<string, string> & { ts: number; room: string };
const inputs = Object.fromEntries(INPUT_FIELDS.map((key) => [key, fixture[key]])) as VectorInputs;
const bin = (text: string) => Buffer.from(text, "hex");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const raw = (payload: string) => hex(Buffer.from(payload, "base64url"));
const newDevice = (): Device => ({ static: x25519Keypair(), signing: ed25519Keypair() });
const convId = "055890de-de0f-48be-88f3-5e009fd04491";
const clientPeer: PeerInfo = { app: "test", protocolMin: 3, protocolMax: 3, capabilities: [] };
const browserPeer: PeerInfo = { ...clientPeer, capabilities: ["browser-ephemeral-v1"] };
const handshakeError = (message: string) => ({ name: "HandshakeError", message });

function classicalInit(device: Device, hostStatic: Uint8Array, room: string, format: "legacy" | "unversioned" | "browser", proof?: string) {
  const legacy = format === "legacy";
  const browser = format === "browser";
  const noise = new NoiseIK("initiator", device.static, hostStatic, prologue(room, device.signing.publicKey, legacy, browser));
  const ts = Date.now();
  const message = noise.writeMessage(Buffer.from(JSON.stringify(proof === undefined ? { ts } : { ts, proof })));
  const payload = encodeFrame({ type: "init", legacy, ...(browser && { browser: true as const }), deviceSigningKey: device.signing.publicKey, message });
  return {
    noise, message, payload, sig: signFrame(device.signing.privateKey, payload),
    finish(response: string) {
      const frame = decodeFrame(response);
      assert.ok(frame?.type === "response");
      noise.readMessage(frame.message);
      const session = noise.split(frame.sid);
      session.legacy = legacy;
      return session;
    },
  };
}

function pqHost(strictPq?: boolean) {
  const keys = { static: x25519Keypair(), room: roomId(ed25519Keypair().publicKey) };
  const listed = new Map<string, StaticKey>();
  const pins: string[] = [];
  const logs: string[] = [];
  const received: string[] = [];
  const sent: string[] = [];
  const refusals: string[] = [];
  const closes: { link: string; code: number; reason: string }[] = [];
  const makeLink = (name: string, out: string[] = sent): Link => ({
    path: "relay", send: (payloads) => { out.push(...payloads); }, close: (code, reason) => { closes.push({ link: name, code, reason }); },
  });
  const link = makeLink("main");
  const pending = new PendingPairings();
  const hub = new Hub({
    keys,
    ...(strictPq !== undefined && { strictPq }),
    refused: (key) => { refusals.push(key); },
    peerInfo: () => PEER_INFO,
    staticKeyOf: async (key) => listed.get(key),
    pinPq: async (key) => {
      pins.push(key);
      const entry = listed.get(key);
      if (entry && ("staticPub" in entry || "browser" in entry)) listed.set(key, { ...entry, kex: "pq1" });
    },
    pair: pairer({
      pending,
      put: async (device) => { listed.set(device.signingPub, { staticPub: device.staticPub }); return []; },
      forget: () => {},
      allowlist: async () => [...listed.keys()],
      relaySend: () => null,
    }),
    browser: {
      canPair: (accepted, now) => pending.acceptsBrowser(accepted.payload.proof, b64u(accepted.deviceStatic), b64u(accepted.deviceSigningKey), now),
      authorize: async (accepted, known) => {
        const id = b64u(accepted.deviceSigningKey);
        const entry = listed.get(id);
        if (known) return !!entry && "browser" in entry;
        if (entry || !pending.spend(accepted.payload.proof, b64u(accepted.deviceStatic), id, Date.now(), true)) return false;
        listed.set(id, { browser: true });
        return true;
      },
    },
    log: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
    onMessage: (message) => { received.push(message.text); },
    dispatch: async () => false,
  });
  const allow = (device: Device, kex?: "pq1") =>
    listed.set(b64u(device.signing.publicKey), { staticPub: b64u(device.static.publicKey), ...(kex && { kex }) });
  return { keys, hub, listed, pins, logs, received, sent, link, makeLink, refusals, closes, pending, allow };
}

type Host = ReturnType<typeof pqHost>;
type Sealer = { seal: (plaintext: Uint8Array) => string; open: (frame: NonNullable<ReturnType<typeof decodeFrame>>) => Buffer | null };

async function deliver(h: Host, session: Sealer, event: Event): Promise<boolean> {
  const frame = decodeFrame(session.seal(encodeEvent(event)));
  assert.ok(frame);
  const opened = h.hub.open(frame, h.link);
  if (opened) await h.hub.handle(opened);
  return !!opened;
}

function readAll(h: Host, session: Sealer): Event[] {
  return h.sent.splice(0).map((payload) => {
    const frame = decodeFrame(payload);
    assert.ok(frame?.type === "box");
    const plain = session.open(frame);
    assert.ok(plain, "the device can open every host box");
    const event = parseEvent(plain);
    assert.ok(event && event.kind !== "invalid" && event.kind !== "unknown");
    return event;
  });
}

function views(root: unknown): Uint8Array[] {
  const seen = new Set<object>();
  const found: Uint8Array[] = [];
  const visit = (value: unknown) => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if (ArrayBuffer.isView(value)) return void found.push(value as Uint8Array);
    for (const key of Reflect.ownKeys(value)) visit((value as Record<PropertyKey, unknown>)[key]);
  };
  visit(root);
  return found;
}

test("the shared vector fixture is exactly what the generator makes from its inputs", () => {
  assert.deepEqual(vectors(inputs), fixture);
  assert.equal(fixture.protocolName, "Noise_IKhfs_25519+MLKEM768_ChaChaPoly_SHA256");
  assert.equal(bin(fixture.kemPublicKey).length, MLKEM768.ek);
  assert.equal(bin(fixture.kemCiphertext).length, MLKEM768.ct);
});

for (const browser of [false, true]) {
  const variant = browser ? "browser" : "native";
  const field = (name: string) => fixture[browser ? `browser${name[0]!.toUpperCase()}${name.slice(1)}` : name]!;

  test(`${variant} vectors: the TS initiator reproduces the init frame and signature`, () => {
    const device = { static: x25519Keypair(bin(fixture.deviceStaticPrivate)), signing: ed25519Keypair(bin(fixture.deviceSigningSeed)) };
    const init = pqInitiator({
      device, hostStatic: bin(fixture.hostStaticPublic), room: fixture.room, ts: fixture.ts, browser,
      inputs: { ephemeral: bin(fixture.initiatorEphemeralPrivate), kemSeed: Buffer.concat([bin(fixture.kemSeedD), bin(fixture.kemSeedZ)]) },
    });
    assert.equal(hex(init.body), fixture.initPayload);
    assert.equal(hex(init.message), field("message1"));
    assert.equal(raw(init.payload), field("initFrame"));
    assert.equal(raw(init.sig), field("initSignature"));
    assert.equal(bin(field("initFrame"))[0], browser ? PQ_FRAME.browserInit : PQ_FRAME.init);
    assert.equal(prologue(fixture.room, device.signing.publicKey, false, browser, true).toString("hex"), field("prologue"));
  });

  test(`${variant} vectors: the responder reproduces the response, h, both split keys and the first boxes`, () => {
    const accepted = respondHandshake({
      host: x25519Keypair(bin(fixture.hostStaticPrivate)), room: fixture.room, now: fixture.ts,
      payload: b64u(bin(field("initFrame"))), sig: b64u(bin(field("initSignature"))),
      ephemeral: bin(fixture.responderEphemeralPrivate), encapsRandomness: bin(fixture.encapsRandomnessM),
    });
    assert.equal(accepted.kex, "pq1");
    assert.equal(accepted.browser, browser ? true : undefined);
    assert.equal(accepted.sid, b64u(bin(fixture.sid)));
    assert.equal(hex(accepted.deviceStatic), fixture.deviceStaticPublic);
    assert.equal(raw(accepted.response), field("responseFrame"));
    assert.equal(bin(field("responseFrame"))[0], PQ_FRAME.response);
    assert.equal(hex(accepted.session.handshakeHash), field("handshakeHash"));
    assert.equal(hex(accepted.session["recvKey"]), field("initiatorSendKey"));
    assert.equal(hex(accepted.session["sendKey"]), field("initiatorReceiveKey"));
    const box = decodeFrame(b64u(bin(field("initiatorFirstBox"))));
    assert.ok(box?.type === "box" && !box.legacy);
    assert.equal(hex(accepted.session.open(box)!), fixture.boxPlaintext);
    assert.equal(raw(accepted.session.seal(bin(fixture.boxPlaintext))), field("responderFirstBox"));
  });
}

test("a live pq1 handshake carries 100 box frames each way, advertises pq-kex-1 and pins the device once", async () => {
  const h = pqHost();
  const device = newDevice();
  const key = b64u(device.signing.publicKey);
  h.allow(device);
  const init = pqInitiator({ device, hostStatic: h.keys.static.publicKey, room: h.keys.room });
  assert.equal(await h.hub.handshake(init.payload, init.sig, h.link), key);
  assert.equal(h.sent.length, 2);
  assert.equal(Buffer.from(h.sent[0]!, "base64url")[0], PQ_FRAME.response);
  const session = init.finish(h.sent.shift()!);
  const [peer] = readAll(h, session);
  assert.ok(peer?.kind === "peer_info" && peer.data.capabilities.includes(PQ_KEX));
  assert.equal(PQ_KEX, "pq-kex-1");
  assert.deepEqual(h.pins, [key]);
  assert.deepEqual(h.listed.get(key), { staticPub: b64u(device.static.publicKey), kex: "pq1" });

  assert.equal(await deliver(h, session, { kind: "peer_info", data: clientPeer }), true);
  assert.equal(h.hub.served.get(key)?.phase, "live");
  for (let i = 0; i < 100; i++) {
    const text = `device box ${i}`;
    const opened = h.hub.open(decodeFrame(session.seal(Buffer.from(text)))!, h.link);
    assert.equal(opened?.plain.toString(), text);
  }
  h.sent.length = 0;
  const events: Event[] = Array.from({ length: 100 }, (_, i) => ({ kind: "typing", data: { convId, active: i % 2 === 0 } }));
  for (const event of events) assert.equal(h.hub.broadcast([event]), 1);
  assert.deepEqual(readAll(h, session), events);

  const again = pqInitiator({ device, hostStatic: h.keys.static.publicKey, room: h.keys.room });
  assert.equal(await h.hub.handshake(again.payload, again.sig, h.link), key);
  assert.deepEqual(h.pins, [key], "an already pinned device is not written again");
});

test("every pq1 msg1 carries a fresh ML-KEM key; the responder keeps no ek or ct after msg2 and the initiator drops dk", () => {
  const host = x25519Keypair();
  const device = newDevice();
  const room = "fresh-kem-room";
  const keys = new Set<string>();
  for (let i = 0; i < 8; i++) {
    const init = pqInitiator({ device, hostStatic: host.publicKey, room });
    const responder = new NoiseIKhfs("responder", host, null, prologue(room, device.signing.publicKey, false, false, true));
    responder.readMessage(init.message);
    const ek = responder["re1"]!;
    assert.equal(ek.length, MLKEM768.ek);
    keys.add(hex(ek));
    const message2 = responder.writeMessage(PQ_RESPONSE_PAYLOAD);
    assert.equal(responder["re1"], null);
    assert.deepEqual(views(responder).filter((view) => view.length >= MLKEM768.ct), [], "no ek, ct or their ciphertexts stay reachable");
    const dk = init.noise["dk"]!;
    assert.ok(dk.length > 0 && dk.some((byte) => byte !== 0));
    const session = init.finish(encodeFrame({ type: "response", pq: true, sid: init.message.subarray(0, 8), message: message2 }));
    assert.equal(init.noise["dk"], null);
    assert.ok(dk.every((byte) => byte === 0), "dk is zeroed after msg2");
    assert.deepEqual(session.handshakeHash, responder.handshakeHash);

    const accepted = respondHandshake({ host, room, payload: init.payload, sig: init.sig });
    assert.deepEqual(views(accepted).filter((view) => view.length >= MLKEM768.ct), []);
  }
  assert.equal(keys.size, 8, "no ML-KEM key pair is reused");
});

test("a host refuses classical inits (0x11, 0x03, 0x21) from a device key pinned to pq1, then still takes pq1", async () => {
  const h = pqHost();
  const device = newDevice();
  const key = b64u(device.signing.publicKey);
  h.allow(device);
  const before = classicalInit(device, h.keys.static.publicKey, h.keys.room, "unversioned");
  assert.equal(await h.hub.handshake(before.payload, before.sig, h.link), key, "unpinned, classical still opens");
  const upgrade = pqInitiator({ device, hostStatic: h.keys.static.publicKey, room: h.keys.room });
  assert.equal(await h.hub.handshake(upgrade.payload, upgrade.sig, h.link), key);
  assert.deepEqual(h.listed.get(key), { staticPub: b64u(device.static.publicKey), kex: "pq1" });
  h.sent.length = 0;
  for (const format of ["unversioned", "legacy", "browser"] as const) {
    if (format === "browser") h.listed.set(key, { browser: true, kex: "pq1" });
    const init = classicalInit(device, h.keys.static.publicKey, h.keys.room, format);
    assert.equal(await h.hub.handshake(init.payload, init.sig, h.link), null, format);
    assert.deepEqual(h.sent, [], `${format}: no response, no session`);
    assert.equal(h.logs.at(-1), "yorozu: handshake dropped (classical refused (pinned))");
  }
  h.allow(device, "pq1");
  const pq = pqInitiator({ device, hostStatic: h.keys.static.publicKey, room: h.keys.room });
  assert.equal(await h.hub.handshake(pq.payload, pq.sig, h.link), key);
  assert.ok(pq.finish(h.sent[0]!));
});

test("a flipped byte in ek, ct or the pq1 prologue fails the handshake with an AEAD error", () => {
  const host = x25519Keypair();
  const device = newDevice();
  const room = "flip-room";
  const now = Date.now();
  for (const offset of [32, 32 + 600, 32 + MLKEM768.ek + 15]) {
    const init = pqInitiator({ device, hostStatic: host.publicKey, room, ts: now });
    const message = Buffer.from(init.message);
    message[offset] ^= 1;
    const payload = encodeFrame({ type: "init", pq: true, deviceSigningKey: device.signing.publicKey, message });
    assert.throws(() => respondHandshake({ host, room, payload, sig: init.sig, now }), handshakeError("signature"));
    assert.throws(() => respondHandshake({ host, room, payload, sig: signFrame(device.signing.privateKey, payload), now }), handshakeError("decrypt"));
  }
  for (const offset of [32, 32 + 500, 32 + MLKEM768.ct + 15]) {
    const init = pqInitiator({ device, hostStatic: host.publicKey, room, ts: now });
    const response = decodeFrame(respondHandshake({ host, room, payload: init.payload, sig: init.sig, now }).response);
    assert.ok(response?.type === "response");
    const message = Buffer.from(response.message);
    message[offset] ^= 1;
    assert.throws(() => init.finish(encodeFrame({ type: "response", pq: true, sid: response.sid, message })), handshakeError("decrypt"));
  }
  const init = pqInitiator({ device, hostStatic: host.publicKey, room, ts: now });
  assert.throws(() => respondHandshake({ host, room: `${room}x`, payload: init.payload, sig: init.sig, now }), handshakeError("decrypt"));
  const flipped = prologue(room, device.signing.publicKey, false, false, true);
  flipped[0] ^= 1;
  const noise = new NoiseIKhfs("initiator", device.static, host.publicKey, flipped);
  const message = noise.writeMessage(Buffer.from(JSON.stringify({ ts: now })));
  const payload = encodeFrame({ type: "init", pq: true, deviceSigningKey: device.signing.publicKey, message });
  assert.throws(() => respondHandshake({ host, room, payload, sig: signFrame(device.signing.privateKey, payload), now }), handshakeError("decrypt"));
  const asBrowser = encodeFrame({ type: "init", pq: true, browser: true, deviceSigningKey: device.signing.publicKey, message: init.message });
  assert.throws(() => respondHandshake({ host, room, payload: asBrowser, sig: signFrame(device.signing.privateKey, asBrowser), now }), handshakeError("decrypt"));
});

test("splicing a classical message with a pq1 message fails closed in both directions", () => {
  const host = x25519Keypair();
  const device = newDevice();
  const room = "splice-room";
  const now = Date.now();
  const sign = (payload: string) => signFrame(device.signing.privateKey, payload);
  const classical = classicalInit(device, host.publicKey, room, "unversioned");
  const pq = pqInitiator({ device, hostStatic: host.publicKey, room, ts: now });

  const shortPq = encodeFrame({ type: "init", pq: true, deviceSigningKey: device.signing.publicKey, message: classical.message });
  assert.equal(decodeFrame(shortPq), null);
  assert.throws(() => respondHandshake({ host, room, payload: shortPq, sig: sign(shortPq), now }), handshakeError("frame"));
  const padded = Buffer.concat([classical.message, Buffer.alloc(32 + MLKEM768.ek + 16 + 48 + 16)]);
  const paddedPq = encodeFrame({ type: "init", pq: true, deviceSigningKey: device.signing.publicKey, message: padded });
  assert.throws(() => respondHandshake({ host, room, payload: paddedPq, sig: sign(paddedPq), now }), handshakeError("decrypt"));
  const pqAsClassical = encodeFrame({ type: "init", deviceSigningKey: device.signing.publicKey, message: pq.message });
  assert.throws(() => respondHandshake({ host, room, payload: pqAsClassical, sig: sign(pqAsClassical), now }), handshakeError("decrypt"));

  const pqResponse = decodeFrame(respondHandshake({ host, room, payload: pq.payload, sig: pq.sig, now }).response);
  const classicalResponse = decodeFrame(respondHandshake({ host, room, payload: classical.payload, sig: classical.sig, now }).response);
  assert.ok(pqResponse?.type === "response" && classicalResponse?.type === "response");
  assert.equal(classicalResponse.pq, undefined);

  const late = pqInitiator({ device, hostStatic: host.publicKey, room, ts: now });
  assert.throws(() => late.finish(encodeFrame({ type: "response", sid: classicalResponse.sid, message: classicalResponse.message })), handshakeError("not a pq1 response"));
  assert.throws(() => late.finish(encodeFrame({ type: "response", pq: true, sid: classicalResponse.sid, message: classicalResponse.message })), handshakeError("not a pq1 response"));
  assert.throws(() => late.noise.readMessage(classicalResponse.message), handshakeError("length"));
  const paddedResponse = Buffer.concat([classicalResponse.message, Buffer.alloc(MLKEM768.ct + 16)]);
  assert.throws(() => late.noise.readMessage(paddedResponse), handshakeError("decrypt"));

  const fresh = classicalInit(device, host.publicKey, room, "unversioned");
  assert.throws(() => fresh.noise.readMessage(pqResponse.message), handshakeError("decrypt"));
});

test("strict mode refuses every classical init (0x11, 0x03, 0x21) and still takes pq1", async () => {
  const h = pqHost(true);
  for (const format of ["unversioned", "legacy", "browser"] as const) {
    const device = newDevice();
    if (format === "browser") h.listed.set(b64u(device.signing.publicKey), { browser: true });
    else h.allow(device);
    const init = classicalInit(device, h.keys.static.publicKey, h.keys.room, format);
    assert.equal(await h.hub.handshake(init.payload, init.sig, h.link), null, format);
    assert.deepEqual(h.sent, []);
    assert.equal(h.logs.at(-1), "yorozu: handshake dropped (classical refused (strict))");
  }
  const device = newDevice();
  h.allow(device);
  const pq = pqInitiator({ device, hostStatic: h.keys.static.publicKey, room: h.keys.room });
  assert.equal(await h.hub.handshake(pq.payload, pq.sig, h.link), b64u(device.signing.publicKey));
  assert.ok(pq.finish(h.sent[0]!));
});

for (const format of ["legacy", "unversioned"] as const) {
  test(`a classical ${format} client still pairs and syncs with the new host when strict mode is off`, async () => {
    const h = pqHost();
    const device = newDevice();
    const key = b64u(device.signing.publicKey);
    const secret = h.pending.add(Date.now() + 60_000);
    const init = classicalInit(device, h.keys.static.publicKey, h.keys.room, format, helloProof(secret, b64u(device.static.publicKey), key));
    assert.equal(await h.hub.handshake(init.payload, init.sig, h.link), key);
    assert.deepEqual(h.listed.get(key), { staticPub: b64u(device.static.publicKey) });
    const head = Buffer.from(h.sent[0]!, "base64url");
    assert.deepEqual([...head.subarray(0, format === "legacy" ? 2 : 1)], format === "legacy" ? [3, 2] : [0x12]);
    const session = init.finish(h.sent.shift()!);
    const [peer] = readAll(h, session);
    assert.ok(peer?.kind === "peer_info" && peer.data.capabilities.includes(PQ_KEX));
    assert.ok(peer.data.capabilities.includes(HISTORY_REQUEST_ID), "a native peer is told the host echoes history request ids");
    assert.equal(await deliver(h, session, { kind: "peer_info", data: clientPeer }), true);
    assert.equal(await deliver(h, session, { kind: "message", data: { convId, messageId: "055890de-de0f-48be-88f3-5e009fd04492", text: `${format} hello` } }), true);
    assert.deepEqual(h.received, [`${format} hello`]);
    readAll(h, session);
    const typing: Event = { kind: "typing", data: { convId, active: true } };
    assert.equal(h.hub.broadcast([typing]), 1);
    assert.deepEqual(readAll(h, session), [typing]);
    assert.deepEqual(h.pins, [], "a classical session never pins");
  });
}

test("a classical browser client (0x21) still pairs and syncs with the new host when strict mode is off", async () => {
  const h = pqHost();
  const device = newDevice();
  const key = b64u(device.signing.publicKey);
  const secret = h.pending.add(Date.now() + 60_000, Date.now(), true);
  const init = classicalInit(device, h.keys.static.publicKey, h.keys.room, "browser", helloProof(secret, b64u(device.static.publicKey), key));
  assert.equal(await h.hub.handshake(init.payload, init.sig, h.link), key);
  assert.equal(h.sent.length, 1);
  const session = init.finish(h.sent.shift()!);
  assert.equal(await deliver(h, session, { kind: "peer_info", data: browserPeer }), true);
  assert.deepEqual(h.listed.get(key), { browser: true });
  const [peer] = readAll(h, session);
  assert.ok(peer?.kind === "peer_info" && peer.data.capabilities.includes("browser-ephemeral-v1") && peer.data.capabilities.includes(PQ_KEX));
  assert.deepEqual(peer.data.capabilities, ["browser-ephemeral-v1", PQ_KEX], "a browser session's list has no history-request-id");
  assert.ok(!peer.data.capabilities.includes(HISTORY_REQUEST_ID));
  assert.equal(await deliver(h, session, { kind: "message", data: { convId, messageId: "055890de-de0f-48be-88f3-5e009fd04493", text: "browser hello" } }), true);
  assert.deepEqual(h.received, ["browser hello"]);
  assert.deepEqual(h.pins, []);
});

test("new devices pair over pq1 (0x15 and browser 0x25) and are pinned at once", async () => {
  const h = pqHost();
  const native = newDevice();
  const nativeKey = b64u(native.signing.publicKey);
  const secret = h.pending.add(Date.now() + 60_000);
  const init = pqInitiator({ device: native, hostStatic: h.keys.static.publicKey, room: h.keys.room, proof: helloProof(secret, b64u(native.static.publicKey), nativeKey) });
  assert.equal(await h.hub.handshake(init.payload, init.sig, h.link), nativeKey);
  assert.deepEqual(h.listed.get(nativeKey), { staticPub: b64u(native.static.publicKey), kex: "pq1" });
  init.finish(h.sent[0]!);
  h.sent.length = 0;

  const browser = newDevice();
  const browserKey = b64u(browser.signing.publicKey);
  const browserSecret = h.pending.add(Date.now() + 60_000, Date.now(), true);
  const browserInit = pqInitiator({
    device: browser, hostStatic: h.keys.static.publicKey, room: h.keys.room, browser: true,
    proof: helloProof(browserSecret, b64u(browser.static.publicKey), browserKey),
  });
  assert.equal(Buffer.from(browserInit.payload, "base64url")[0], PQ_FRAME.browserInit);
  assert.equal(await h.hub.handshake(browserInit.payload, browserInit.sig, h.link), browserKey);
  const session = browserInit.finish(h.sent.shift()!);
  assert.equal(await deliver(h, session, { kind: "peer_info", data: browserPeer }), true);
  assert.deepEqual(h.listed.get(browserKey), { browser: true, kex: "pq1" });
  assert.deepEqual(h.pins, [nativeKey, browserKey]);
  const classical = classicalInit(browser, h.keys.static.publicKey, h.keys.room, "browser");
  assert.equal(await h.hub.handshake(classical.payload, classical.sig, h.link), null);
  assert.equal(h.logs.at(-1), "yorozu: handshake dropped (classical refused (pinned))");
});

test("peer_info lists pq-kex-1; the pairing query adds pq=1 without changing its version", () => {
  assert.ok(PEER_INFO.capabilities.includes("pq-kex-1"));
  const base = { relayUrl: "wss://relay.example/ws", hostStatic: Buffer.alloc(32, 7), token: "tok", room: "room", secret: "sec" };
  const v3 = pairingQuery(base);
  assert.equal(v3, "v=3&relay=wss://relay.example/ws&key=" + b64u(base.hostStatic) + "&token=tok&room=room&secret=sec");
  const pq = new URLSearchParams(pairingQuery({ ...base, pq: true }));
  assert.equal(pq.get("pq"), "1");
  assert.equal(pq.get("v"), "3", "Swift and Windows read only v=3 (v=4 is the browser invite)");
  for (const name of ["v", "relay", "key", "token", "room", "secret"]) assert.equal(pq.get(name), new URLSearchParams(v3).get(name), name);
  const hinted = new URLSearchParams(pairingQuery({ ...base, pq: true, hints: { port: 8738, lan: [{ address: "10.0.0.4", prefix: 24 }], tailscale: [] } }));
  assert.equal(hinted.get("port"), "8738");
  assert.equal(hinted.get("pq"), "1");
  const browser = new URLSearchParams(pairingQuery({ ...base, browser: true, pq: true }));
  assert.equal(browser.get("v"), "4");
  assert.equal(browser.get("pq"), "1");
  assert.equal(new URLSearchParams(v3).get("pq"), null);
});

test("pq1 frames round-trip with their heads and enforce the new minimum lengths", () => {
  const init = { type: "init" as const, pq: true as const, deviceSigningKey: Buffer.alloc(32, 1), message: Buffer.alloc(32 + 1200 + 48 + 16, 2) };
  const browser = { ...init, browser: true as const };
  const response = { type: "response" as const, pq: true as const, sid: Buffer.alloc(8, 3), message: Buffer.alloc(32 + 1104 + 16, 4) };
  for (const [frame, head] of [[init, 0x15], [browser, 0x25], [response, 0x16]] as const) {
    const payload = encodeFrame(frame);
    const bytes = Buffer.from(payload, "base64url");
    assert.equal(bytes[0], head);
    assert.deepEqual(decodeFrame(payload), { legacy: false, ...frame });
    assert.equal(decodeFrame(b64u(bytes.subarray(0, -1))), null, "one byte short");
    assert.equal(decodeFrame(b64u(Buffer.concat([bytes.subarray(0, frame.type === "init" ? 33 : 9), Buffer.alloc(65_536)]))), null, "over 65,535");
  }
});

function initWithEk(device: Device, hostStatic: Uint8Array, room: string, firstCoefficient: number, ts = Date.now()) {
  const noise = new NoiseIKhfs("initiator", device.static, hostStatic, prologue(room, device.signing.publicKey, false, false, true));
  const state = noise["state"];
  const e = x25519Keypair();
  state.mixHash(e.publicKey);
  state.mixKey(dh(e.privateKey, hostStatic));
  const ek = Buffer.from(ml_kem768.keygen().publicKey);
  ek[0] = firstCoefficient & 0xff;
  ek[1] = (ek[1]! & 0xf0) | (firstCoefficient >> 8);
  const encryptedEk = state.encryptAndHash(ek);
  const encryptedStatic = state.encryptAndHash(device.static.publicKey);
  state.mixKey(dh(device.static.privateKey, hostStatic));
  const body = state.encryptAndHash(Buffer.from(JSON.stringify({ ts })));
  const message = Buffer.concat([e.publicKey, encryptedEk, encryptedStatic, body]);
  const payload = encodeFrame({ type: "init", pq: true, deviceSigningKey: device.signing.publicKey, message });
  return { payload, sig: signFrame(device.signing.privateKey, payload) };
}

test("a pq1 init whose decrypted ek fails the FIPS 203 modulus check is a HandshakeError and never gets a response", async () => {
  const host = x25519Keypair();
  const device = newDevice();
  const room = "modulus-room";
  const now = Date.now();
  const valid = initWithEk(device, host.publicKey, room, 3328, now);
  assert.equal(respondHandshake({ host, room, payload: valid.payload, sig: valid.sig, now }).kex, "pq1", "the hand-built init is well formed");
  for (const coefficient of [3329, 3330, 4095]) {
    const bad = initWithEk(device, host.publicKey, room, coefficient, now);
    assert.throws(() => respondHandshake({ host, room, payload: bad.payload, sig: bad.sig, now }), handshakeError("kem"), String(coefficient));
  }

  const h = pqHost();
  const target = newDevice();
  const key = b64u(target.signing.publicKey);
  h.allow(target);
  const bad = initWithEk(target, h.keys.static.publicKey, h.keys.room, 3329);
  assert.equal(await h.hub.handshake(bad.payload, bad.sig, h.link), null);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.pins, []);
  assert.deepEqual(h.listed.get(key), { staticPub: b64u(target.static.publicKey) });
  assert.equal(h.logs.at(-1), "yorozu: handshake dropped (invalid or stale)");
});

for (const strictPq of [undefined, false] as const) {
  test(`with strictPq ${strictPq === undefined ? "absent" : "false"} an unpinned device's classical init opens a session`, async () => {
    const h = pqHost(strictPq);
    const device = newDevice();
    h.allow(device);
    const init = classicalInit(device, h.keys.static.publicKey, h.keys.room, "unversioned");
    assert.equal(await h.hub.handshake(init.payload, init.sig, h.link), b64u(device.signing.publicKey));
    assert.ok(init.finish(h.sent[0]!));
    assert.deepEqual(h.pins, []);
  });
}

async function openPq(h: Host, device: Device) {
  const key = b64u(device.signing.publicKey);
  const out: string[] = [];
  const link = h.makeLink("open", out);
  const init = pqInitiator({ device, hostStatic: h.keys.static.publicKey, room: h.keys.room });
  assert.equal(await h.hub.handshake(init.payload, init.sig, link), key);
  const session = init.finish(out[0]!);
  const entry = h.hub.served.get(key);
  assert.ok(entry);
  return { key, link, entry, session };
}

for (const mode of ["pinned", "strict"] as const) {
  test(`a ${mode} refusal never calls refused (relay revoke) and leaves the open session alone`, async () => {
    const h = pqHost(mode === "strict");
    const device = newDevice();
    h.allow(device, mode === "pinned" ? "pq1" : undefined);
    const open = await openPq(h, device);
    const listed = structuredClone(h.listed.get(open.key));
    const impostor = { static: x25519Keypair(), signing: device.signing };
    for (const who of [device, impostor]) {
      for (const format of ["unversioned", "legacy"] as const) {
        const init = classicalInit(who, h.keys.static.publicKey, h.keys.room, format);
        assert.equal(await h.hub.handshake(init.payload, init.sig, h.makeLink("other")), null, format);
        assert.equal(h.logs.at(-1), `yorozu: handshake dropped (classical refused (${mode}))`);
      }
    }
    assert.deepEqual(h.refusals, []);
    assert.deepEqual(h.closes, []);
    assert.deepEqual(h.sent, []);
    assert.equal(h.hub.served.get(open.key), open.entry);
    assert.equal(h.hub.served.get(open.key)?.link, open.link);
    assert.deepEqual(h.listed.get(open.key), listed);
    const opened = h.hub.open(decodeFrame(open.session.seal(Buffer.from("still here")))!, open.link);
    assert.equal(opened?.plain.toString(), "still here");

    if (mode === "strict") {
      const stranger = newDevice();
      const init = classicalInit(stranger, h.keys.static.publicKey, h.keys.room, "unversioned");
      assert.equal(await h.hub.handshake(init.payload, init.sig, h.makeLink("stranger")), null);
      assert.deepEqual(h.refusals, [], "an unknown classical device under strict mode is not revoked either");
    }
  });
}

test("the refused hook does fire for an unknown device when nothing refuses it first", async () => {
  const h = pqHost();
  const stranger = newDevice();
  const init = classicalInit(stranger, h.keys.static.publicKey, h.keys.room, "unversioned");
  assert.equal(await h.hub.handshake(init.payload, init.sig, h.link), null);
  assert.deepEqual(h.refusals, [b64u(stranger.signing.publicKey)]);
});

test("a tampered msg 1 from a pinned device neither unpins nor changes its entry nor its open session", async () => {
  const h = pqHost();
  const device = newDevice();
  h.allow(device, "pq1");
  const open = await openPq(h, device);
  const before = structuredClone(h.listed.get(open.key));
  h.pins.length = 0;
  for (const offset of [0, 32, 32 + 600, 32 + MLKEM768.ek + 20, 32 + MLKEM768.ek + 16 + 60]) {
    const init = pqInitiator({ device, hostStatic: h.keys.static.publicKey, room: h.keys.room });
    const message = Buffer.from(init.message);
    message[offset] ^= 1;
    const payload = encodeFrame({ type: "init", pq: true, deviceSigningKey: device.signing.publicKey, message });
    for (const sig of [init.sig, signFrame(device.signing.privateKey, payload)]) {
      assert.equal(await h.hub.handshake(payload, sig, h.link), null, `offset ${offset}`);
    }
  }
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.pins, []);
  assert.deepEqual(h.refusals, []);
  assert.deepEqual(h.closes, []);
  assert.deepEqual(h.listed.get(open.key), before);
  assert.equal(h.hub.served.get(open.key), open.entry);
  const classical = classicalInit(device, h.keys.static.publicKey, h.keys.room, "unversioned");
  assert.equal(await h.hub.handshake(classical.payload, classical.sig, h.link), null, "still pinned");
});

test("0x15 / 0x25 / 0x16 length boundaries: one short and over 65,535 are refused, the minimum and 65,535 decode", () => {
  const initMin = 32 + MLKEM768.ek + 16 + 48 + 16;
  const responseMin = 32 + MLKEM768.ct + 16 + 16;
  const initFrame = (n: number, browser: boolean) =>
    ({ type: "init" as const, pq: true as const, ...(browser && { browser: true as const }), deviceSigningKey: Buffer.alloc(32, 1), message: Buffer.alloc(n, 2) });
  const cases = [
    { head: PQ_FRAME.init, min: initMin, make: (n: number) => initFrame(n, false) },
    { head: PQ_FRAME.browserInit, min: initMin, make: (n: number) => initFrame(n, true) },
    { head: PQ_FRAME.response, min: responseMin, make: (n: number) => ({ type: "response" as const, pq: true as const, sid: Buffer.alloc(8, 3), message: Buffer.alloc(n, 4) }) },
  ];
  for (const { head, min, make } of cases) {
    const at = (n: number) => decodeFrame(encodeFrame(make(n)));
    assert.equal(Buffer.from(encodeFrame(make(min)), "base64url")[0], head);
    assert.equal(at(min - 1), null, `${head}: min - 1`);
    assert.deepEqual(at(min), { legacy: false, ...make(min) }, `${head}: min`);
    assert.deepEqual(at(65_535), { legacy: false, ...make(65_535) }, `${head}: 65,535`);
    assert.equal(at(65_536), null, `${head}: 65,536`);
  }
  assert.equal(initMin, 1296);
  assert.equal(responseMin, 1152);

  const host = x25519Keypair();
  const device = newDevice();
  const room = "length-room";
  for (const [n, reason] of [[initMin - 1, "frame"], [initMin, "decrypt"], [65_535, "decrypt"], [65_536, "frame"]] as const) {
    for (const browser of [false, true]) {
      const payload = encodeFrame({ ...initFrame(n, browser), deviceSigningKey: device.signing.publicKey });
      assert.throws(() => respondHandshake({ host, room, payload, sig: signFrame(device.signing.privateKey, payload) }), handshakeError(reason), `${n} ${browser}`);
    }
  }
  const responder = () => new NoiseIKhfs("responder", host, null, prologue(room, device.signing.publicKey, false, false, true));
  assert.throws(() => responder().readMessage(Buffer.alloc(initMin - 1)), handshakeError("length"));
  assert.throws(() => responder().readMessage(Buffer.alloc(65_536)), handshakeError("length"));
  for (const n of [responseMin - 1, 65_536]) {
    const init = pqInitiator({ device, hostStatic: host.publicKey, room });
    assert.throws(() => init.noise.readMessage(Buffer.alloc(n)), handshakeError("length"), String(n));
  }
  const init = pqInitiator({ device, hostStatic: host.publicKey, room });
  assert.throws(() => init.noise.readMessage(Buffer.alloc(responseMin, 5)), handshakeError("decrypt"));
});
