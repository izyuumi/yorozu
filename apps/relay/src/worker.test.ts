/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import {
  AUTH_TIMEOUT_MS,
  CLOSE_HOST_OFFLINE,
  CLOSE_POLICY,
  MAX_DEVICES,
  NOTIFY_BODY,
  ROOM_IDLE_TTL_MS,
  type Notify,
} from "./protocol.js";
import * as apns from "./apns.js";
import { Room, type Env } from "./worker.js";
import { conformance, fakeRoom } from "./conformance.test.js";
import { cancelAlarms, closeSockets, waitForRoomSockets } from "./worker-sockets.test.js";

const ED25519 = { name: "Ed25519" } as const;
const DEVICE_TOKEN = "a".repeat(64);
const SECOND_DEVICE_TOKEN = "b".repeat(64);
const REPLACEMENT_TOKEN = "c".repeat(64);

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

interface Keys {
  pub: string;
  priv: CryptoKey;
}

async function keypair(): Promise<Keys> {
  const pair = (await crypto.subtle.generateKey(ED25519, true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { pub: toBase64Url(raw), priv: pair.privateKey };
}

async function sign(data: string, keys: Keys): Promise<string> {
  const sig = await crypto.subtle.sign(ED25519, keys.priv, new TextEncoder().encode(data));
  return toBase64Url(new Uint8Array(sig));
}

async function roomId(pubkey: string): Promise<string> {
  const bin = atob(pubkey.replace(/-/g, "+").replace(/_/g, "/"));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    Uint8Array.from(bin, (c) => c.charCodeAt(0)),
  );
  return toBase64Url(new Uint8Array(digest));
}

type Client = Awaited<ReturnType<typeof connect>>;
const sockets = new Map<WebSocket, string>();

async function connect(room: string) {
  const response = await SELF.fetch(`https://relay.test/?room=${encodeURIComponent(room)}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  const queue: any[] = [];
  const waiters: ((v: any) => void)[] = [];
  let closeCode: number | null = null;
  let closeReason = "";
  const closers: ((v: number) => void)[] = [];
  const phones: number[] = [];
  ws.addEventListener("message", (event: MessageEvent) => {
    const msg = JSON.parse(String(event.data));
    if (msg.type === "phones") return void phones.push(msg.count);
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else queue.push(msg);
  });
  ws.addEventListener("close", (event: CloseEvent) => {
    closeCode = event.code;
    closeReason = event.reason;
    for (const done of closers.splice(0)) done(event.code);
  });
  ws.accept();
  sockets.set(ws, room);
  return {
    ws,
    phones,
    send: (msg: unknown) => ws.send(JSON.stringify(msg)),
    raw: (text: string) => ws.send(text),
    close: (code?: number, reason?: string) => ws.close(code, reason),
    next: (): Promise<any> =>
      queue.length > 0 ? Promise.resolve(queue.shift()!) : new Promise((r) => waiters.push(r)),
    closed: (): Promise<number> =>
      closeCode !== null ? Promise.resolve(closeCode) : new Promise((r) => closers.push(r)),
    closedReason: async (): Promise<string> => {
      if (closeCode === null) await new Promise<number>((r) => closers.push(r));
      return closeReason;
    },
  };
}

const room = (name: string) => {
  const rooms = (env as unknown as Env).ROOM;
  return rooms.get(rooms.idFromName(name));
};

conformance({
  keypair: async () => {
    const keys = await keypair();
    return { pub: keys.pub, sign: (data) => sign(data, keys) };
  },
  roomId,
  connect,
  advance: (name, ms) =>
    runInDurableObject(room(name), async (_room, state) => {
      const tokens = await state.storage.list<number>({ prefix: "t:" });
      for (const [key, expiresAt] of tokens) await state.storage.put(key, expiresAt - ms);
    }),
});

async function connectMac(keys: Keys): Promise<Client> {
  const room = await roomId(keys.pub);
  const mac = await connect(room);
  const { nonce } = await mac.next();
  mac.send({ type: "register", pubkey: keys.pub, nonceSig: await sign(nonce, keys) });
  expect(await mac.next()).toMatchObject({ type: "registered", roomId: room });
  return mac;
}

async function mintToken(mac: Client): Promise<string> {
  mac.send({ type: "mint" });
  const { token } = await mac.next();
  return token as string;
}

async function connectPhone(room: string, token: string) {
  const keys = await keypair();
  const phone = await connect(room);
  await phone.next();
  phone.send({
    type: "join",
    roomId: room,
    token,
    phonePubkey: keys.pub,
    sig: await sign(token, keys),
  });
  return { phone, keys };
}

async function frame(client: Client, payload: string, keys: Keys): Promise<void> {
  client.send({ type: "frame", payload, sig: await sign(payload, keys) });
}

test("the phone count reaches the mac that holds the room, not one it replaced", async () => {
  const keys = await keypair();
  const name = await roomId(keys.pub);
  const holder = await connect(name);
  const replaced = await connect(name);
  const register = async (mac: Client) => {
    const { nonce } = await mac.next();
    mac.send({ type: "register", pubkey: keys.pub, nonceSig: await sign(nonce, keys) });
    expect(await mac.next()).toMatchObject({ type: "registered" });
  };
  await register(replaced);
  await register(holder);

  const { phone } = await connectPhone(name, await mintToken(holder));
  expect(await phone.next()).toMatchObject({ type: "joined", ownerOnline: true });
  await vi.waitFor(() => expect(holder.phones).toEqual([1]));
  expect(replaced.phones).toEqual([]);
});

test("a plain GET answers without upgrading, and an upgrade needs a room", async () => {
  expect(await (await SELF.fetch("https://relay.test/")).text()).toBe("yorozu relay\n");
  const missing = await SELF.fetch("https://relay.test/", { headers: { Upgrade: "websocket" } });
  expect(missing.status).toBe(400);
});

test("an address that keeps dialling is refused before any object is touched", async () => {
  const name = "A".repeat(43);
  const dial = () =>
    SELF.fetch(`https://relay.test/?room=${name}`, {
      headers: { Upgrade: "websocket", "CF-Connecting-IP": "203.0.113.7" },
    });
  const rooms = (env as unknown as Env).ROOM;
  const named = vi.spyOn(rooms, "idFromName");
  try {
    let accepted = 0;
    let refused: Response | undefined;
    while (!refused && accepted <= 60) {
      const response = await dial();
      if (response.status === 429) refused = response;
      else {
        expect(response.status).toBe(101);
        const ws = response.webSocket!;
        ws.accept();
        sockets.set(ws, name);
        ws.close();
        accepted++;
      }
    }
    expect(refused).toBeDefined();
    expect(accepted).toBeGreaterThanOrEqual(30);
    expect(named).toHaveBeenCalledTimes(accepted);
  } finally {
    named.mockRestore();
  }
});

test.each([
  "short",
  "A".repeat(42),
  "A".repeat(44),
  "A".repeat(42) + "=",
  "A".repeat(42) + "+",
  "A".repeat(42) + "/",
  "A".repeat(42) + " ",
])("a room that no key could hash to is refused before any object is touched (%s)", async (room) => {
  const rooms = (env as unknown as Env).ROOM;
  const named = vi.spyOn(rooms, "idFromName");
  try {
    const response = await SELF.fetch(`https://relay.test/?room=${encodeURIComponent(room)}`, {
      headers: { Upgrade: "websocket" },
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("bad ?room");
    expect(named).not.toHaveBeenCalled();
  } finally {
    named.mockRestore();
  }
});

test("a socket that never registers or joins is closed at the auth deadline", async () => {
  const name = fakeRoom("auth-timeout");
  const stranger = await connect(name);
  await stranger.next();
  await runInDurableObject(room(name), async (instance, state) => {
    const alarm = await state.storage.getAlarm();
    expect(alarm).not.toBeNull();
    expect(alarm! - Date.now()).toBeLessThanOrEqual(AUTH_TIMEOUT_MS);
    await (instance as unknown as { alarm(): Promise<void> }).alarm();
    expect(state.getWebSockets()).toHaveLength(1);
    const socket = state.getWebSockets()[0]!;
    const conn = socket.deserializeAttachment() as Record<string, unknown>;
    socket.serializeAttachment({ ...conn, since: Date.now() - AUTH_TIMEOUT_MS });
    await (instance as unknown as { alarm(): Promise<void> }).alarm();
  });
  expect(await stranger.closed()).toBe(CLOSE_POLICY);
});

test("a socket that registered in time survives the auth sweep", async () => {
  const keys = await keypair();
  const name = await roomId(keys.pub);
  const mac = await connectMac(keys);
  await runInDurableObject(room(name), async (instance, state) => {
    const socket = state.getWebSockets()[0]!;
    const conn = socket.deserializeAttachment() as Record<string, unknown>;
    socket.serializeAttachment({ ...conn, since: Date.now() - AUTH_TIMEOUT_MS });
    await (instance as unknown as { alarm(): Promise<void> }).alarm();
    expect(state.getWebSockets()).toHaveLength(1);
  });
  mac.send({ type: "ping" });
  expect(await mac.next()).toEqual({ type: "pong" });
});

test("a key may only register in its own room", async () => {
  const keys = await keypair();
  const squatter = await connect(await roomId((await keypair()).pub));
  const { nonce } = await squatter.next();
  squatter.send({ type: "register", pubkey: keys.pub, nonceSig: await sign(nonce, keys) });
  expect(await squatter.closed()).toBe(4001);
});

test("a used or expired join token is swept by the alarm, and a live one is kept", async () => {
  const macKeys = await keypair();
  const room = await roomId(macKeys.pub);
  const mac = await connectMac(macKeys);
  const stale = await mintToken(mac);
  const live = await mintToken(mac);

  const rooms = (env as unknown as Env).ROOM;
  const stub = rooms.get(rooms.idFromName(room));
  await runInDurableObject(stub, async (instance, state) => {
    expect(await state.storage.getAlarm()).not.toBeNull();
    await state.storage.put(`t:${stale}`, Date.now() - 1);
    await (instance as unknown as { alarm(): Promise<void> }).alarm();
    expect(await state.storage.get(`t:${stale}`)).toBeUndefined();
    expect(await state.storage.get(`t:${live}`)).toBeGreaterThan(Date.now());
    expect(await state.storage.getAlarm()).not.toBeNull();
  });

  expect(await (await connectPhone(room, stale)).phone.closed()).toBe(4001);
  expect(await (await connectPhone(room, live)).phone.next()).toMatchObject({ type: "joined" });
});

test("heartbeats answer without changing presence", async () => {
  const macKeys = await keypair();
  const room = await roomId(macKeys.pub);
  const mac = await connectMac(macKeys);
  const { phone } = await connectPhone(room, await mintToken(mac));
  expect(await phone.next()).toMatchObject({ type: "joined", ownerOnline: true });

  mac.send({ type: "ping" });
  expect(await mac.next()).toMatchObject({ type: "pong" });
  phone.send({ type: "ping" });
  expect(await phone.next()).toMatchObject({ type: "pong" });

  const second = await connectPhone(room, await mintToken(mac));
  expect(await second.phone.next()).toMatchObject({ type: "joined", ownerOnline: true });
});

test("presence survives hibernation: it is read off the live sockets, not remembered", async () => {
  const macKeys = await keypair();
  const room = await roomId(macKeys.pub);
  const mac = await connectMac(macKeys);
  const token = await mintToken(mac);

  const rooms = (env as unknown as Env).ROOM;
  const id = rooms.idFromName(room);
  await runInDurableObject(rooms.get(id), async (_room, state) => {
    const roles = state.getWebSockets().map((ws) => (ws.deserializeAttachment() as any)?.role);
    expect(roles).toContain("mac");
  });

  const { phone } = await connectPhone(room, token);
  expect(await phone.next()).toMatchObject({ type: "joined", ownerOnline: true });

  phone.send({ type: "owner" });
  expect(await phone.next()).toMatchObject({ type: "owner", online: true });

  mac.ws.close();
  expect(await phone.next()).toMatchObject({ type: "owner", online: false });
  phone.send({ type: "owner" });
  expect(await phone.next()).toMatchObject({ type: "owner", online: false });

  await runInDurableObject(rooms.get(id), async (_room, state) => {
    const roles = state.getWebSockets().map((ws) => (ws.deserializeAttachment() as any)?.role);
    expect(roles).not.toContain("mac");
  });
});

type Call = { url: string; headers: Headers; body: any };

function fakeApns(status: (url: string) => number | Promise<number> = () => 200): Call[] {
  apns.resetToken();
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    const code = await status(String(input));
    return new Response(code === 400 ? JSON.stringify({ reason: "BadDeviceToken" }) : null, {
      status: code,
    });
  });
  return calls;
}

afterEach(async () => {
  try {
    await closeSockets(sockets, quiet, (name) => cancelAlarms(room(name)));
  } finally {
    vi.unstubAllGlobals();
    apns.resetToken();
  }
});

async function settled(phone: Client): Promise<void> {
  phone.send({ type: "owner" });
  await phone.next();
}

async function macSettled(mac: Client): Promise<void> {
  mac.send({ type: "mint" });
  await mac.next();
}

async function paired() {
  const macKeys = await keypair();
  const room = await roomId(macKeys.pub);
  const mac = await connectMac(macKeys);
  const { phone, keys } = await connectPhone(room, await mintToken(mac));
  await phone.next();
  phone.send({ type: "push", deviceToken: DEVICE_TOKEN });
  await settled(phone);
  return { mac, macKeys, phone, keys, room };
}

test("a phone that stops acknowledging frames is dropped and can rejoin without blocking another phone", async () => {
  const { mac, macKeys, phone: slow, keys: slowKeys, room: name } = await paired();
  const { phone: fast } = await connectPhone(name, await mintToken(mac));
  const joined = await fast.next();
  expect(joined.type).toBe("joined");

  const payload = "x".repeat(128 * 1024);
  for (let i = 0; i < 20; i++) {
    await frame(mac, payload, macKeys);
    const received = await fast.next();
    expect(received).toMatchObject({ type: "frame", payload });
    if (joined.flowControl) {
      fast.send({ type: "flowAck", bytes: String(received.flowBytes) });
      await settled(fast);
    }
  }

  expect(await slow.closed()).toBe(1013);
  expect(joined.flowControl).toBe(true);
  const reopened = await connect(name);
  const { nonce } = await reopened.next();
  reopened.send({ type: "join", roomId: name, phonePubkey: slowKeys.pub, sig: await sign(nonce, slowKeys) });
  expect(await reopened.next()).toMatchObject({ type: "joined", ownerOnline: true });
  await frame(mac, "after rejoin", macKeys);
  expect(await reopened.next()).toMatchObject({ type: "frame", payload: "after rejoin" });
  const nextFast = await fast.next();
  expect(nextFast).toMatchObject({ type: "frame", payload: "after rejoin" });
  expect(await mintToken(mac)).toMatch(/^[A-Za-z0-9_-]+$/);
});

const record = async (room: string, pubkey: string): Promise<any> => {
  const rooms = (env as unknown as Env).ROOM;
  return await runInDurableObject(rooms.get(rooms.idFromName(room)), async (_room, state) =>
    state.storage.get(`push:${pubkey}`),
  );
};

test("v0.13.0 app join shapes need no new fields", async () => {
  const macKeys = await keypair();
  const name = await roomId(macKeys.pub);
  const mac = await connectMac(macKeys);
  const { phone, keys } = await connectPhone(name, await mintToken(mac));
  const joined = { type: "joined", roomId: name, ownerOnline: true, flowControl: true };
  expect(await phone.next()).toEqual(joined);

  const checkPushAndFlow = async (peer: Client, deviceToken: string) => {
    peer.send({ type: "push", deviceToken });
    await settled(peer);
    expect(await record(name, keys.pub)).toEqual({ deviceToken });
    const payload = "x".repeat(128 * 1024);
    for (let i = 0; i < 18; i++) {
      await frame(mac, payload, macKeys);
      const received = await peer.next();
      expect(received).toMatchObject({ type: "frame", payload, flowBytes: expect.any(Number) });
      peer.send({ type: "flowAck", bytes: String(received.flowBytes) });
      await settled(peer);
    }
    peer.send({ type: "ping" });
    expect(await Promise.race([peer.next(), peer.closed()])).toEqual({ type: "pong" });
  };

  await checkPushAndFlow(phone, DEVICE_TOKEN);
  phone.close();
  await quiet(name, 1);
  const back = await rejoin(name, keys);
  expect(await back.next()).toEqual(joined);
  await checkPushAndFlow(back, SECOND_DEVICE_TOKEN);
});

test.each([
  { situation: "revoke", code: 4001, reason: "revoked" },
  { situation: "nonce join after the host announced the device away", code: 4001, reason: "unknown device" },
  { situation: "spent token", code: 4001, reason: "unknown token" },
  { situation: "unknown token", code: 4001, reason: "unknown token" },
  { situation: "expired token", code: 4001, reason: "expired token" },
  { situation: "unknown nonce device before the host announced", code: 4011, reason: "host offline" },
])("close reasons old apps act on are unchanged for unchanged situations ($situation)", async ({ situation, code, reason }) => {
  const macKeys = await keypair();
  const name = await roomId(macKeys.pub);
  const mac = await connectMac(macKeys);
  let refused: Client;
  if (situation === "revoke" || situation === "nonce join after the host announced the device away") {
    const { phone, keys } = await connectPhone(name, await mintToken(mac));
    expect(await phone.next()).toMatchObject({ type: "joined" });
    mac.send({ type: "devices", devices: [keys.pub] });
    await macSettled(mac);
    if (situation === "revoke") {
      mac.send({ type: "revoke", pubkey: keys.pub });
      refused = phone;
    } else {
      phone.close();
      await quiet(name, 1);
      mac.send({ type: "devices", devices: [] });
      await macSettled(mac);
      refused = await rejoin(name, keys);
    }
  } else if (situation === "unknown nonce device before the host announced") {
    refused = await rejoin(name, await keypair());
  } else {
    const token = situation === "unknown token" ? "no-such-token" : await mintToken(mac);
    if (situation === "spent token") {
      expect(await (await connectPhone(name, token)).phone.next()).toMatchObject({ type: "joined" });
    } else if (situation === "expired token") {
      await runInDurableObject(room(name), (_instance, state) =>
        state.storage.put(`t:${token}`, Date.now() - 1),
      );
    }
    refused = (await connectPhone(name, token)).phone;
  }
  expect(await refused.closed()).toBe(code);
  expect(await refused.closedReason()).toBe(reason);
});

const wake = (name: string) => runInDurableObject(room(name), (instance) =>
  (instance as unknown as { wake(notify: Notify, now: number): Promise<void> }).wake(
    { class: "reply", threadRef: "Ab3-_x9Z" }, Date.now(),
  ),
);

test("a phone registers where it can be woken, and revoking it takes the token with it", async () => {
  const { mac, phone, keys, room } = await paired();

  expect(await record(room, keys.pub)).toEqual({ deviceToken: DEVICE_TOKEN });

  phone.send({ type: "push", deviceToken: SECOND_DEVICE_TOKEN });
  await settled(phone);
  expect(await record(room, keys.pub)).toEqual({ deviceToken: SECOND_DEVICE_TOKEN });

  mac.send({ type: "revoke", pubkey: keys.pub });
  expect(await phone.closed()).toBe(4001);
  expect(await record(room, keys.pub)).toBeUndefined();
});

test("host push registers an announced device without a relay socket for targeted notify", async () => {
  const calls = fakeApns();
  const macKeys = await keypair();
  const name = await roomId(macKeys.pub);
  const mac = await connectMac(macKeys);
  const device = (await keypair()).pub;
  mac.send({ type: "devices", devices: [device] });
  await macSettled(mac);
  await runInDurableObject(room(name), async (_instance, state) => {
    await state.storage.put(`p:${device}`, 0);
  });
  mac.send({ type: "push", device, token: DEVICE_TOKEN });
  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z", devices: [device] });
  await macSettled(mac);
  expect(await record(name, device)).toMatchObject({ deviceToken: DEVICE_TOKEN });
  await runInDurableObject(room(name), async (_instance, state) => {
    expect(await state.storage.get(`p:${device}`)).toBeGreaterThan(0);
  });
  expect(calls).toHaveLength(2);
  expect(calls.every((call) => new URL(call.url).pathname.endsWith(`/device/${DEVICE_TOKEN}`))).toBe(true);
  expect(calls.map((call) => call.headers.get("apns-push-type"))).toEqual(["alert", "background"]);
});

test("host push for an unknown device stores nothing and sends nothing", async () => {
  const calls = fakeApns();
  const { mac, keys, room: name } = await paired();
  const device = (await keypair()).pub;
  mac.send({ type: "push", device, token: DEVICE_TOKEN });
  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z", devices: [device] });
  await macSettled(mac);
  expect(await record(name, device)).toBeUndefined();
  await runInDurableObject(room(name), async (_instance, state) => {
    expect(await state.storage.get(`p:${device}`)).toBeUndefined();
  });
  expect(await record(name, keys.pub)).toEqual({ deviceToken: DEVICE_TOKEN });
  expect(calls).toHaveLength(0);
});

test("host push moves a token from device A to device B", async () => {
  const { mac, keys, room: name } = await paired();
  const second = await connectPhone(name, await mintToken(mac));
  await second.phone.next();
  mac.send({ type: "push", device: second.keys.pub, token: DEVICE_TOKEN });
  await macSettled(mac);
  expect(await record(name, keys.pub)).toBeUndefined();
  expect(await record(name, second.keys.pub)).toEqual({ deviceToken: DEVICE_TOKEN });
});

test("host push preserves sandbox for the same token and clears it for a changed token", async () => {
  const calls = fakeApns((url) => (url.startsWith("https://apns.test/") ? 400 : 200));
  const { mac, keys, room: name } = await paired();
  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z", devices: [keys.pub] });
  await macSettled(mac);
  expect(await record(name, keys.pub)).toMatchObject({ sandbox: true });
  mac.send({ type: "push", device: keys.pub, token: DEVICE_TOKEN });
  await macSettled(mac);
  expect(await record(name, keys.pub)).toMatchObject({ sandbox: true });
  mac.send({ type: "push", device: keys.pub, token: SECOND_DEVICE_TOKEN });
  await macSettled(mac);
  expect(await record(name, keys.pub)).toEqual({ deviceToken: SECOND_DEVICE_TOKEN });
  calls.length = 0;
  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z", devices: [keys.pub] });
  await macSettled(mac);
  expect(calls.map((call) => new URL(call.url).host)).toEqual(["apns.test", "apns-sandbox.test"]);
});

test("revoke forgets a host-registered push token", async () => {
  const calls = fakeApns();
  const { mac, phone, keys, room: name } = await paired();
  mac.send({ type: "push", device: keys.pub, token: SECOND_DEVICE_TOKEN });
  await macSettled(mac);
  expect(await record(name, keys.pub)).toEqual({ deviceToken: SECOND_DEVICE_TOKEN });
  mac.send({ type: "revoke", pubkey: keys.pub });
  expect(await phone.closed()).toBe(4001);
  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z", devices: [keys.pub] });
  await macSettled(mac);
  expect(await record(name, keys.pub)).toBeUndefined();
  expect(calls).toHaveLength(0);
});

test("a full room keeps every device the host listed: the oldest rejoins without any announce", async () => {
  const { mac, phone, keys, room: name } = await paired();
  const others = await Promise.all(Array.from({ length: MAX_DEVICES - 1 }, () => keypair()));
  const devices = [keys.pub, ...others.map((device) => device.pub)];
  mac.send({ type: "devices", devices });
  await macSettled(mac);
  await runInDurableObject(room(name), async (_instance, state) => {
    for (const [at, pubkey] of devices.entries()) await state.storage.put(`p:${pubkey}`, at);
  });

  const next = await connectPhone(name, await mintToken(mac));
  expect(await next.phone.next()).toMatchObject({ type: "joined" });
  phone.send({ type: "ping" });
  expect(await Promise.race([phone.next(), phone.closed()])).toEqual({ type: "pong" });
  expect(await record(name, keys.pub)).toEqual({ deviceToken: DEVICE_TOKEN });
  expect(await (await rejoin(name, keys)).next()).toMatchObject({ type: "joined" });
});

test("INTENDED CHANGE: at the pending bound a fresh token join waits instead of evicting", async () => {
  const macKeys = await keypair();
  const name = await roomId(macKeys.pub);
  const mac = await connectMac(macKeys);
  mac.send({ type: "devices", devices: [] });
  const devices = [];
  for (let i = 0; i < 16; i++) {
    const device = await connectPhone(name, await mintToken(mac));
    expect(await device.phone.next()).toMatchObject({ type: "joined" });
    devices.push(device);
  }
  const oldest = devices[0]!;
  expect(await (await rejoin(name, oldest.keys)).next()).toMatchObject({ type: "joined" });
  mac.send({ type: "devices", devices: [] });
  const token = await mintToken(mac);
  const refused = await connectPhone(name, token);
  expect(await Promise.race([refused.phone.next(), refused.phone.closed()])).toBe(4011);
  expect(await refused.phone.closedReason()).toBe("host offline");
  for (const { phone } of devices) {
    phone.send({ type: "ping" });
    expect(await Promise.race([phone.next(), phone.closed()])).toEqual({ type: "pong" });
  }
  const unknown = await rejoin(name, refused.keys);
  expect(await unknown.closed()).toBe(4001);
  expect(await unknown.closedReason()).toBe("unknown device");

  mac.send({ type: "devices", devices: devices.map(({ keys }) => keys.pub) });
  await macSettled(mac);
  const retry = await connect(name);
  await retry.next();
  retry.send({ type: "join", roomId: name, token, phonePubkey: refused.keys.pub,
    sig: await sign(token, refused.keys) });
  expect(await retry.next()).toMatchObject({ type: "joined" });
});

async function pendingRoom() {
  const host = await keypair();
  const name = await roomId(host.pub);
  const mac = await connectMac(host);
  const devices = [];
  for (let batch = 0; batch < 2; batch++) {
    const tokens = [];
    for (let i = 0; i < 8; i++) tokens.push(await mintToken(mac));
    for (const token of tokens) {
      const device = await connectPhone(name, token);
      expect(await device.phone.next()).toMatchObject({ type: "joined" });
      devices.push(device);
    }
  }
  await runInDurableObject(room(name), async (_instance, state) => {
    expect(await state.storage.get("roster")).toBe("unconfirmed");
    expect((await state.storage.list({ prefix: "p:" })).size).toBe(16);
  });
  return { mac, name, devices };
}

test.each(["nonce", "token"] as const)(
  "a host-known device refused at the pending bound joins after the host re-announces, token kept (%s)",
  async (mode) => {
    const { mac, name, devices } = await pendingRoom();
    const keys = await keypair();
    const token = await mintToken(mac);
    const tokenJoin = async () => {
      const phone = await connect(name);
      await phone.next();
      phone.send({ type: "join", roomId: name, phonePubkey: keys.pub, token, sig: await sign(token, keys) });
      return phone;
    };
    const assertConnected = async () => {
      for (const { phone } of devices) {
        phone.send({ type: "ping" });
        expect(await Promise.race([phone.next(), phone.closed()])).toEqual({ type: "pong" });
      }
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await tokenJoin();
      expect(await Promise.race([refused.next(), refused.closed()])).toBe(4011);
      expect(await refused.closedReason()).toBe("host offline");
      expect(await stored(name)).toContain(`t:${token}`);
      await assertConnected();
    }
    mac.send({ type: "devices", devices: [...devices.map(({ keys }) => keys.pub), keys.pub] });
    await macSettled(mac);
    const admitted = mode === "nonce" ? await rejoin(name, keys) : await tokenJoin();
    expect(await Promise.race([admitted.next(), admitted.closed()])).toMatchObject({ type: "joined" });
    await assertConnected();
    if (mode === "nonce") expect(await stored(name)).toContain(`t:${token}`);
    if (mode === "token") {
      expect(await stored(name)).not.toContain(`t:${token}`);
      const spent = await tokenJoin();
      expect(await spent.closed()).toBe(4001);
      expect(await spent.closedReason()).toBe("unknown token");
      await assertConnected();
    }
  },
);

test("an announce that drops pending rows frees the bound for a fresh pairing", async () => {
  const { mac, name, devices } = await pendingRoom();
  await vi.waitFor(() => expect(mac.phones.at(-1)).toBe(16));
  for (const { phone } of devices.slice(8)) {
    phone.close();
  }
  await vi.waitFor(() => expect(mac.phones.at(-1)).toBe(8));
  await quiet(name, 9);
  mac.send({ type: "devices", devices: devices.slice(0, 8).map(({ keys }) => keys.pub) });
  await macSettled(mac);
  const fresh = await connectPhone(name, await mintToken(mac));
  expect(await Promise.race([fresh.phone.next(), fresh.phone.closed()])).toMatchObject({ type: "joined" });
  for (const { keys } of devices.slice(8)) expect(await stored(name)).not.toContain(`p:${keys.pub}`);
  for (const { phone } of devices.slice(0, 8)) {
    phone.send({ type: "ping" });
    expect(await Promise.race([phone.next(), phone.closed()])).toEqual({ type: "pong" });
  }
});

test("an explicit revoke stays terminal", async () => {
  const { mac, phone, keys, room: name } = await paired();
  mac.send({ type: "devices", devices: [keys.pub] });
  mac.send({ type: "revoke", pubkey: keys.pub });
  expect(await phone.closed()).toBe(4001);
  expect(await phone.closedReason()).toBe("revoked");
  const retry = await rejoin(name, keys);
  expect(await retry.closed()).toBe(4001);
  expect(await retry.closedReason()).toBe("unknown device");
});

test("an announce that omits a device still makes it unknown", async () => {
  const { mac, phone, keys, room: name } = await paired();
  mac.send({ type: "devices", devices: [keys.pub] });
  await macSettled(mac);
  phone.close();
  await quiet(name, 1);
  mac.send({ type: "devices", devices: [] });
  await macSettled(mac);
  const unknown = await rejoin(name, keys);
  expect(await unknown.closed()).toBe(4001);
  expect(await unknown.closedReason()).toBe("unknown device");
});

test.each(["host", "unconfirmed"] as const)("legacy numeric rows are classified before a new host register (%s)", async (roster) => {
  const { macKeys, mac, phone, keys, room: name } = await paired();
  await runInDurableObject(room(name), async (_instance, state) => {
    await state.storage.delete("vouched");
    await state.storage.put("roster", roster);
    await state.storage.put(`p:${keys.pub}`, 0);
    for (let i = 1; i < MAX_DEVICES; i++) await state.storage.put(`p:known-${i}`, i);
  });
  mac.close();
  expect(await phone.next()).toMatchObject({ type: "owner", online: false });
  const back = await connectMac(macKeys);
  expect(await phone.next()).toMatchObject({ type: "owner", online: true });
  back.send({ type: "push", device: keys.pub, token: DEVICE_TOKEN });
  const next = await connectPhone(name, await mintToken(back));
  if (roster === "host") {
    expect(await next.phone.next()).toMatchObject({ type: "joined" });
  } else {
    expect(await Promise.race([next.phone.next(), next.phone.closed()])).toBe(CLOSE_HOST_OFFLINE);
  }
  expect(await record(name, keys.pub)).toEqual({ deviceToken: DEVICE_TOKEN });
  phone.send({ type: "ping" });
  expect(await phone.next()).toEqual({ type: "pong" });
  expect(await (await rejoin(name, keys)).next()).toMatchObject({ type: "joined" });
});

test("an unjoined socket cannot register push, and only the mac may notify", async () => {
  const macKeys = await keypair();
  const room = await roomId(macKeys.pub);
  const mac = await connectMac(macKeys);

  const stranger = await connect(room);
  await stranger.next();
  stranger.send({ type: "push", deviceToken: "d" });
  expect(await stranger.closed()).toBe(4001);

  const second = await connect(room);
  await second.next();
  second.send({ type: "notify", class: "reply", threadRef: "r" });
  expect(await second.closed()).toBe(4001);

  mac.send({ type: "notify", class: "gossip", threadRef: "r" });
  mac.send({ type: "ping" });
  expect(await mac.next()).toMatchObject({ type: "pong" });

  mac.send({ type: "notify", class: 1, threadRef: "r" });
  expect(await mac.closed()).toBe(4001);
});

test("a phone holding a live socket still gets an alert but no background wake", async () => {
  const calls = fakeApns();
  const { mac, phone } = await paired();

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.headers.get("apns-push-type")).toBe("alert");

  phone.ws.close();
  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  expect(calls).toHaveLength(3);
  expect(calls.slice(1).map((call) => call.headers.get("apns-push-type"))).toEqual(["alert", "background"]);
});

test("a wake-up carries a class and an opaque reference, and nothing of the conversation", async () => {
  const calls = fakeApns();
  const { mac, phone } = await paired();
  phone.ws.close();

  mac.send({ type: "notify", class: "approval", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);

  const call = calls[0]!;
  expect(call.url).toBe(`https://apns.test/3/device/${DEVICE_TOKEN}`);
  expect(call.headers.get("apns-topic")).toBe("to.yumi.yorozu.ios");
  expect(call.headers.get("apns-push-type")).toBe("alert");
  expect(call.body.aps.alert).toEqual({ title: "Yorozu", "loc-key": NOTIFY_BODY.approval });
  expect(call.body.ref).toBe("Ab3-_x9Z");

  expect(Object.keys(call.body)).toEqual(["aps", "ref", "cls"]);
  expect(JSON.stringify(call.body)).toBe(
    JSON.stringify({
      aps: {
        alert: { title: "Yorozu", "loc-key": NOTIFY_BODY.approval },
        sound: "default",
        "thread-id": "Ab3-_x9Z",
        category: "approval-review",
      },
      ref: "Ab3-_x9Z",
      cls: "approval",
    }),
  );

  const auth = call.headers.get("authorization")!;
  expect(auth.startsWith("bearer ")).toBe(true);
  const [head, body, sig] = auth.slice("bearer ".length).split(".");
  expect(JSON.parse(atob(head!))).toEqual({ alg: "ES256", kid: "KEY123456" });
  expect(JSON.parse(atob(body!)).iss).toBe("TEAM12345");
  expect(sig).toBeTruthy();
  expect(auth).not.toContain("PRIVATE KEY");

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  expect(calls[1]!.headers.get("authorization")).toBe(auth);
});

test("a wake-up selects only its device's encrypted preview", async () => {
  const calls = fakeApns();
  const { mac, phone, keys } = await paired();
  phone.ws.close();
  const own = { n: "B".repeat(16), c: "C".repeat(22) };
  mac.send({
    type: "notify",
    class: "reply",
    threadRef: "Ab3-_x9Z",
    previews: { [keys.pub]: own, ["D".repeat(43)]: { n: "E".repeat(16), c: "F".repeat(22) } },
  });
  await macSettled(mac);

  expect(calls[0]!.body.preview).toEqual(own);
  expect(calls[0]!.body.aps["mutable-content"]).toBe(1);
  expect(JSON.stringify(calls[0]!.body)).not.toContain("secret reply");
});

test("a device token Apple no longer knows is forgotten rather than retried", async () => {
  const calls = fakeApns(() => 410);
  const { mac, phone, keys, room } = await paired();
  phone.ws.close();

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  expect(calls).toHaveLength(1);
  expect(await record(room, keys.pub)).toBeUndefined();

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  expect(calls).toHaveLength(1);
});

test("one APNs network failure does not block another phone", async () => {
  apns.resetToken();
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    calls.push(String(input));
    if (calls.length === 1) throw new Error("network down for first phone");
    return new Response(null, { status: 200 });
  });
  const { mac, phone, room } = await paired();
  const second = await connectPhone(room, await mintToken(mac));
  await second.phone.next();
  second.phone.send({ type: "push", deviceToken: SECOND_DEVICE_TOKEN });
  await settled(second.phone);
  phone.ws.close();
  second.phone.ws.close();

  mac.send({ type: "notify", class: "approval", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);

  expect(calls).toHaveLength(3);
  expect(new Set(calls.map((url) => url.split("/").at(-1)))).toEqual(
    new Set([DEVICE_TOKEN, SECOND_DEVICE_TOKEN]),
  );
});

test("a token registered under a new key is no longer woken under the old one", async () => {
  apns.resetToken();
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(null, { status: 200 });
  });
  const { mac, phone, keys, room } = await paired();
  const again = await connectPhone(room, await mintToken(mac));
  await again.phone.next();
  again.phone.send({ type: "push", deviceToken: DEVICE_TOKEN });
  await settled(again.phone);
  expect(await record(room, keys.pub)).toBeUndefined();
  phone.ws.close();
  again.phone.ws.close();

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  expect(calls).toHaveLength(2);
});

test("an APNs request that never answers does not delay the next frame", async () => {
  apns.resetToken();
  const pending: string[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    pending.push(String(input));
    return new Promise<Response>(() => {});
  });
  const { mac, macKeys, phone } = await paired();

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await frame(mac, "cmlnaHQtYmVoaW5k", macKeys);
  expect(await phone.next()).toMatchObject({ type: "frame", payload: "cmlnaHQtYmVoaW5k" });
  expect(pending).toHaveLength(1);
});

test.each([200, 410])("an old APNs response (%i) cannot change a replacement token", async (status) => {
  const { mac, phone, keys, room: name } = await paired();
  let complete!: (response: Response) => void;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input).startsWith("https://apns.test/")) {
      return new Response(JSON.stringify({ reason: "BadDeviceToken" }), { status: 400 });
    }
    return new Promise<Response>((resolve) => { complete = resolve; });
  });
  const pending = wake(name);
  await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
  phone.send({ type: "push", deviceToken: REPLACEMENT_TOKEN });
  await settled(phone);
  await runInDurableObject(room(name), () => complete(new Response(null, { status })));
  await pending;

  expect(await record(name, keys.pub)).toEqual({ deviceToken: REPLACEMENT_TOKEN });
  await macSettled(mac);
});

test("a background response cannot restore a revoked registration", async () => {
  const { mac, phone, keys, room: name } = await paired();
  phone.close();
  await macSettled(mac);
  let complete!: (response: Response) => void;
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (new Headers(init?.headers).get("apns-push-type") === "background") {
      return new Promise<Response>((resolve) => { complete = resolve; });
    }
    return new Response(null, { status: 200 });
  });
  const pending = wake(name);
  await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
  mac.send({ type: "revoke", pubkey: keys.pub });
  await macSettled(mac);
  expect(await record(name, keys.pub)).toBeUndefined();
  await runInDurableObject(room(name), () => complete(new Response(null, { status: 200 })));
  await pending;

  expect(await record(name, keys.pub)).toBeUndefined();
});

test("overlapping notifications share one in-flight background wake", async () => {
  const { mac, phone, room: name } = await paired();
  phone.close();
  await macSettled(mac);
  let complete!: (response: Response) => void;
  const pushes: string[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const kind = new Headers(init?.headers).get("apns-push-type")!;
    pushes.push(kind);
    if (kind === "background" && !complete) {
      return new Promise<Response>((resolve) => { complete = resolve; });
    }
    return new Response(null, { status: 200 });
  });
  const pending = wake(name);
  await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
  await wake(name);
  await runInDurableObject(room(name), () => complete(new Response(null, { status: 200 })));
  await pending;

  expect(pushes).toEqual(["alert", "background", "alert"]);
});

test("the silent-push budget is spent only when apple accepted the push", async () => {
  apns.resetToken();
  let background = 0;
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (new Headers(init?.headers).get("apns-push-type") === "background") {
      background++;
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 200 });
  });
  const { mac, phone, keys, room } = await paired();
  phone.ws.close();

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  await vi.waitFor(() => expect(background).toBe(1));
  expect(await record(room, keys.pub)).not.toHaveProperty("backgroundAt");

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  await vi.waitFor(() => expect(background).toBe(2));
});

test("a wake-up also nudges the app awake, at most once a minute", async () => {
  const calls = fakeApns();
  const { mac, phone, keys, room } = await paired();
  phone.ws.close();

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);

  expect(calls).toHaveLength(2);
  const silent = calls[1]!;
  expect(silent.url).toBe(`https://apns.test/3/device/${DEVICE_TOKEN}`);
  expect(silent.headers.get("apns-topic")).toBe("to.yumi.yorozu.ios");
  expect(silent.headers.get("apns-push-type")).toBe("background");
  expect(silent.headers.get("apns-priority")).toBe("5");
  expect(silent.body).toEqual({ aps: { "content-available": 1 } });
  expect(JSON.stringify(silent.body)).toBe(JSON.stringify({ aps: { "content-available": 1 } }));

  mac.send({ type: "notify", class: "done", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  expect(calls).toHaveLength(3);
  expect(calls[2]!.headers.get("apns-push-type")).toBe("alert");

  const rooms = (env as unknown as Env).ROOM;
  await runInDurableObject(rooms.get(rooms.idFromName(room)), async (_room, state) => {
    const stored = (await state.storage.get(`push:${keys.pub}`)) as Record<string, unknown>;
    await state.storage.put(`push:${keys.pub}`, { ...stored, backgroundAt: Date.now() - 61_000 });
  });

  mac.send({ type: "notify", class: "failed", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  expect(calls).toHaveLength(5);
  expect(calls[4]!.headers.get("apns-push-type")).toBe("background");
});

test("an approval buzzes and wakes the app, so the card is cached before a button is pressed", async () => {
  const calls = fakeApns();
  const { mac, phone } = await paired();
  phone.ws.close();

  mac.send({ type: "notify", class: "approval", threadRef: "Ab3-_x9Z", actions: true });
  await macSettled(mac);
  expect(calls).toHaveLength(2);
  expect(calls[0]!.headers.get("apns-push-type")).toBe("alert");
  expect(calls[0]!.body.aps.category).toBe("approval-quick");
  expect(calls[1]!.headers.get("apns-push-type")).toBe("background");
});

test("a token production APNs refuses as bad is retried through sandbox, and that is remembered", async () => {
  const calls = fakeApns((url) => (url.startsWith("https://apns.test/") ? 400 : 200));
  const { mac, phone, keys, room } = await paired();
  const hosts = () => calls.map((call) => new URL(call.url).host);

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  expect(hosts()).toEqual(["apns.test", "apns-sandbox.test"]);
  expect(await record(room, keys.pub)).toMatchObject({ sandbox: true });

  calls.length = 0;
  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await macSettled(mac);
  expect(hosts()).toEqual(["apns-sandbox.test"]);

  phone.send({ type: "push", deviceToken: SECOND_DEVICE_TOKEN });
  await settled(phone);
  expect(await record(room, keys.pub)).toEqual({ deviceToken: SECOND_DEVICE_TOKEN });
});

test.each([false, true])("messages over one MiB close before parsing (binary: %s)", async (binary) => {
  const name = fakeRoom(`payload-limit-${binary}`);
  const client = await connect(name);
  await client.next();
  const oversized = JSON.stringify({ type: "ping", padding: "é".repeat(524_288) });
  await runInDurableObject(room(name), async (instance, state) => {
    const socket = state.getWebSockets()[0]!;
    await (instance as unknown as { webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> })
      .webSocketMessage(socket, binary ? new TextEncoder().encode(oversized).buffer as ArrayBuffer : oversized);
  });
  expect(await client.closed()).toBe(1009);
});

test("a message exactly one MiB is accepted", async () => {
  const client = await connect(fakeRoom("payload-boundary"));
  await client.next();
  client.raw(JSON.stringify({ type: "ping" }).padEnd(1_048_576));
  expect(await client.next()).toEqual({ type: "pong" });
});

test("the socket bucket survives an object being reconstructed", async () => {
  const client = await connect(fakeRoom("bucket-hibernation"));
  await client.next();
  await runInDurableObject(room(fakeRoom("bucket-hibernation")), async (_instance, state) => {
    const socket = state.getWebSockets()[0]!;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      for (let i = 0; i < 61; i++) {
        const awake = new Room(state, env as unknown as Env);
        await awake.webSocketMessage(socket, JSON.stringify({ type: "ping" }));
      }
    } finally {
      clock.mockRestore();
    }
  });
  expect(await client.closed()).toBe(4029);
});

test("heartbeats are answered at the edge and never spend the bucket", async () => {
  const client = await connect(fakeRoom("ping-free"));
  await client.next();
  for (let i = 0; i < 100; i++) client.send({ type: "ping" });
  for (let i = 0; i < 100; i++) expect(await client.next()).toMatchObject({ type: "pong" });
});

test("the configured token cap evicts the first mint even when expiries tie across hibernation", async () => {
  const keys = await keypair();
  const name = await roomId(keys.pub);
  const mac = await connectMac(keys);
  await runInDurableObject(room(name), async (_instance, state) => {
    const socket = state.getWebSockets()[0]!;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    let minted = 0;
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      if (array) new Uint8Array(array.buffer, array.byteOffset, array.byteLength).fill([254, 253, 255][minted++]!);
      return array;
    });
    try {
      for (let i = 0; i < 3; i++) {
        const awake = new Room(state, { ...(env as unknown as Env), RELAY_MAX_TOKENS_PER_ROOM: "2" });
        await awake.webSocketMessage(socket, JSON.stringify({ type: "mint" }));
      }
    } finally {
      random.mockRestore();
      clock.mockRestore();
    }
  });
  const first = await mac.next();
  const second = await mac.next();
  const third = await mac.next();
  expect(first.expiresAt).toBe(second.expiresAt);
  expect(first.expiresAt).toBe(third.expiresAt);
  expect(await (await connectPhone(name, first.token)).phone.closed()).toBe(4001);
  expect(await (await connectPhone(name, second.token)).phone.next()).toMatchObject({ type: "joined" });
  expect(await (await connectPhone(name, third.token)).phone.next()).toMatchObject({ type: "joined" });
});

test("notify limits share a room budget across hibernation and reset after a minute", async () => {
  const calls = fakeApns();
  const { mac, macKeys, phone, room: name } = await paired();
  const now = Date.now();
  const notify = JSON.stringify({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  const deliver = (at: number) => runInDurableObject(room(name), async (_instance, state) => {
    const socket = state.getWebSockets().find((ws) => ws.deserializeAttachment()?.role === "mac")!;
    const clock = vi.spyOn(Date, "now").mockReturnValue(at);
    try {
      const awake = new Room(state, { ...(env as unknown as Env), RELAY_NOTIFY_PER_MINUTE: "2" });
      await awake.webSocketMessage(socket, notify);
    } finally {
      clock.mockRestore();
    }
  });
  await deliver(now);
  await deliver(now);
  await deliver(now);
  expect(await mac.next()).toEqual({ type: "state", state: "notify rate limit" });
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  await frame(mac, "c3RpbGwtb3Blbg", macKeys);
  expect(await phone.next()).toMatchObject({ type: "frame", payload: "c3RpbGwtb3Blbg" });
  await deliver(now + 60_000);
  await vi.waitFor(() => expect(calls).toHaveLength(3));
});


test("mint requests spend the same bucket as registration", async () => {
  const keys = await keypair();
  const name = await roomId(keys.pub);
  const mac = await connect(name);
  const { nonce } = await mac.next();
  const register = JSON.stringify({ type: "register", pubkey: keys.pub, nonceSig: await sign(nonce, keys) });
  await runInDurableObject(room(name), async (instance, state) => {
    const socket = state.getWebSockets()[0]!;
    const awake = instance as Room;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      await awake.webSocketMessage(socket, register);
      for (let i = 0; i < 60; i++) await awake.webSocketMessage(socket, JSON.stringify({ type: "mint" }));
    } finally {
      clock.mockRestore();
    }
  });
  expect(await mac.next()).toMatchObject({ type: "registered" });
  for (let i = 0; i < 59; i++) expect(await mac.next()).toMatchObject({ type: "token" });
  expect(await mac.closed()).toBe(4029);
});

test("the default token cap retains the newest eight pairing tokens", async () => {
  const keys = await keypair();
  const name = await roomId(keys.pub);
  const mac = await connectMac(keys);
  const tokens = [];
  for (let i = 0; i < 9; i++) tokens.push(await mintToken(mac));
  expect(await (await connectPhone(name, tokens[0]!)).phone.closed()).toBe(4001);
  for (const token of tokens.slice(1)) {
    expect(await (await connectPhone(name, token)).phone.next()).toMatchObject({ type: "joined" });
  }
});

const ACTIVITY_TOKEN = "e".repeat(64);
const ACTIVITY_STATE = {
  jobs: [{ token: "AAAAAAAAAAAAAAAA", kind: "turn", state: "running", steps: 3, startedAt: 821_692_800 }],
};

const activityRecord = async (room: string, pubkey: string): Promise<any> => {
  const rooms = (env as unknown as Env).ROOM;
  return await runInDurableObject(rooms.get(rooms.idFromName(room)), async (_room, state) =>
    state.storage.get(`activity:${pubkey}`),
  );
};

async function withActivity() {
  const setup = await paired();
  setup.mac.send({ type: "activityToken", device: setup.keys.pub, token: ACTIVITY_TOKEN });
  await macSettled(setup.mac);
  return setup;
}

const activityPush = (device: string, extra: Record<string, unknown> = {}) => ({
  type: "activityPush",
  device,
  event: "update",
  priority: 5,
  state: ACTIVITY_STATE,
  staleDate: 1_800_000_900,
  ...extra,
});

test("registered only adds fields", async () => {
  const keys = await keypair();
  const name = await roomId(keys.pub);
  const mac = await connect(name);
  const { nonce } = await mac.next();
  mac.send({ type: "register", pubkey: keys.pub, nonceSig: await sign(nonce, keys) });
  const { activityTimestamp, activityGeneration, ...legacy } = await mac.next();
  expect(legacy).toEqual({ type: "registered", roomId: name, phones: 0, pushProxy: true, liveActivity: true });
  expect(activityTimestamp).toBe(true);
  expect(activityGeneration).toBe(true);
});

test("a v0.13.0 host flow with no new fields works unchanged", async () => {
  const calls = fakeApns();
  const macKeys = await keypair();
  const name = await roomId(macKeys.pub);
  const mac = await connectMac(macKeys);
  mac.send({ type: "devices", devices: [] });
  const { phone, keys } = await connectPhone(name, await mintToken(mac));
  expect(await phone.next()).toMatchObject({ type: "joined", ownerOnline: true });
  phone.send({ type: "push", deviceToken: DEVICE_TOKEN });
  await settled(phone);
  mac.send({ type: "activityToken", device: keys.pub, token: ACTIVITY_TOKEN });
  await macSettled(mac);

  const now = Date.now();
  await tightBudgets(name, now)(JSON.stringify(activityPush(keys.pub)));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]!.url).toBe(`https://apns.test/3/device/${ACTIVITY_TOKEN}`);
  expect(Object.keys(calls[0]!.body.aps).sort()).toEqual(["content-state", "event", "stale-date", "timestamp"]);
  expect(calls[0]!.body.aps.timestamp).toBe(Math.floor(now / 1000));

  mac.send({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]!.url).toBe(`https://apns.test/3/device/${DEVICE_TOKEN}`);
  expect(calls[1]!.headers.get("apns-push-type")).toBe("alert");
  mac.send({ type: "ack", seq: 0 });
  mac.send({ type: "ping" });
  expect(await mac.next()).toEqual({ type: "pong" });
  expect(mac.ws.readyState).toBe(WebSocket.OPEN);
});

test("a relay without APNs advertises neither liveActivity nor activityTimestamp", async () => {
  const calls = fakeApns();
  const keys = await keypair();
  const name = await roomId(keys.pub);
  const mac = await connect(name);
  const { nonce } = await mac.next();
  const register = { type: "register", pubkey: keys.pub, nonceSig: await sign(nonce, keys) };
  const device = (await keypair()).pub;
  await runInDurableObject(room(name), async (_instance, state) => {
    const withoutApns = { ...(env as unknown as Env) };
    delete withoutApns.APNS_KEY_ID;
    delete withoutApns.APNS_TEAM_ID;
    delete withoutApns.APNS_KEY_P8;
    delete withoutApns.APNS_HOST;
    delete withoutApns.APNS_SANDBOX_HOST;
    delete withoutApns.APNS_TOPIC;
    const awake = new Room(state, withoutApns);
    const socket = state.getWebSockets()[0]!;
    await awake.webSocketMessage(socket, JSON.stringify(register));
    await awake.webSocketMessage(socket, JSON.stringify({ type: "devices", devices: [device] }));
    await awake.webSocketMessage(socket, JSON.stringify({ type: "activityToken", device, token: ACTIVITY_TOKEN }));
    expect(await state.storage.get(`activity:${device}`)).toEqual({ token: ACTIVITY_TOKEN });
    await awake.webSocketMessage(socket, JSON.stringify(activityPush(device)));
    await (awake as unknown as { activityTail: Promise<unknown> }).activityTail;
    await awake.webSocketMessage(socket, JSON.stringify({ type: "ping" }));
  });
  const registered = await mac.next();
  expect(registered).toMatchObject({ type: "registered", roomId: name });
  expect(registered).not.toHaveProperty("liveActivity");
  expect(registered).not.toHaveProperty("activityTimestamp");
  expect(registered).not.toHaveProperty("activityGeneration");
  expect(await mac.next()).toEqual({ type: "pong" });
  expect(mac.ws.readyState).toBe(WebSocket.OPEN);
  expect(calls).toHaveLength(0);
});

test("an activity push queued before a new activity token is never sent to the new token", async () => {
  let release!: (status: number) => void;
  const blocked = new Promise<number>((resolve) => { release = resolve; });
  const calls = fakeApns(() => calls.length === 1 ? blocked : 200);
  const { mac, keys, room: name } = await withActivity();
  try {
    mac.send(activityPush(keys.pub, { priority: 10 }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    mac.send(activityPush(keys.pub));
    mac.send({ type: "activityToken", device: keys.pub, token: REPLACEMENT_TOKEN });
    await macSettled(mac);
    expect(await activityRecord(name, keys.pub)).toEqual({ token: REPLACEMENT_TOKEN });
  } finally {
    release(200);
  }
  await runInDurableObject(room(name), async (instance) => {
    await (instance as unknown as { activityTail: Promise<unknown> }).activityTail;
  });
  expect(calls).toHaveLength(1);

  mac.send(activityPush(keys.pub, { priority: 10 }));
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls.map((call) => call.url)).toEqual([
    `https://apns.test/3/device/${ACTIVITY_TOKEN}`,
    `https://apns.test/3/device/${REPLACEMENT_TOKEN}`,
  ]);
});

test.each([200, 410])("a queued END reaches its original token without clearing the replacement (%s)", async (status) => {
  let release!: (status: number) => void;
  const blocked = new Promise<number>((resolve) => { release = resolve; });
  const calls = fakeApns(() => calls.length === 1 ? blocked : status);
  const { mac, keys, room: name } = await withActivity();
  try {
    mac.send(activityPush(keys.pub));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    mac.send(activityPush(keys.pub, { event: "end" }));
    mac.send({ type: "activityToken", device: keys.pub, token: REPLACEMENT_TOKEN });
    await macSettled(mac);
  } finally {
    release(200);
  }
  await runInDurableObject(room(name), async (instance) => {
    await (instance as unknown as { activityTail: Promise<unknown> }).activityTail;
  });
  expect(calls.map((call) => [call.body.aps.event, call.url])).toEqual([
    ["update", `https://apns.test/3/device/${ACTIVITY_TOKEN}`],
    ["end", `https://apns.test/3/device/${ACTIVITY_TOKEN}`],
  ]);
  expect(await activityRecord(name, keys.pub)).toEqual({ token: REPLACEMENT_TOKEN });
  mac.send({ type: "ping" });
  expect(await mac.next()).toEqual({ type: "pong" });
});

test.each(["revoked", "forgotten"])("a push queued before the device is revoked or the token forgotten is not sent (%s)", async (action) => {
  let release!: (status: number) => void;
  const blocked = new Promise<number>((resolve) => { release = resolve; });
  const calls = fakeApns(() => calls.length === 1 ? blocked : 200);
  const { mac, keys, room: name } = await withActivity();
  try {
    mac.send(activityPush(keys.pub));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    mac.send(activityPush(keys.pub, { event: "end" }));
    mac.send(action === "revoked"
      ? { type: "revoke", pubkey: keys.pub }
      : { type: "activityToken", device: keys.pub });
    await macSettled(mac);
    expect(await activityRecord(name, keys.pub)).toBeUndefined();
    mac.send({ type: "devices", devices: [keys.pub] });
    mac.send({ type: "activityToken", device: keys.pub, token: REPLACEMENT_TOKEN });
    await macSettled(mac);
    expect(await activityRecord(name, keys.pub)).toEqual({ token: REPLACEMENT_TOKEN });
  } finally {
    release(200);
  }
  await runInDurableObject(room(name), async (instance) => {
    await (instance as unknown as { activityTail: Promise<unknown> }).activityTail;
  });
  expect(calls).toHaveLength(1);
});

test("a rollback registration cannot replace a newer generation or misroute its pushes", async () => {
  const calls = fakeApns();
  const { mac, keys, room: name } = await withActivity();
  const older = { token: ACTIVITY_TOKEN, generation: 1_800_000_000_000 };
  const newer = { token: REPLACEMENT_TOKEN, generation: older.generation + 1000 };
  mac.send({ type: "activityToken", device: keys.pub, ...newer });
  mac.send({ type: "activityToken", device: keys.pub, ...older });
  mac.send({ type: "activityToken", device: keys.pub, generation: older.generation });
  mac.send({ ...activityPush(keys.pub), target: older });
  mac.send({ ...activityPush(keys.pub, { event: "end" }), target: { ...older, token: newer.token } });
  mac.send({ ...activityPush(keys.pub, { event: "end" }), target: older });
  mac.send({ ...activityPush(keys.pub), target: newer });
  await macSettled(mac);
  await runInDurableObject(room(name), async (instance) => {
    await (instance as unknown as { activityTail: Promise<unknown> }).activityTail;
  });
  expect(await activityRecord(name, keys.pub)).toEqual(newer);
  expect(calls.map((call) => [call.body.aps.event, call.url])).toEqual([
    ["end", `https://apns.test/3/device/${older.token}`],
    ["update", `https://apns.test/3/device/${newer.token}`],
  ]);

  mac.send({ ...activityPush(keys.pub, { event: "end" }), target: newer });
  await macSettled(mac);
  await runInDurableObject(room(name), async (instance) => {
    await (instance as unknown as { activityTail: Promise<unknown> }).activityTail;
  });
  expect(await activityRecord(name, keys.pub)).toBeUndefined();
  mac.send({ type: "activityToken", device: keys.pub, ...older });
  mac.send({ type: "activityToken", device: keys.pub, ...newer });
  mac.send({ ...activityPush(keys.pub), target: newer });
  await macSettled(mac);
  await runInDurableObject(room(name), async (instance) => {
    await (instance as unknown as { activityTail: Promise<unknown> }).activityTail;
  });
  expect(await activityRecord(name, keys.pub)).toBeUndefined();
  expect(calls).toHaveLength(3);
});

test("an activity push passes the host timestamp unchanged or defaults to relay time", async () => {
  const calls = fakeApns();
  const { mac, keys, room: name } = await withActivity();
  const now = 1_800_000_000_999;
  const deliver = tightBudgets(name, now);
  await deliver(JSON.stringify(activityPush(keys.pub, { timestamp: 9_000_000_000_000_000 })));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await deliver(JSON.stringify(activityPush(keys.pub)));
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls.map((call) => call.body.aps.timestamp)).toEqual([9_000_000_000_000_000, 1_800_000_000]);
});

test.each([0, -1, 1.5, "1", 2 ** 53])("a malformed activity timestamp closes the host socket (%s)", async (timestamp) => {
  const calls = fakeApns();
  const { mac, keys } = await withActivity();
  mac.send(activityPush(keys.pub, { timestamp }));
  expect(await mac.closed()).toBe(4001);
  expect(await mac.closedReason()).toBe("bad activity push");
  expect(calls).toHaveLength(0);
});

test("a live activity push carries counts only, to the activity topic, with no alert", async () => {
  const calls = fakeApns();
  const { mac, keys, room } = await withActivity();
  expect(await activityRecord(room, keys.pub)).toEqual({ token: ACTIVITY_TOKEN });

  mac.send(activityPush(keys.pub, { title: "secret", convId: "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b" }));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  const call = calls[0]!;
  expect(call.url).toBe(`https://apns.test/3/device/${ACTIVITY_TOKEN}`);
  expect(call.headers.get("apns-push-type")).toBe("liveactivity");
  expect(call.headers.get("apns-topic")).toBe("to.yumi.yorozu.ios.push-type.liveactivity");
  expect(call.headers.get("apns-priority")).toBe("5");
  expect(Object.keys(call.body)).toEqual(["aps"]);
  expect(Object.keys(call.body.aps).sort()).toEqual(["content-state", "event", "stale-date", "timestamp"]);
  expect(call.body.aps["content-state"]).toEqual(ACTIVITY_STATE);
  expect(JSON.stringify(call.body)).not.toMatch(/secret|6f1c2a3b|alert/);

  mac.send(activityPush(keys.pub, { priority: 10 }));
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]!.headers.get("apns-priority")).toBe("10");
});

const NOTIFY = JSON.stringify({ type: "notify", class: "reply", threadRef: "Ab3-_x9Z" });

const tightBudgets = (name: string, now: number) => (message: string) =>
  runInDurableObject(room(name), async (_instance, state) => {
    const socket = state.getWebSockets().find((ws) => ws.deserializeAttachment()?.role === "mac")!;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const limits = { RELAY_NOTIFY_PER_MINUTE: "2", RELAY_ACTIVITY_PER_MINUTE: "2" };
      const awake = new Room(state, { ...(env as unknown as Env), ...limits });
      await awake.webSocketMessage(socket, message);
    } finally {
      clock.mockRestore();
    }
  });

test("exhausting activity pushes refuses the third but leaves notifies their budget", async () => {
  const calls = fakeApns();
  const { mac, keys, room: name } = await withActivity();
  const deliver = tightBudgets(name, Date.now());
  const push = JSON.stringify(activityPush(keys.pub));
  for (let i = 0; i < 3; i++) await deliver(push);
  expect(await mac.next()).toEqual({ type: "state", state: "activity rate limit" });
  await vi.waitFor(() => expect(calls.filter((call) => call.url.endsWith(ACTIVITY_TOKEN))).toHaveLength(2));
  await deliver(NOTIFY);
  await vi.waitFor(() => expect(calls.filter((call) => call.url.endsWith(DEVICE_TOKEN))).toHaveLength(1));
});

test("exhausting notifies leaves activity pushes their budget", async () => {
  const calls = fakeApns();
  const { mac, keys, room: name } = await withActivity();
  const deliver = tightBudgets(name, Date.now());
  for (let i = 0; i < 3; i++) await deliver(NOTIFY);
  expect(await mac.next()).toEqual({ type: "state", state: "notify rate limit" });
  await vi.waitFor(() => expect(calls.filter((call) => call.url.endsWith(DEVICE_TOKEN))).toHaveLength(2));
  await deliver(JSON.stringify(activityPush(keys.pub)));
  await vi.waitFor(() => expect(calls.filter((call) => call.url.endsWith(ACTIVITY_TOKEN))).toHaveLength(1));
});

test("only the host registers activity tokens, only for known devices, and a malformed push closes it", async () => {
  const calls = fakeApns();
  const { mac, phone, keys, room } = await paired();
  phone.send({ type: "activityToken", device: keys.pub, token: ACTIVITY_TOKEN });
  expect(await phone.closed()).toBe(4001);

  mac.send({ type: "activityToken", device: "D".repeat(43), token: ACTIVITY_TOKEN });
  mac.send(activityPush("D".repeat(43)));
  await macSettled(mac);
  expect(await activityRecord(room, "D".repeat(43))).toBeUndefined();
  expect(calls).toHaveLength(0);

  mac.send(activityPush(keys.pub, { priority: 1 }));
  expect(await mac.closed()).toBe(4001);
});

test("an activity token apple calls gone is forgotten and the host is told", async () => {
  const calls = fakeApns(() => 410);
  const { mac, keys, room } = await withActivity();

  mac.send(activityPush(keys.pub));
  expect(await mac.next()).toEqual({ type: "activityGone", device: keys.pub });
  expect(await activityRecord(room, keys.pub)).toBeUndefined();
  expect(calls).toHaveLength(1);
  expect(await record(room, keys.pub)).toEqual({ deviceToken: DEVICE_TOKEN });
});

test("an activity ends: after the end push, or when the host forgets it, or the device is revoked", async () => {
  const calls = fakeApns();
  const { mac, phone, keys, room } = await withActivity();

  mac.send(activityPush(keys.pub, { event: "end", priority: 10, dismissalDate: 1_800_000_120 }));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]!.body.aps["dismissal-date"]).toBe(1_800_000_120);
  await vi.waitFor(async () => expect(await activityRecord(room, keys.pub)).toBeUndefined());

  mac.send({ type: "activityToken", device: keys.pub, token: ACTIVITY_TOKEN });
  await macSettled(mac);
  expect(await activityRecord(room, keys.pub)).toEqual({ token: ACTIVITY_TOKEN });
  mac.send({ type: "activityToken", device: keys.pub });
  await macSettled(mac);
  expect(await activityRecord(room, keys.pub)).toBeUndefined();

  mac.send({ type: "activityToken", device: keys.pub, token: ACTIVITY_TOKEN });
  mac.send({ type: "revoke", pubkey: keys.pub });
  expect(await phone.closed()).toBe(4001);
  expect(await activityRecord(room, keys.pub)).toBeUndefined();
});

test("an activity token follows the device into sandbox", async () => {
  const calls = fakeApns((url) => (url.startsWith("https://apns.test/") ? 400 : 200));
  const { mac, keys, room } = await withActivity();

  mac.send(activityPush(keys.pub));
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls.map((call) => new URL(call.url).host)).toEqual(["apns.test", "apns-sandbox.test"]);
  await vi.waitFor(async () => expect(await activityRecord(room, keys.pub)).toEqual({ token: ACTIVITY_TOKEN, sandbox: true }));
});

const DAY_MS = 24 * 60 * 60_000;

const quiet = (name: string, open = 0) => waitForRoomSockets(room(name), open);

const age = (name: string, ms: number) =>
  runInDurableObject(room(name), async (_instance, state) => {
    const storage = state.storage;
    const seen = await storage.get<number>("seen");
    if (seen !== undefined) await storage.put("seen", seen - ms);
    for (const [key, at] of await storage.list<number>({ prefix: "p:" })) await storage.put(key, at - ms);
  });

const stored = (name: string) =>
  runInDurableObject(room(name), async (_instance, state) => [...(await state.storage.list()).keys()]);

const contents = (name: string) =>
  runInDurableObject(room(name), async (_instance, state) => Object.fromEntries(await state.storage.list()));

const alarmAt = (name: string) =>
  runInDurableObject(room(name), (_instance, state) => state.storage.getAlarm());

async function abandoned() {
  const setup = await withActivity();
  setup.mac.close();
  expect(await setup.phone.next()).toMatchObject({ type: "owner", online: false });
  await frame(setup.phone, "YnVmZmVyZWQ", setup.keys);
  expect(await setup.phone.next()).toMatchObject({ type: "accepted", buffered: true });
  setup.phone.close();
  await quiet(setup.room);
  return setup;
}

async function wiped() {
  const setup = await abandoned();
  await age(setup.room, ROOM_IDLE_TTL_MS);
  expect(await runDurableObjectAlarm(room(setup.room))).toBe(true);
  expect(await stored(setup.room)).toEqual([]);
  return setup;
}

async function rejoin(name: string, keys: Keys): Promise<Client> {
  const phone = await connect(name);
  const { nonce } = await phone.next();
  phone.send({ type: "join", roomId: name, phonePubkey: keys.pub, sig: await sign(nonce, keys) });
  return phone;
}

test("a room nobody connects to is deleted with everything stored for it at 30 days, not at 29", async () => {
  const { keys, room: name } = await abandoned();
  const personal = [`p:${keys.pub}`, `push:${keys.pub}`, `activity:${keys.pub}`, "owner"];
  expect(await stored(name)).toEqual(expect.arrayContaining(personal));
  expect((await stored(name)).some((key) => key.startsWith("b:"))).toBe(true);

  await age(name, ROOM_IDLE_TTL_MS - DAY_MS);
  expect(await runDurableObjectAlarm(room(name))).toBe(true);
  expect(await stored(name)).toEqual(expect.arrayContaining(personal));

  await age(name, DAY_MS);
  expect(await runDurableObjectAlarm(room(name))).toBe(true);
  expect(await stored(name)).toEqual([]);
  expect(await alarmAt(name)).toBeNull();
});

test.each(["register", "join"])("a %s on day 20 moves the deletion to day 50", async (kind) => {
  const { macKeys, keys, room: name } = await abandoned();
  await age(name, 20 * DAY_MS);
  const back = kind === "register" ? await connectMac(macKeys) : await rejoin(name, keys);
  if (kind === "join") expect(await back.next()).toMatchObject({ type: "joined" });
  back.close();
  await quiet(name);

  await age(name, ROOM_IDLE_TTL_MS - DAY_MS);
  expect(await runDurableObjectAlarm(room(name))).toBe(true);
  expect(await stored(name)).toContain(`p:${keys.pub}`);
  await age(name, DAY_MS);
  expect(await runDurableObjectAlarm(room(name))).toBe(true);
  expect(await stored(name)).toEqual([]);
});

test("a wiped room rebuilds itself: its host registers and announces, and the device rejoins with no token", async () => {
  const { macKeys, keys, room: name } = await wiped();
  await runInDurableObject(room(name), (instance) => (instance as Room).alarm());
  expect(await stored(name)).toEqual([]);

  const mac = await connectMac(macKeys);
  expect(await stored(name)).toEqual(expect.arrayContaining(["owner", "seen"]));
  mac.send({ type: "devices", devices: [keys.pub] });
  const phone = await rejoin(name, keys);
  expect(await phone.next()).toMatchObject({ type: "joined", ownerOnline: true });
  await frame(phone, "YWZ0ZXItd2lwZQ", keys);
  expect(await mac.next()).toMatchObject({ type: "frame", payload: "YWZ0ZXItd2lwZQ" });
});

test("a device that comes back to a wiped room first is told the host is offline, and gets in once it announced", async () => {
  const { macKeys, keys, room: name } = await wiped();
  const early = await rejoin(name, keys);
  expect(await early.closed()).toBe(CLOSE_HOST_OFFLINE);
  expect(await early.closedReason()).toBe("host offline");

  const mac = await connectMac(macKeys);
  expect(await (await rejoin(name, keys)).closedReason()).toBe("host offline");
  mac.send({ type: "devices", devices: [keys.pub] });
  expect(await (await rejoin(name, keys)).next()).toMatchObject({ type: "joined" });
});

test("a wiped room stays unsure if its host disconnects before announcing, then rebuilds on announce", async () => {
  const { macKeys, keys, room: name } = await wiped();
  const first = await connectMac(macKeys);
  first.close();
  await quiet(name);

  const early = await rejoin(name, keys);
  expect(await early.closed()).toBe(CLOSE_HOST_OFFLINE);
  expect(await early.closedReason()).toBe("host offline");

  const mac = await connectMac(macKeys);
  mac.send({ type: "devices", devices: [keys.pub] });
  expect(await (await rejoin(name, keys)).next()).toMatchObject({ type: "joined", ownerOnline: true });
});

test("another key cannot register a wiped room", async () => {
  const { room: name } = await wiped();
  const squatter = await keypair();
  const socket = await connect(name);
  const { nonce } = await socket.next();
  socket.send({ type: "register", pubkey: squatter.pub, nonceSig: await sign(nonce, squatter) });
  expect(await socket.closed()).toBe(4001);
  expect(await socket.closedReason()).toBe("wrong room");
  expect(await stored(name)).not.toContain("owner");
});

test("an older relay's `gone` marker is deleted when its alarm runs, and nothing is armed for it again", async () => {
  const name = fakeRoom("legacy-gone");
  await runInDurableObject(room(name), async (_instance, state) => {
    await state.storage.put("gone", { at: Date.now() - DAY_MS, told: true });
    await state.storage.setAlarm(Date.now() + DAY_MS);
  });
  expect(await runDurableObjectAlarm(room(name))).toBe(true);
  expect(await stored(name)).toEqual([]);
  expect(await alarmAt(name)).toBeNull();
});

test("an alarm that runs early in a live room deletes nothing but a leftover marker", async () => {
  const { room: name } = await abandoned();
  const before = await contents(name);
  await runInDurableObject(room(name), (_instance, state) => state.storage.put("gone", { at: Date.now() }));
  expect(await runDurableObjectAlarm(room(name))).toBe(true);
  expect(await contents(name)).toEqual(before);
  expect(await alarmAt(name)).toBeLessThanOrEqual((before.seen as number) + ROOM_IDLE_TTL_MS);
});

test("a register already in flight when the deadline alarm runs keeps the room", async () => {
  const { macKeys, keys, room: name } = await abandoned();
  await age(name, ROOM_IDLE_TTL_MS);
  const mac = await connect(name);
  const { nonce } = await mac.next();
  const register = JSON.stringify({ type: "register", pubkey: macKeys.pub, nonceSig: await sign(nonce, macKeys) });
  await runInDurableObject(room(name), async (instance, state) => {
    const socket = state.getWebSockets()[0]!;
    const awake = instance as Room;
    await Promise.all([awake.webSocketMessage(socket, register), awake.alarm()]);
  });
  expect(await mac.next()).toMatchObject({ type: "registered" });
  expect(await stored(name)).toContain(`p:${keys.pub}`);
});

test("an open hibernated socket keeps the room and its device, however long since it joined", async () => {
  const { mac, phone, keys, room: name } = await paired();
  await age(name, ROOM_IDLE_TTL_MS + DAY_MS);
  expect(await runDurableObjectAlarm(room(name))).toBe(true);
  expect(await stored(name)).toEqual(expect.arrayContaining([`p:${keys.pub}`, `push:${keys.pub}`]));
  mac.send({ type: "ping" });
  expect(await mac.next()).toEqual({ type: "pong" });
  await settled(phone);
});

test("an older plugin's `seen` is ignored: no reply, no close, nothing stored", async () => {
  const { mac, keys, room: name } = await paired();
  await age(name, DAY_MS);
  const untokened = async () =>
    Object.entries(await contents(name)).filter(([key]) => !key.startsWith("t:") && key !== "token-order");
  const before = await untokened();
  mac.send({ type: "seen", devices: [keys.pub] });
  mac.send({ type: "seen", devices: ["short"] });
  expect(await mintToken(mac)).toEqual(expect.any(String));
  expect(await untokened()).toEqual(before);
});
