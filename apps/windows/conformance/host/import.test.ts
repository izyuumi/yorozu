import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { b64u, ed25519Keypair, x25519Keypair } from "../../../../plugins/openclaw-yorozu/src/wire.ts";
import { fakeHost, probe } from "./fake-host.ts";

const { WebSocketServer } = createRequire(new URL("../../../relay/package.json", import.meta.url))("ws") as {
  WebSocketServer: new (opts: { host: string; port: number }) => any;
};

test("already enrolled desktop identity completes handshake against a host that already pinned pq1", { timeout: 25000 }, async t => {
  const host = await fakeHost(["pq-kex-1"]); t.after(() => host.stop());
  const ed = ed25519Keypair();
  const x = x25519Keypair();
  const devicePub = b64u(ed.publicKey);
  host.seedDevice(devicePub, b64u(x.publicKey), { pq: true });

  const info = host.hostInfo();
  const dir = await mkdtemp(join(tmpdir(), "yorozu-enrolled-pq-pinned-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "pairing.bin"), JSON.stringify({
    v: 1,
    relay: info.relay,
    room: info.room,
    hostKey: info.hostKey,
    edPriv: b64u(ed.privateKey),
    xPriv: b64u(x.privateKey),
    standing: "known",
    pq: true,
    pairedAt: 1764307200000,
  }));

  const p = probe(dir); t.after(() => p.quit());
  await p.wait(e => e.ev === "conn" && e.state === "Open");
  assert.equal(host.pairCount(), 0);
  assert.equal(host.devices.size, 1);

  p.send({ cmd: "new" });
  const conv = await p.wait(e => e.ev === "conv");
  p.send({ cmd: "send", convId: conv.convId, text: "hello from enrolled pq1" });
  await p.wait(e => e.ev === "reply" && e.convId === conv.convId);
  assert.equal(host.messages.at(-1)?.text, "hello from enrolled pq1");
});

test("already enrolled classical identity upgrades via pq re-handshake and host pins pq1", { timeout: 25000 }, async t => {
  const host = await fakeHost(["pq-kex-1"]); t.after(() => host.stop());
  const ed = ed25519Keypair();
  const x = x25519Keypair();
  const devicePub = b64u(ed.publicKey);
  host.seedDevice(devicePub, b64u(x.publicKey), { pq: false });
  assert.equal(host.pinnedPq.has(devicePub), false);

  const info = host.hostInfo();
  const dir = await mkdtemp(join(tmpdir(), "yorozu-enrolled-pq-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "pairing.bin"), JSON.stringify({
    v: 1,
    relay: info.relay,
    room: info.room,
    hostKey: info.hostKey,
    edPriv: b64u(ed.privateKey),
    xPriv: b64u(x.privateKey),
    standing: "known",
    pq: false,
    pairedAt: 1764307200000,
  }));

  const p = probe(dir); t.after(() => p.quit());
  await p.wait(e => e.ev === "conn" && e.state === "Open");
  assert.equal(host.pairCount(), 0);
  assert.equal(host.pinnedPq.has(devicePub), true);
  const stored = JSON.parse(await readFile(join(dir, "pairing.bin"), "utf8"));
  assert.equal(stored.pq, true);

  p.send({ cmd: "new" });
  const conv = await p.wait(e => e.ev === "conv");
  p.send({ cmd: "send", convId: conv.convId, text: "after pq upgrade" });
  await p.wait(e => e.ev === "reply" && e.convId === conv.convId);
  assert.equal(host.messages.at(-1)?.text, "after pq upgrade");
});

test("4102 replaced stops reconnect loop and retry redials", { timeout: 20000 }, async t => {
  let dials = 0;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise<void>(resolve => wss.close(() => resolve())));
  await once(wss, "listening");
  const address = wss.address();
  assert.ok(address && typeof address !== "string");

  wss.on("connection", (ws: any) => {
    dials++;
    const attempt = dials;
    ws.send(JSON.stringify({ type: "nonce", nonce: `n-${attempt}` }));
    ws.on("message", (raw: Buffer) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "join") {
        ws.send(JSON.stringify({ type: "joined", roomId: msg.roomId, ownerOnline: false, flowControl: false }));
        if (attempt === 1) {
          ws.close(4102, "replaced");
        }
      }
    });
  });

  const ed = ed25519Keypair();
  const x = x25519Keypair();
  const hostStatic = x25519Keypair();
  const dir = await mkdtemp(join(tmpdir(), "yorozu-4102-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "pairing.bin"), JSON.stringify({
    v: 1,
    relay: `ws://127.0.0.1:${address.port}`,
    room: b64u(Buffer.alloc(32, 0x42)),
    hostKey: b64u(hostStatic.publicKey),
    edPriv: b64u(ed.privateKey),
    xPriv: b64u(x.privateKey),
    standing: "known",
    pq: false,
    pairedAt: 1764307200000,
  }));

  const p = probe(dir); t.after(() => p.quit());
  await p.wait(e => e.ev === "close" && e.code === 4102);
  await p.wait(e => e.ev === "conn" && e.state === "Idle");
  await new Promise(r => setTimeout(r, 350));
  assert.equal(dials, 1);

  const from = p.events.length;
  p.send({ cmd: "snapshot" });
  const snap = await p.wait(e => e.ev === "snapshot", from);
  assert.equal(snap.replaced, true);
  assert.match(snap.status, /other app/);
  assert.equal(snap.pairing.state, "paired");

  const retryFrom = p.events.length;
  p.send({ cmd: "retry" });
  await p.wait(e => e.ev === "conn" && e.state === "Joined", retryFrom);
  assert.equal(dials, 2);
});

test("shared relay link retains a displaced client's send until Retry", async t => {
  const host = await fakeHost();
  t.after(() => host.stop());
  const ed = ed25519Keypair();
  const x = x25519Keypair();
  host.seedDevice(b64u(ed.publicKey), b64u(x.publicKey), { pq: true });
  async function openClient() {
    const dir = await mkdtemp(join(tmpdir(), "yorozu-shared-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "pairing.bin"), JSON.stringify({
      ...host.hostInfo(), v: 1, edPriv: b64u(ed.privateKey), xPriv: b64u(x.privateKey),
      standing: "known", pq: true, pairedAt: 1764307200000,
    }));
    const client = probe(dir);
    t.after(() => client.quit());
    await client.wait(e => e.ev === "conn" && e.state === "Open");
    return client;
  }
  const first = await openClient();
  await openClient();
  first.send({ cmd: "new" });
  const { convId } = await first.wait(e => e.ev === "conv");
  first.send({ cmd: "send", convId, text: "retained message" });
  const { messageId } = await first.wait(e => e.ev === "mark" && e.mark === "sent");
  await first.wait(e => e.ev === "conn" && e.state === "Idle");
  const deadline = Date.now() + 8000;
  let snap: any;
  do {
    const from = first.events.length;
    first.send({ cmd: "snapshot" });
    snap = await first.wait(e => e.ev === "snapshot", from);
  } while (snap.replaced !== true && Date.now() < deadline);
  assert.equal(snap.replaced, true);
  assert.equal(host.messages.length, 0);
  first.send({ cmd: "retry" });
  await first.wait(e => e.ev === "reply" && e.convId === convId);
  assert.deepEqual(host.messages.map(m => [m.messageId, m.text]), [[messageId, "retained message"]]);
});
