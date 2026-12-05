import assert from "node:assert/strict";
import { test } from "node:test";
import "./genui-hooks.ts";
import type { StaticKey } from "../src/hub.ts";
import { pqInitiator, type Device } from "./pq-initiator.ts";

const { yorozuPlugin } = await import("../src/channel.ts");
const { getDevice, listDevices, mutateDevices, putDevice } = await import("../src/devices.ts");
const { Hub } = await import("../src/hub.ts");
const { PEER_INFO } = await import("../src/envelope.ts");
const { pairer, PendingPairings } = await import("../src/pairing.ts");
const { b64u, decodeFrame, ed25519Keypair, encodeFrame, helloProof, NoiseIK, prologue, roomId, signFrame, x25519Keypair } = await import("../src/wire.ts");

type Resolve = (cfg: object) => { strictPq: boolean };
const resolveAccount = (yorozuPlugin as unknown as { base: { config: { resolveAccount: Resolve } } }).base.config.resolveAccount;

test("channels.yorozu.strictPq maps true to true and false, absent, junk or no channel section to false", () => {
  assert.equal(resolveAccount({ channels: { yorozu: { strictPq: true } } }).strictPq, true);
  assert.equal(resolveAccount({ channels: { yorozu: { strictPq: false } } }).strictPq, false);
  assert.equal(resolveAccount({ channels: { yorozu: {} } }).strictPq, false);
  assert.equal(resolveAccount({ channels: { yorozu: { strictPq: "true" } } }).strictPq, false);
  assert.equal(resolveAccount({ channels: {} }).strictPq, false);
  assert.equal(resolveAccount({}).strictPq, false);
});

function classicalInit(device: Device, hostStatic: Uint8Array, room: string) {
  const noise = new NoiseIK("initiator", device.static, hostStatic, prologue(room, device.signing.publicKey));
  const message = noise.writeMessage(Buffer.from(JSON.stringify({ ts: Date.now() })));
  const payload = encodeFrame({ type: "init", deviceSigningKey: device.signing.publicKey, message });
  return {
    payload, sig: signFrame(device.signing.privateKey, payload),
    finish(response: string) {
      const frame = decodeFrame(response);
      assert.ok(frame?.type === "response");
      noise.readMessage(frame.message);
      return noise.split(frame.sid);
    },
  };
}

test("stored pairings need a static key to join the relay allowlist", async () => {
  const { host } = await import("./genui-host.js");
  const paired = { signingPub: "paired", staticPub: "static", pairedAt: 1, kex: "pq1" };
  const retired = { signingPub: "retired", pairedAt: 2, push: false };
  host.stores.set("devices", new Map<string, unknown>([[paired.signingPub, paired], [retired.signingPub, retired]]));
  try {
    assert.deepEqual(await listDevices(), [paired]);
    assert.deepEqual(await getDevice(paired.signingPub), paired);
    assert.equal(await getDevice(retired.signingPub), undefined);
  } finally {
    host.stores.delete("devices");
  }
});

test("re-pairing through the pairing put path drops the pq1 pin until the next pq1 handshake", async () => {
  const keys = { static: x25519Keypair(), room: roomId(ed25519Keypair().publicKey) };
  const pending = new PendingPairings();
  const sent: string[] = [];
  const link = { path: "relay" as const, send: (payloads: string[]) => { sent.push(...payloads); } };
  const pair = pairer({
    pending,
    put: (device) => mutateDevices(async () => putDevice(device)),
    forget: () => {},
    allowlist: async () => [],
    relaySend: () => null,
  });
  const hub = new Hub({
    keys,
    peerInfo: () => PEER_INFO,
    staticKeyOf: (key) => getDevice(key).then((device): StaticKey => device
      ? { staticPub: device.staticPub, ...(device.kex === "pq1" && { kex: device.kex }) }
      : { absent: true }),
    pinPq: (key) => mutateDevices(async () => {
      const device = await getDevice(key);
      if (device && device.kex !== "pq1") await putDevice({ ...device, kex: "pq1" });
    }),
    pair,
    dispatch: async () => false,
  });

  const device: Device = { static: x25519Keypair(), signing: ed25519Keypair() };
  const key = b64u(device.signing.publicKey);
  const staticPub = b64u(device.static.publicKey);
  const proof = () => helloProof(pending.add(Date.now() + 60_000), staticPub, key);

  const first = pqInitiator({ device, hostStatic: keys.static.publicKey, room: keys.room, proof: proof() });
  assert.equal(await hub.handshake(first.payload, first.sig, link), key);
  assert.equal((await getDevice(key))?.kex, "pq1");
  const refused = classicalInit(device, keys.static.publicKey, keys.room);
  assert.equal(await hub.handshake(refused.payload, refused.sig, link), null, "pinned before the re-pair");

  assert.equal(await pair(proof(), staticPub, key, Date.now(), "relay"), true);
  const entry = await getDevice(key);
  assert.ok(entry);
  assert.equal("kex" in entry, false);
  assert.equal(entry.staticPub, staticPub);

  sent.length = 0;
  const classical = classicalInit(device, keys.static.publicKey, keys.room);
  assert.equal(await hub.handshake(classical.payload, classical.sig, link), key);
  assert.ok(classical.finish(sent[0]!));
  assert.equal((await getDevice(key))?.kex, undefined, "a classical session does not pin");

  sent.length = 0;
  const upgrade = pqInitiator({ device, hostStatic: keys.static.publicKey, room: keys.room });
  assert.equal(await hub.handshake(upgrade.payload, upgrade.sig, link), key);
  assert.ok(upgrade.finish(sent[0]!));
  assert.equal((await getDevice(key))?.kex, "pq1");
});
