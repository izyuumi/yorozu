import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createPrivateKey, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { OLD_PLUGIN, connect } from '../src/connection.mjs';
import { parsePairing } from '../src/pairing.mjs';
import { b64, beginHandshake, HandshakeError, makeIdentity, signText, unb64 } from '../src/wire.mjs';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('./') && specifier.endsWith('.js') && context.parentURL) {
      const ts = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
      if (existsSync(ts)) return next(ts.href, context);
    }
    return next(specifier, context);
  },
});
const plugin = new URL('../../../../plugins/openclaw-yorozu/src/', import.meta.url);
const { Hub } = await import(new URL('hub.ts', plugin).href);
const { PendingPairings, pairingQuery } = await import(new URL('pairing.ts', plugin).href);
const wire = await import(new URL('wire.ts', plugin).href);

const fixtures = new URL('../../../../packages/YorozuWire/Tests/YorozuWireTests/Fixtures/', import.meta.url);
const vector = JSON.parse(readFileSync(new URL('pq-hybrid-kex.json', fixtures), 'utf8'));
const acvp = JSON.parse(readFileSync(new URL('mlkem768-acvp.json', fixtures), 'utf8'));
const subtle = globalThis.crypto.subtle;
const bin = (text) => Uint8Array.from(Buffer.from(text, 'hex'));
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const concat = (...parts) => Uint8Array.from(Buffer.concat(parts));
const X25519_PKCS8 = bin('302e020100300506032b656e04220420');
const ED25519_PKCS8 = bin('302e020100300506032b657004220420');

const x25519 = async (priv, pub) => ({
  privateKey: await subtle.importKey('pkcs8', concat(X25519_PKCS8, priv), 'X25519', false, ['deriveBits']),
  publicKey: await subtle.importKey('raw', pub, 'X25519', true, []),
});

async function vectorHandshake(overrides = {}) {
  const identity = {
    signingPrivate: await subtle.importKey('pkcs8', concat(ED25519_PKCS8, bin(vector.deviceSigningSeed)), 'Ed25519', false, ['sign']),
    signingPublic: bin(vector.deviceSigningPublic),
  };
  const pairing = { hostKey: bin(vector.hostStaticPublic), room: vector.room, browser: true, pq: true, identity, ...overrides };
  const handshake = await beginHandshake(pairing, {
    now: vector.ts,
    ephemeral: await x25519(bin(vector.initiatorEphemeralPrivate), bin(vector.initiatorEphemeralPublic)),
    noise: await x25519(bin(vector.deviceStaticPrivate), bin(vector.deviceStaticPublic)),
    kemSeed: concat(bin(vector.kemSeedD), bin(vector.kemSeedZ)),
  });
  return { identity, handshake };
}

const hostStatic = () => wire.x25519Keypair(bin(vector.hostStaticPrivate));
const respond = async (identity, init, room = vector.room, extra = {}) => wire.respondHandshake({
  host: hostStatic(), room, payload: init, sig: await signText(identity, init), now: vector.ts, ...extra,
});

test('ML-KEM-768 in @noble/post-quantum matches every ACVP keyGen, encapsulation and decapsulation vector', () => {
  assert.ok(acvp.keyGen.length >= 10 && acvp.encapsulation.length >= 10 && acvp.decapsulation.length >= 10);
  for (const v of acvp.keyGen) {
    const keys = ml_kem768.keygen(concat(bin(v.d), bin(v.z)));
    assert.equal(hex(keys.publicKey), v.ek.toLowerCase(), `keyGen ${v.tcId} ek`);
    assert.equal(hex(keys.secretKey), v.dk.toLowerCase(), `keyGen ${v.tcId} dk`);
  }
  for (const v of acvp.encapsulation) {
    const { cipherText, sharedSecret } = ml_kem768.encapsulate(bin(v.ek), bin(v.m));
    assert.equal(hex(cipherText), v.c.toLowerCase(), `encapsulation ${v.tcId} c`);
    assert.equal(hex(sharedSecret), v.k.toLowerCase(), `encapsulation ${v.tcId} k`);
  }
  for (const v of acvp.decapsulation) {
    assert.equal(hex(ml_kem768.decapsulate(bin(v.c), bin(v.dk))), v.k.toLowerCase(), `decapsulation ${v.tcId} k`);
  }
});

test('browser vectors: the init frame, message 1 and signature match the shared fixture', async () => {
  const { identity, handshake } = await vectorHandshake();
  assert.equal(handshake.pq, true);
  const frame = unb64(handshake.init);
  assert.equal(frame[0], 0x25);
  assert.equal(hex(frame), vector.browserInitFrame);
  assert.equal(hex(frame.subarray(33)), vector.browserMessage1);
  assert.equal(hex(unb64(await signText(identity, handshake.init))), vector.browserInitSignature);
});

test('browser vectors: the response gives the fixture h, split keys and first boxes', async () => {
  const { handshake } = await vectorHandshake();
  const session = await handshake.finish(bin(vector.browserResponseFrame));
  assert.equal(hex(session.handshakeHash), vector.browserHandshakeHash);
  const plaintext = Buffer.from(vector.boxPlaintext, 'hex').toString('utf8');
  const sent = unb64(session.seal(JSON.parse(plaintext)));
  assert.equal(hex(sent), vector.browserInitiatorFirstBox);
  const nonce = new Uint8Array(12);
  assert.equal(hex(sent.subarray(17)), hex(chacha20poly1305(bin(vector.browserInitiatorSendKey), nonce).encrypt(bin(vector.boxPlaintext))));
  const received = bin(vector.browserResponderFirstBox);
  assert.equal(hex(chacha20poly1305(bin(vector.browserInitiatorReceiveKey), nonce).decrypt(received.subarray(17))), vector.boxPlaintext);
  assert.deepEqual(session.open(received), JSON.parse(plaintext));
});

test('the real TS responder accepts the browser 0x25 init and both sides agree on h and the boxes', async () => {
  const { identity, handshake } = await vectorHandshake();
  const accepted = await respond(identity, handshake.init, vector.room, {
    ephemeral: bin(vector.responderEphemeralPrivate), encapsRandomness: bin(vector.encapsRandomnessM),
  });
  assert.equal(accepted.kex, 'pq1');
  assert.equal(accepted.browser, true);
  assert.equal(hex(unb64(accepted.response)), vector.browserResponseFrame);
  const session = await handshake.finish(unb64(accepted.response));
  assert.equal(hex(session.handshakeHash), hex(accepted.session.handshakeHash));
  const frame = wire.decodeFrame(session.seal({ kind: 'ping' }));
  assert.deepEqual(JSON.parse(accepted.session.open(frame).toString('utf8')), { kind: 'ping' });
  assert.deepEqual(session.open(unb64(accepted.session.seal(Buffer.from('{"kind":"pong"}')))), { kind: 'pong' });
});

test('every handshake message 1 carries a fresh ML-KEM key', async () => {
  const identity = await makeIdentity(true);
  const pairing = { hostKey: bin(vector.hostStaticPublic), room: vector.room, browser: true, pq: true, identity };
  const ephemeral = await x25519(bin(vector.initiatorEphemeralPrivate), bin(vector.initiatorEphemeralPublic));
  const noise = await x25519(bin(vector.deviceStaticPrivate), bin(vector.deviceStaticPublic));
  const sealedKeys = new Set();
  for (let i = 0; i < 4; i++) {
    const { init } = await beginHandshake(pairing, { now: vector.ts, ephemeral, noise });
    sealedKeys.add(hex(unb64(init).subarray(65, 65 + 1184 + 16)));
  }
  assert.equal(sealedKeys.size, 4, 'same e, s and h, so equal ciphertexts would mean a reused ek');
});

test('a pinned initiator refuses a classical 0x12 response with a HandshakeError', async () => {
  const { handshake } = await vectorHandshake();
  const sid = bin(vector.sid);
  const classical = concat(Uint8Array.of(0x12), sid, new Uint8Array(48).fill(7));
  await assert.rejects(handshake.finish(classical), HandshakeError);
  assert.equal(await handshake.finish(bin(vector.browserResponseFrame)), undefined, 'one response per handshake');
});

test('a flipped byte in ek, ct or the pq prologue fails the handshake', async () => {
  for (const offset of [65, 65 + 600, 65 + 1199]) {
    const { identity, handshake } = await vectorHandshake();
    const frame = unb64(handshake.init);
    frame[offset] ^= 1;
    await assert.rejects(respond(identity, b64(frame)), wire.HandshakeError, `ek byte ${offset}`);
  }
  for (const offset of [41, 41 + 500, 41 + 1103]) {
    const { handshake } = await vectorHandshake();
    const frame = bin(vector.browserResponseFrame);
    frame[offset] ^= 1;
    await assert.rejects(handshake.finish(frame), HandshakeError, `ct byte ${offset}`);
  }
  const { identity, handshake } = await vectorHandshake({ room: vector.room + 'x' });
  await assert.rejects(respond(identity, handshake.init), wire.HandshakeError);
  const forged = await vectorHandshake();
  const response = bin(vector.browserResponseFrame);
  response[response.length - 1] ^= 1;
  await assert.rejects(forged.handshake.finish(response), HandshakeError);
});

test('splicing classical and pq1 messages fails closed in both directions', async () => {
  const classical = await vectorHandshake({ pq: false });
  assert.equal(unb64(classical.handshake.init)[0], 0x21);
  assert.equal(await classical.handshake.finish(bin(vector.browserResponseFrame)), undefined, 'a classical initiator ignores 0x16');
  const spliced = bin(vector.browserResponseFrame);
  spliced[0] = 0x12;
  await assert.rejects(classical.handshake.finish(spliced));
  const pq = await vectorHandshake();
  const reframed = unb64(pq.handshake.init);
  reframed[0] = 0x21;
  await assert.rejects(respond(pq.identity, b64(reframed)), wire.HandshakeError);
  const accepted = await respond(classical.identity, classical.handshake.init);
  assert.equal(accepted.kex, 'classical');
  const response = unb64(accepted.response);
  assert.equal(await pq.handshake.finish(concat(Uint8Array.of(0x16), response.subarray(1))), undefined, 'too short for 0x16');
  await assert.rejects(pq.handshake.finish(response), HandshakeError);
});

test('parsePairing reads pq=1 only from browser invites', () => {
  const host = { relayUrl: 'wss://relay.yumi.to', hostStatic: new Uint8Array(32).fill(1), token: 'dG9rZW4', room: b64(new Uint8Array(32).fill(2)), secret: b64(new Uint8Array(32).fill(3)) };
  const link = (opts) => 'yorozu://pair?' + pairingQuery({ ...host, ...opts });
  assert.equal(parsePairing(link({ browser: true, pq: true })).pq, true);
  assert.equal(Object.hasOwn(parsePairing(link({ browser: true })), 'pq'), false);
  assert.equal(Object.hasOwn(parsePairing(link({ pq: true }), undefined, true), 'pq'), false);
  assert.throws(() => parsePairing(link({ browser: true, pq: true }) + '&pq=1'), /Invalid link/);
});

const waitFor = async (read, description) => {
  const deadline = Date.now() + 8000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw Error('Timed out: ' + description);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const pace = () => new Promise((resolve) => setTimeout(resolve, 50));

async function pqHost({ dropPq = false } = {}) {
  const { startRelay } = await import('../../../relay/src/index.ts');
  const { connectMac, mintToken } = await import('../../../relay/src/testing.ts');
  const relay = await startRelay(0);
  const signing = wire.ed25519Keypair();
  const identity = { pub: wire.b64u(signing.publicKey), priv: createPrivateKey({ key: Buffer.concat([Buffer.from(ED25519_PKCS8), signing.privateKey]), format: 'der', type: 'pkcs8' }) };
  const keys = { static: wire.x25519Keypair(), room: wire.roomId(signing.publicKey) };
  const pending = new PendingPairings();
  const listed = new Map();
  const inits = [], messages = [], pins = [];
  let mac;
  const announce = () => mac.send({ type: 'devices', devices: [...listed.keys()] });
  const hub = new Hub({
    keys,
    peerInfo: () => ({ app: 'pq-test', protocolMin: 3, protocolMax: 3, capabilities: [] }),
    staticKeyOf: async (key) => listed.get(key),
    pinPq: async (key) => {
      pins.push(key);
      if (listed.has(key)) listed.set(key, { ...listed.get(key), kex: 'pq1' });
    },
    browser: {
      canPair: (accepted, at) => pending.acceptsBrowser(accepted.payload.proof, wire.b64u(accepted.deviceStatic), wire.b64u(accepted.deviceSigningKey), at),
      authorize: async (accepted, known, stillPending) => {
        const id = wire.b64u(accepted.deviceSigningKey);
        if (!stillPending()) return false;
        if (known) return listed.get(id)?.browser === true;
        if (listed.has(id) || !pending.spend(accepted.payload.proof, wire.b64u(accepted.deviceStatic), id, Date.now(), true)) return false;
        listed.set(id, { browser: true });
        announce();
        return true;
      },
    },
    onMessage: (message) => messages.push(message),
    dispatch: async ({ event, reply }) => {
      if (event.kind !== 'conv_list') return false;
      reply([{ kind: 'conv_list', data: { conversations: [] } }]);
      return true;
    },
  });
  mac = await connectMac(relay.port, identity);
  announce();
  const link = { path: 'relay', send(payloads) {
    for (const payload of payloads) mac.send({ type: 'frame', payload, sig: wire.signFrame(signing.privateKey, payload) });
  } };
  let chain = Promise.resolve();
  mac.ws.on('message', (raw) => {
    const value = JSON.parse(raw.toString());
    if (value.type !== 'frame') return;
    chain = chain.then(async () => {
      const frame = wire.decodeFrame(value.payload);
      if (frame?.type === 'init') {
        inits.push(Buffer.from(value.payload, 'base64url')[0]);
        if (!(dropPq && frame.pq)) await hub.handshake(value.payload, value.sig, link);
      } else if (frame?.type === 'box') {
        const opened = hub.open(frame, link);
        if (opened) await hub.handle(opened);
      }
      if (typeof value.seq === 'number') mac.send({ type: 'ack', seq: value.seq });
    });
  });
  mac.ws.on('close', () => hub.detach(link));
  const tokens = { ...mac, next: async () => { for (;;) { const value = await mac.next(); if (value.type === 'token') return value; } } };
  return {
    hub, listed, inits, messages, pins,
    relay: `ws://127.0.0.1:${relay.port}/`,
    async link(pq) {
      return 'yorozu://pair?' + pairingQuery({
        relayUrl: `ws://127.0.0.1:${relay.port}`, hostStatic: keys.static.publicKey, token: await mintToken(tokens),
        room: keys.room, secret: pending.add(Date.now() + 600_000, Date.now(), true), browser: true, pq,
      });
    },
    async stop() { mac.ws.close(); await relay.close(); },
  };
}

function recorder() {
  const state = { status: undefined, events: [], saved: [], pinned: [], removed: undefined };
  state.hooks = {
    status: (value) => { state.status = value; },
    event: (value) => state.events.push(value),
    paired: (record) => { state.saved.push(structuredClone(record)); },
    pinned: (record) => { state.pinned.push(structuredClone(record)); },
    removed: (reason) => { state.removed = reason; },
  };
  return state;
}

test('a browser invited with pq=1 pairs over 0x25 with the real host and carries 100 box frames each way', { timeout: 30_000 }, async () => {
  const host = await pqHost();
  let connection;
  try {
    const device = { ...parsePairing(await host.link(true), host.relay), identity: await makeIdentity(true) };
    assert.equal(device.pq, true);
    const id = wire.b64u(device.identity.signingPublic);
    const seen = recorder();
    connection = connect(device, seen.hooks);
    await waitFor(() => seen.status === 'Connected', 'pq pairing');
    assert.deepEqual(host.inits, [0x25]);
    assert.deepEqual(host.listed.get(id), { browser: true, kex: 'pq1' });
    assert.deepEqual(host.pins, [id]);
    assert.equal(seen.saved.length, 1);
    assert.equal(seen.saved[0].pq, true);
    assert.equal(Object.hasOwn(seen.saved[0], 'secret'), false);
    const convId = randomUUID();
    for (let i = 0; i < 100; i++) {
      assert.equal(await connection.send('message', { convId, messageId: randomUUID(), text: 'to host ' + i }), true);
      await pace();
    }
    await waitFor(() => host.messages.length === 100, '100 frames at the host');
    assert.deepEqual(host.messages.map((m) => m.text), Array.from({ length: 100 }, (_, i) => 'to host ' + i));
    for (let i = 0; i < 100; i++) {
      host.hub.broadcast([{ kind: 'reply', data: { convId, messageId: randomUUID(), text: 'to browser ' + i, ts: Date.now() } }]);
      await pace();
    }
    const replies = () => seen.events.filter((e) => e.kind === 'reply');
    await waitFor(() => replies().length === 100, '100 frames at the browser');
    assert.deepEqual(replies().map((e) => e.data.text), Array.from({ length: 100 }, (_, i) => 'to browser ' + i));
    assert.deepEqual(host.inits, [0x25]);
  } finally {
    connection?.close();
    await host.stop();
  }
});

test('an unpinned browser pairs classically, pins from the confirmation peer_info and reconnects over 0x25 on the same launch', { timeout: 30_000 }, async () => {
  const host = await pqHost();
  let connection;
  try {
    const device = { ...parsePairing(await host.link(false), host.relay), identity: await makeIdentity(true) };
    assert.equal(device.pq, undefined);
    const id = wire.b64u(device.identity.signingPublic);
    const seen = recorder();
    connection = connect(device, seen.hooks);
    await waitFor(() => seen.status === 'Connected' && host.inits.length === 2, 'upgrade to pq');
    assert.deepEqual(host.inits, [0x21, 0x25]);
    assert.deepEqual(host.listed.get(id), { browser: true, kex: 'pq1' });
    assert.equal(seen.saved.length, 1);
    assert.equal(seen.saved[0].pq, true, 'the pin is saved with the pairing');
    assert.deepEqual(seen.pinned, []);
    assert.equal(await connection.send('message', { convId: randomUUID(), messageId: randomUUID(), text: 'after upgrade' }), true);
    await waitFor(() => host.messages.length === 1, 'message after upgrade');
    connection.close();

    host.listed.set(id, { browser: true });
    const { pq: _, ...older } = seen.saved[0];
    const resumed = recorder();
    resumed.hooks.paired = () => assert.fail('an already paired browser does not pair again');
    connection = connect(older, resumed.hooks);
    await waitFor(() => resumed.status === 'Connected' && host.inits.length === 4, 'already paired browser upgrades');
    assert.deepEqual(host.inits.slice(2), [0x21, 0x25]);
    assert.equal(resumed.pinned.length, 1);
    assert.equal(resumed.pinned[0].pq, true);
    assert.deepEqual(host.listed.get(id), { browser: true, kex: 'pq1' });
  } finally {
    connection?.close();
    await host.stop();
  }
});

test('a pinned browser whose 0x25 init gets no answer shows the update message and never sends a classical init', { timeout: 30_000 }, async () => {
  const host = await pqHost({ dropPq: true });
  let connection;
  try {
    const device = { ...parsePairing(await host.link(true), host.relay), identity: await makeIdentity(true) };
    const seen = recorder();
    connection = connect(device, seen.hooks, { handshakeTimeout: 300 });
    await waitFor(() => seen.status === OLD_PLUGIN, 'update message');
    await waitFor(() => host.inits.length >= 2, 'pq retry on backoff');
    assert.ok(host.inits.every((head) => head === 0x25), JSON.stringify(host.inits));
    assert.deepEqual(seen.saved, []);
    assert.equal(host.listed.size, 0);
  } finally {
    connection?.close();
    await host.stop();
  }
});
