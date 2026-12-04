import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { test } from "node:test";

import { b64u, decodeFrame, ed25519Keypair, helloProof, respondHandshake, roomId, x25519Keypair } from "../../../../plugins/openclaw-yorozu/src/wire.ts";

test("Rust pq1 initiator and TS responder exchange 100 boxes each way", { timeout: 15000 }, async t => {
  const host = x25519Keypair();
  const room = roomId(ed25519Keypair().publicKey);
  const bin = process.env.YOROZU_PROBE_BIN;
  assert.ok(bin && existsSync(bin), "YOROZU_PROBE_BIN must point to the built probe");
  const child = spawn(bin, ["--pq-wire", b64u(host.publicKey), room], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.kill());
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const { payload, sig } = JSON.parse((await lines.next()).value);
  const { response, session, kex, deviceStatic, deviceSigningKey, payload: body } = respondHandshake({ host, room, payload, sig });
  assert.equal(kex, "pq1");
  assert.equal(body.proof, helloProof("conformance", b64u(deviceStatic), b64u(deviceSigningKey)));
  child.stdin.write(response + "\n");
  for (let i = 0; i < 100; i++) {
    const frame = decodeFrame((await lines.next()).value);
    assert.ok(frame?.type === "box");
    assert.equal(frame.counter, i);
    assert.equal(session.open(frame)?.toString(), `device ${i}`);
    child.stdin.write(session.seal(Buffer.from(`host ${i}`)) + "\n");
  }
  assert.deepEqual(await exited, [0, null]);
});
