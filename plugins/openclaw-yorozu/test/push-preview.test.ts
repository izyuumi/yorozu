import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./runtime.js" || specifier === "./sessions.js") {
      return { url: new URL("./push-preview-stub.js", import.meta.url).href, shortCircuit: true };
    }
    if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL) {
      const ts = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(ts)) return next(ts.href, context);
    }
    return next(specifier, context);
  },
});
const { devicePreviewKey, pqPreviewKey, previewKey, previewPlaintext, sealPreview } = await import("../src/push.ts");
const { b64u, x25519Keypair } = await import("../src/wire.ts");

function sealWithNonce(key: Uint8Array, plaintext: Uint8Array, nonce: Uint8Array): { n: string; c: string } {
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { n: b64u(nonce), c: b64u(sealed) };
}

const url = new URL("../../../packages/YorozuWire/Tests/YorozuWireTests/Fixtures/push-preview.json", import.meta.url);

test("fixed-nonce seal matches the fixture Swift PushPreview.open reads", () => {
  const host = x25519Keypair(Buffer.alloc(32, 1));
  const device = x25519Keypair(Buffer.alloc(32, 3));
  const preview = { b: "今日の予定は a/b です", c: "reply" as const, e: "AbCd1234", t: "Morning plan", v: "conv-1" };
  const key = previewKey(host.privateKey, b64u(device.publicKey));
  const plaintext = previewPlaintext(preview);
  const deviceKey = b64u(Buffer.alloc(32, 5));
  const pqKey = pqPreviewKey(deviceKey);
  assert.ok(key && plaintext && pqKey);
  const built = {
    hostStaticPub: b64u(host.publicKey),
    deviceStaticPriv: b64u(device.privateKey),
    key: b64u(key),
    preview,
    ...sealWithNonce(key, plaintext, Buffer.alloc(12, 7)),
    pq: { deviceKey, key: b64u(pqKey), ...sealWithNonce(pqKey, plaintext, Buffer.alloc(12, 8)) },
  };
  if (process.env.UPDATE_FIXTURES) writeFileSync(url, `${JSON.stringify(built, null, 2)}\n`);
  assert.deepEqual(built, JSON.parse(readFileSync(url, "utf8")));
});

test("a device with a pq1 preview key gets the PQ-derived key and never the classical one", () => {
  const host = x25519Keypair();
  const staticPub = b64u(x25519Keypair().publicKey);
  const classical = previewKey(host.privateKey, staticPub);
  const deviceKey = b64u(randomBytes(32));
  const pq = devicePreviewKey(host.privateKey, { staticPub, previewKey: deviceKey });
  assert.ok(classical && pq);
  assert.deepEqual(pq, pqPreviewKey(deviceKey));
  assert.notDeepEqual(pq, classical);
  assert.equal(devicePreviewKey(host.privateKey, { staticPub, previewKey: "broken" }), null, "a bad PQ key sends no preview, not a classical one");
  assert.deepEqual(devicePreviewKey(host.privateKey, { staticPub }), classical, "devices without a PQ key keep the classical key");
  assert.equal(devicePreviewKey(host.privateKey, {}), null);
});

test("sealPreview draws a fresh nonce by default", () => {
  const key = Buffer.alloc(32, 9);
  const a = sealPreview(key, Buffer.from("x"));
  const b = sealPreview(key, Buffer.from("x"));
  assert.equal(Buffer.from(a.n, "base64url").length, 12);
  assert.notEqual(a.n, b.n);
  assert.deepEqual(sealWithNonce(key, Buffer.from("x"), Buffer.from(a.n, "base64url")), a);
});
