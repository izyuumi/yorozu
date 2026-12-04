import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { pqInitiator } from "./pq-initiator.ts";

const { b64u, decodeFrame, ed25519Keypair, PQ_PROTOCOL_NAME, PQ_RESPONSE_PAYLOAD, prologue, respondHandshake, x25519Keypair } =
  await import("../src/wire.ts");
const { ml_kem768 } = await import("../src/vendor/noble/post-quantum/ml-kem.js");

export const FIXTURES = new URL("../../../packages/YorozuWire/Tests/YorozuWireTests/Fixtures/", import.meta.url);
export const VECTORS = new URL("pq-hybrid-kex.json", FIXTURES);

const DESCRIPTION = [
  "Shared vectors for the hybrid X25519 + ML-KEM-768 Noise handshake (docs/designs/pq-hybrid-kex.md).",
  "Regenerate with `node test/pq-vectors.ts` in plugins/openclaw-yorozu. Byte fields are lowercase hex.",
  "Fixed inputs:",
  "room: the room id string in the prologue.",
  "ts: the ms timestamp in the init payload; a responder checks it against now = ts.",
  "deviceStaticPrivate: the device's static X25519 private key (Noise s of the initiator).",
  "deviceSigningSeed: the device's Ed25519 private key seed; it signs the frames and its public key is in the prologue and the init frame.",
  "hostStaticPrivate: the host's static X25519 private key (Noise s of the responder, known to the device in advance).",
  "initiatorEphemeralPrivate: the device's ephemeral X25519 private key (msg1 e).",
  "responderEphemeralPrivate: the host's ephemeral X25519 private key (msg2 e).",
  "kemSeedD, kemSeedZ: the ML-KEM-768 KeyGen seeds d and z (FIPS 203); the device's per-handshake ML-KEM key pair is KeyGen(d, z).",
  "encapsRandomnessM: the 32-byte message randomness m of the host's ML-KEM Encaps (FIPS 203 Algorithm 17).",
  "boxPlaintext: the plaintext of the first box frame each side sends after the handshake.",
  "Derived values:",
  "protocolName: the Noise protocol name, hashed into h at init.",
  "deviceStaticPublic, deviceSigningPublic, hostStaticPublic, initiatorEphemeralPublic, responderEphemeralPublic: the public keys of the fixed private keys.",
  "kemPublicKey: ek (1184 bytes), kemCiphertext: ct (1088 bytes), kemSharedSecret: ss_kem (32 bytes); the same in both variants.",
  "initPayload: the msg1 payload, UTF-8 JSON {\"ts\":ts}. responsePayload: the msg2 payload, UTF-8 JSON {\"kex\":\"pq1\"}.",
  "sid: the session id, the first 8 bytes of initiatorEphemeralPublic.",
  "Native variant (frames 0x15 and 0x16):",
  "prologue: UTF-8 yorozu-pq1|room|base64url(deviceSigningPublic).",
  "message1: the Noise msg1 (e, es, e1, s, ss, payload). initFrame: 0x15 || deviceSigningPublic || message1; the relay and direct payload is its unpadded base64url.",
  "initSignature: the Ed25519 signature by the device signing key over the UTF-8 bytes of that base64url string.",
  "message2: the Noise msg2 (e, ee, ekem1, se, payload). responseFrame: 0x16 || sid || message2.",
  "handshakeHash: h after msg2. initiatorSendKey, initiatorReceiveKey: the split keys of the device (the host sends with initiatorReceiveKey).",
  "initiatorFirstBox: the 0x13 box frame (counter 0) of boxPlaintext from the device; responderFirstBox: the same from the host.",
  "Browser variant: every native field prefixed with browser, for frames 0x25 and 0x16 and the prologue yorozu-browser-pq1|room|base64url(deviceSigningPublic).",
].join(" ");

const fixed = (label: string, length = 32): string =>
  createHash("sha512").update(`yorozu pq-hybrid-kex vector ${label}`).digest().subarray(0, length).toString("hex");

export const INPUT_FIELDS = [
  "room", "ts", "deviceStaticPrivate", "deviceSigningSeed", "hostStaticPrivate", "initiatorEphemeralPrivate",
  "responderEphemeralPrivate", "kemSeedD", "kemSeedZ", "encapsRandomnessM", "boxPlaintext",
] as const;
export type VectorInputs = { room: string; ts: number } & Record<Exclude<(typeof INPUT_FIELDS)[number], "room" | "ts">, string>;

export const defaultInputs = (): VectorInputs => ({
  room: b64u(Buffer.from(fixed("room"), "hex")),
  ts: 1_796_342_400_000,
  deviceStaticPrivate: fixed("device static"),
  deviceSigningSeed: fixed("device signing"),
  hostStaticPrivate: fixed("host static"),
  initiatorEphemeralPrivate: fixed("initiator ephemeral"),
  responderEphemeralPrivate: fixed("responder ephemeral"),
  kemSeedD: fixed("kem d"),
  kemSeedZ: fixed("kem z"),
  encapsRandomnessM: fixed("kem m"),
  boxPlaintext: Buffer.from(JSON.stringify({ kind: "peer_info", data: { protocolMin: 3, protocolMax: 3, app: "vector", capabilities: [] } }), "utf8").toString("hex"),
});

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const bin = (text: string): Buffer => Buffer.from(text, "hex");
const raw = (payload: string): string => hex(Buffer.from(payload, "base64url"));

export function vectors(inputs: VectorInputs) {
  const device = { static: x25519Keypair(bin(inputs.deviceStaticPrivate)), signing: ed25519Keypair(bin(inputs.deviceSigningSeed)) };
  const host = x25519Keypair(bin(inputs.hostStaticPrivate));
  const kemSeed = Buffer.concat([bin(inputs.kemSeedD), bin(inputs.kemSeedZ)]);
  const kem = ml_kem768.keygen(kemSeed);
  const encaps = ml_kem768.encapsulate(kem.publicKey, bin(inputs.encapsRandomnessM));
  const run = (browser: boolean) => {
    const init = pqInitiator({
      device, hostStatic: host.publicKey, room: inputs.room, ts: inputs.ts, browser,
      inputs: { ephemeral: bin(inputs.initiatorEphemeralPrivate), kemSeed },
    });
    const accepted = respondHandshake({
      host, room: inputs.room, payload: init.payload, sig: init.sig, now: inputs.ts,
      ephemeral: bin(inputs.responderEphemeralPrivate), encapsRandomness: bin(inputs.encapsRandomnessM),
    });
    const session = init.finish(accepted.response);
    if (!session.handshakeHash.equals(accepted.session.handshakeHash)) throw new Error("the two sides disagree on h");
    const response = decodeFrame(accepted.response);
    if (response?.type !== "response") throw new Error("no response");
    return {
      prologue: hex(prologue(inputs.room, device.signing.publicKey, false, browser, true)),
      message1: hex(init.message),
      initFrame: raw(init.payload),
      initSignature: raw(init.sig),
      message2: hex(response.message),
      responseFrame: raw(accepted.response),
      handshakeHash: hex(session.handshakeHash),
      initiatorSendKey: hex(session["sendKey"]),
      initiatorReceiveKey: hex(session["recvKey"]),
      initiatorFirstBox: raw(session.seal(bin(inputs.boxPlaintext))),
      responderFirstBox: raw(accepted.session.seal(bin(inputs.boxPlaintext))),
    };
  };
  const native = run(false);
  const browser = Object.fromEntries(Object.entries(run(true)).map(([key, value]) => [`browser${key[0]!.toUpperCase()}${key.slice(1)}`, value]));
  return {
    description: DESCRIPTION,
    protocolName: PQ_PROTOCOL_NAME,
    ...inputs,
    deviceStaticPublic: hex(device.static.publicKey),
    deviceSigningPublic: hex(device.signing.publicKey),
    hostStaticPublic: hex(host.publicKey),
    initiatorEphemeralPublic: hex(x25519Keypair(bin(inputs.initiatorEphemeralPrivate)).publicKey),
    responderEphemeralPublic: hex(x25519Keypair(bin(inputs.responderEphemeralPrivate)).publicKey),
    kemPublicKey: hex(kem.publicKey),
    kemCiphertext: hex(encaps.cipherText),
    kemSharedSecret: hex(encaps.sharedSecret),
    initPayload: hex(Buffer.from(JSON.stringify({ ts: inputs.ts }), "utf8")),
    responsePayload: hex(PQ_RESPONSE_PAYLOAD),
    sid: hex(x25519Keypair(bin(inputs.initiatorEphemeralPrivate)).publicKey.subarray(0, 8)),
    ...native,
    ...browser,
  };
}

if (import.meta.main) writeFileSync(VECTORS, JSON.stringify(vectors(defaultInputs()), null, 2) + "\n");
