import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { shake256 } from "../src/vendor/noble/hashes/sha3.js";
import { ml_kem768 } from "../src/vendor/noble/post-quantum/ml-kem.js";

type Acvp = {
  keyGen: { tcId: number; d: string; z: string; ek: string; dk: string }[];
  encapsulation: { tcId: number; ek: string; m: string; c: string; k: string }[];
  decapsulation: { tcId: number; dk: string; c: string; k: string }[];
};

const acvp = JSON.parse(
  readFileSync(new URL("../../../packages/YorozuWire/Tests/YorozuWireTests/Fixtures/mlkem768-acvp.json", import.meta.url), "utf8"),
) as Acvp;
const bin = (hex: string) => Buffer.from(hex, "hex");
const same = (actual: Uint8Array, expected: string, what: string) => assert.equal(Buffer.from(actual).toString("hex"), expected.toLowerCase(), what);

test("ML-KEM-768 keyGen matches every ACVP vector", () => {
  assert.ok(acvp.keyGen.length >= 10);
  for (const v of acvp.keyGen) {
    const keys = ml_kem768.keygen(Buffer.concat([bin(v.d), bin(v.z)]));
    same(keys.publicKey, v.ek, `keyGen ${v.tcId} ek`);
    same(keys.secretKey, v.dk, `keyGen ${v.tcId} dk`);
  }
});

test("ML-KEM-768 encapsulation matches every ACVP vector", () => {
  assert.ok(acvp.encapsulation.length >= 10);
  for (const v of acvp.encapsulation) {
    const { cipherText, sharedSecret } = ml_kem768.encapsulate(bin(v.ek), bin(v.m));
    same(cipherText, v.c, `encapsulation ${v.tcId} c`);
    same(sharedSecret, v.k, `encapsulation ${v.tcId} k`);
  }
});

test("ML-KEM-768 decapsulation matches every ACVP vector, implicit rejection included", () => {
  assert.ok(acvp.decapsulation.length >= 10);
  let rejected = 0;
  for (const v of acvp.decapsulation) {
    same(ml_kem768.decapsulate(bin(v.c), bin(v.dk)), v.k, `decapsulation ${v.tcId} k`);
    const z = bin(v.dk).subarray(-32);
    if (Buffer.from(shake256(Buffer.concat([z, bin(v.c)]), { dkLen: 32 })).toString("hex") === v.k.toLowerCase()) rejected++;
  }
  assert.ok(rejected > 0, "the set has invalid ciphertexts that take the implicit-rejection path");
  assert.ok(rejected < acvp.decapsulation.length, "the set has valid ciphertexts too");
});
