import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import "./hub-host.ts";
import type { Event } from "../src/envelope.ts";
import type { HostMessage, RemoteHostDriver } from "../src/remote-control.ts";

const { RemoteControl } = await import("../src/remote-control.ts");
const { optedIn, launchApp, remoteHostDirectory, remoteHostProofText, socketDriver } = await import("../src/remote-host.ts");
const { b64u, fromB64u, roomId, signFrame, verifyFrame } = await import("../src/wire.ts");

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey: Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url"),
    publicKey: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"),
  };
};
const signing = pair();
const keys = { signing, room: roomId(signing.publicKey) };
const thumbnail = { jpeg: "/9j/4AAQSkZJRgABAQ==", width: 854, height: 480 };

type AppOptions = { room?: string; locked?: boolean; unavailable?: boolean; lockAfter?: boolean; silent?: boolean; refuse?: boolean };

async function home(t: TestContext): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "yrh-"));
  const directory = path.join(root, "rh");
  await fs.mkdir(directory, { mode: 0o700 });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return directory;
}

async function app(t: TestContext, directory: string, opts: AppOptions = {}) {
  const seen = { connections: 0, open: 0, auths: 0, lines: [] as Record<string, unknown>[] };
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    seen.connections++;
    seen.open++;
    sockets.add(socket);
    socket.on("close", () => { seen.open--; sockets.delete(socket); });
    socket.on("error", () => {});
    if (opts.refuse) return void socket.destroy();
    const nonce = b64u(randomBytes(32));
    let trusted = false;
    const say = (message: object) => void socket.write(`${JSON.stringify(message)}\n`);
    if (!opts.silent) say({ type: "challenge", nonce });
    createInterface({ input: socket }).on("line", (line) => {
      const m = JSON.parse(line) as Record<string, string>;
      if (!trusted) {
        seen.auths++;
        const pub = fromB64u(m.pubkey!)!;
        const room = opts.room ?? keys.room;
        if (m.type !== "auth" || roomId(pub) !== room || !verifyFrame(pub, remoteHostProofText(room, nonce), m.sig!)) return void socket.destroy();
        trusted = true;
        return say({ type: "ready" });
      }
      seen.lines.push(m);
      const { id } = m;
      if (opts.unavailable) return say({ type: "error", id, reason: "unavailable" });
      if (m.type === "probe") {
        say(opts.locked ? { type: "probe", id, locked: true }
          : { type: "probe", id, locked: false, ...(m.thumbnail && { thumbnail: thumbnail.jpeg, width: 854, height: 480 }) });
      } else if (m.type === "session") {
        say({ type: "offer", id, sdp: "v=0 offer" });
        say({ type: "bogus", id });
        say({ type: "ice", id: "another", candidate: "not ours" });
      } else if (m.type === "ice") say({ type: "ice", id, candidate: `echo ${m.candidate}` });
      else if (m.type === "answer") {
        say({ type: "state", id, state: "live" });
        if (opts.lockAfter) say({ type: "end", id, reason: "locked" });
      }
    });
  });
  const file = path.join(directory, "host.sock");
  await new Promise<void>((resolve) => server.listen(file, resolve));
  await fs.chmod(file, 0o600);
  const stop = () => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  });
  t.after(stop);
  return { seen, stop };
}

function collect(driver: RemoteHostDriver) {
  const messages: HostMessage[] = [];
  let wake: (() => void) | undefined;
  const session = driver.open((message) => {
    messages.push(message);
    wake?.();
  });
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise<void>((resolve) => { wake = resolve; });
  };
  return { messages, session, until };
}

const eventually = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(done());
};

async function tap(driver: RemoteHostDriver) {
  const device = "device";
  const events: Event[] = [];
  let offered: { sessionId: string; token?: string } | undefined;
  const real: RemoteHostDriver = { ...driver, probe: async (withThumbnail) => withThumbnail ? { locked: false, thumbnail } : driver.probe(false) };
  const remote = new RemoteControl({
    driver: real, peers: () => [device], broadcast: (list) => void events.push(...list),
    sendTo: (_key, list) => {
      for (const event of list) if (event.kind === "remote_session") offered = event.data;
      return true;
    },
  });
  const { sessionId } = await remote.stall("33333333-3333-4333-8333-333333333333");
  await remote.request(device, { convId: "33333333-3333-4333-8333-333333333333", sessionId, action: "start", token: offered!.token! }, () => {});
  remote.stop();
  const last = events.filter((event) => event.kind === "remote_session").at(-1)!;
  return (last.data as { reason?: string }).reason;
}

test("the socket path is private to the app and fits sun_path", () => {
  const file = path.join(remoteHostDirectory("/Users/averyveryverylongusername"), "host.sock");
  assert.equal(file, "/Users/averyveryverylongusername/Library/Application Support/to.yumi.yorozu/remote-host/host.sock");
  assert.ok(Buffer.byteLength(file) < 104);
});

test("the proof the app checks is Ed25519 over its own domain and the pairing room", () => {
  const fixed = {
    privateKey: Buffer.alloc(32, 7),
    publicKey: Buffer.from("ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c", "hex"),
  };
  const nonce = b64u(Buffer.alloc(32, 9));
  const room = roomId(fixed.publicKey);
  assert.equal(remoteHostProofText(room, nonce), `yorozu-remote-host|${room}|${nonce}`);
  assert.equal(signFrame(fixed.privateKey, remoteHostProofText(room, nonce)), "fE-paMnu55ago96iGXfOLslPnmaXaqXuxJISXQoOCJ_LU2OYxDjreYXSzX2Vf2qYH0MPk76DXLI5fsZHIprkBQ");
});

test("probes and one session share an authenticated connection, closed when the last one is done", async (t) => {
  const directory = await home(t);
  const { seen } = await app(t, directory);
  const driver = socketDriver({ keys, directory });
  assert.deepEqual(await Promise.all([driver.probe(true), driver.probe(false)]), [{ locked: false, thumbnail }, { locked: false }]);
  assert.equal(seen.connections, 1);
  await eventually(() => seen.open === 0);

  const { messages, session, until } = collect(driver);
  await until(() => messages.length >= 1);
  assert.deepEqual(await driver.probe(false), { locked: false });
  session.send({ type: "ice", candidate: "candidate:9" });
  session.send({ type: "answer", sdp: "v=0 answer" });
  await until(() => messages.length >= 3);
  assert.deepEqual(messages, [
    { type: "offer", sdp: "v=0 offer" }, { type: "ice", candidate: "echo candidate:9" }, { type: "state", state: "live" },
  ], "unknown lines and other ids are dropped");
  assert.equal(seen.connections, 2, "the probe reused the session's connection");
  session.close();
  await eventually(() => seen.open === 0);
  assert.equal(seen.lines.at(-1)!.type, "end");
  assert.equal(messages.length, 3, "a close the plugin asked for reports no end");
});

test("a locked Mac, the app's own end and a lost app are reported once", async (t) => {
  const locked = await home(t);
  await app(t, locked, { locked: true });
  assert.deepEqual(await socketDriver({ keys, directory: locked }).probe(true), { locked: true });

  const locking = await home(t);
  await app(t, locking, { lockAfter: true });
  const first = collect(socketDriver({ keys, directory: locking }));
  first.session.send({ type: "answer", sdp: "v=0 answer" });
  await first.until(() => first.messages.some((message) => message.type === "end"));
  assert.deepEqual(first.messages.at(-1), { type: "end", reason: "locked" });

  const quitting = await home(t);
  const host = await app(t, quitting);
  const second = collect(socketDriver({ keys, directory: quitting }));
  await second.until(() => second.messages.length >= 1);
  await host.stop();
  await second.until(() => second.messages.length >= 2);
  assert.deepEqual(second.messages.at(-1), { type: "end", reason: "error" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(second.messages.filter((message) => message.type === "end").length, 1);
});

test("a missing socket, a refused peer, a bad host proof, a missing permission and a silent app end as host_unavailable", async (t) => {
  const cases: [string, AppOptions | undefined][] = [
    ["missing socket", undefined], ["refused peer", { refuse: true }], ["bad proof", { room: roomId(pair().publicKey) }],
    ["missing permission", { unavailable: true }], ["silent app", { silent: true }],
  ];
  for (const [name, opts] of cases) {
    const directory = await home(t);
    if (opts) await app(t, directory, opts);
    const driver = socketDriver({ keys, directory, handshakeMs: 100 });
    await assert.rejects(driver.probe(true), name);
    assert.equal(await tap(driver), "host_unavailable", name);
    const { messages, until } = collect(driver);
    await until(() => messages.length > 0);
    assert.deepEqual(messages, [{ type: "end", reason: "host_unavailable" }], name);
  }
});

async function script(t: TestContext, talk: (socket: Socket, lines: AsyncIterator<string>) => Promise<void> | void, allowHalfOpen = false) {
  const directory = await home(t);
  const received: string[] = [];
  const closed: Promise<void>[] = [];
  const server = createServer({ allowHalfOpen }, (socket) => {
    socket.on("error", () => {});
    closed.push(new Promise((resolve) => socket.on("close", () => resolve())));
    const input = createInterface({ input: socket }).on("line", (line) => received.push(line));
    void talk(socket, input[Symbol.asyncIterator]());
  });
  const file = path.join(directory, "host.sock");
  await new Promise<void>((resolve) => server.listen(file, resolve));
  await fs.chmod(file, 0o600);
  t.after(() => server.close());
  return { driver: socketDriver({ keys, directory }), received, closed: () => Promise.all(closed) };
}

const line = (message: object) => `${JSON.stringify(message)}\n`;
const challenge = () => line({ type: "challenge", nonce: b64u(randomBytes(32)) });

test("handshake messages out of order or repeated close the connection and leak no request", async (t) => {
  const cases: [string, () => string, string[]][] = [
    ["ready before the challenge", () => line({ type: "ready" }), []],
    ["ready before the challenge, then a challenge", () => line({ type: "ready" }) + challenge(), []],
    ["a second challenge", () => challenge() + challenge(), ["auth"]],
    ["a malformed nonce", () => line({ type: "challenge", nonce: "short" }) + line({ type: "ready" }), []],
    ["a probe answer before ready", () => challenge() + line({ type: "probe", id: "x", locked: false }), ["auth"]],
  ];
  for (const [name, opening, allowed] of cases) {
    const { driver, received, closed } = await script(t, (socket) => void socket.write(opening()));
    await assert.rejects(driver.probe(true), /not listening or refused/, name);
    await closed();
    assert.ok(received.every((text) => allowed.includes(JSON.parse(text).type)), name);
  }
  for (const late of [challenge(), line({ type: "ready" })]) {
    const { driver, received, closed } = await script(t, async (socket, lines) => {
      socket.write(challenge());
      await lines.next();
      socket.write(line({ type: "ready" }));
      await lines.next();
      socket.write(late);
    });
    await assert.rejects(driver.probe(true), /closed the connection/);
    await closed();
    assert.deepEqual(received.map((text) => JSON.parse(text).type), ["auth", "probe"]);
  }
});

test("every frame from the app is held to 1 MiB of UTF-8, complete or not", async (t) => {
  const max = 1024 * 1024;
  const answer = (id: string, bytes: number, fill: string) => {
    const empty = JSON.stringify({ type: "probe", id, locked: false, pad: "" });
    const room = bytes - Buffer.byteLength(empty);
    const width = Buffer.byteLength(fill);
    const text = JSON.stringify({ type: "probe", id, locked: false, pad: fill.repeat(Math.floor(room / width)) + "a".repeat(room % width) });
    assert.equal(Buffer.byteLength(text), bytes);
    return Buffer.from(text);
  };
  const probe = async (send: (socket: Socket, id: string) => void) => {
    const { driver } = await script(t, async (socket, lines) => {
      socket.write(challenge());
      await lines.next();
      socket.write(line({ type: "ready" }));
      const { value } = await lines.next();
      send(socket, JSON.parse(value).id);
    });
    return driver.probe(false);
  };
  const newline = Buffer.from("\n");
  for (const fill of ["a", "あ"]) {
    assert.deepEqual(await probe((socket, id) => void socket.write(Buffer.concat([answer(id, max, fill), newline]))), { locked: false }, `${fill} at the limit`);
    await assert.rejects(probe((socket, id) => void socket.write(Buffer.concat([answer(id, max + 1, fill), newline]))), /closed the connection/, `${fill} over it`);
  }
  await assert.rejects(probe((socket, id) => {
    const bytes = answer(id, max + 1, "あ");
    for (let at = 0; at < bytes.length; at += 50_001) socket.write(bytes.subarray(at, at + 50_001));
  }), /closed the connection/, "unfinished");
});

test("data after the final answer or a closure is discarded, not buffered", async (t) => {
  const concat = t.mock.method(Buffer, "concat");
  const trailing = Buffer.concat([Buffer.from("x\n"), Buffer.alloc(4 * 1024 * 1024, 0x61)]);
  for (const together of [false, true]) {
    let flushed: Promise<void> | undefined;
    const { driver } = await script(t, async (socket, lines) => {
      socket.write(challenge());
      await lines.next();
      socket.write(line({ type: "ready" }));
      const { value } = await lines.next();
      const answer = Buffer.from(line({ type: "probe", id: JSON.parse(value).id, locked: false }));
      const ended = lines.next();
      socket.write(together ? Buffer.from(`${answer}x\n`) : answer);
      await ended;
      flushed = new Promise((resolve) => socket.end(trailing, () => resolve()));
    }, true);
    concat.mock.resetCalls();
    assert.deepEqual(await driver.probe(false), { locked: false });
    await eventually(() => flushed !== undefined);
    await flushed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const largest = Math.max(...concat.mock.calls.map((call) => call.result?.length ?? 0));
    assert.ok(largest < 1024, `buffered ${largest} bytes`);
  }
});

test("a socket or folder others could reach is not dialled", async (t) => {
  const directory = await home(t);
  const { seen } = await app(t, directory);
  await fs.chmod(directory, 0o755);
  await assert.rejects(socketDriver({ keys, directory }).probe(false));
  await fs.chmod(directory, 0o700);
  await fs.chmod(path.join(directory, "host.sock"), 0o666);
  await assert.rejects(socketDriver({ keys, directory }).probe(false));
  assert.equal(seen.connections, 0);
});

test("the app is never launched without this host's private opt-in marker", async (t) => {
  const directory = await home(t);
  const marker = path.join(directory, "enabled");
  assert.equal(optedIn(directory, keys.room), false);
  await fs.writeFile(marker, keys.room, { mode: 0o600 });
  assert.equal(optedIn(directory, keys.room), true);
  await fs.rm(marker);
  let launches = 0;
  const driver = socketDriver({ keys, directory, wakeMs: 50, launch: () => void launches++ });
  await assert.rejects(driver.probe(true));
  await fs.writeFile(marker, `${roomId(pair().publicKey)}\n`, { mode: 0o600 });
  await assert.rejects(driver.probe(true), "another host's marker");
  await fs.writeFile(marker, `${keys.room}\n`);
  await fs.chmod(marker, 0o644);
  await assert.rejects(driver.probe(true), "a marker others can read");
  await fs.rm(marker);
  await fs.symlink("/etc/hosts", marker);
  await assert.rejects(driver.probe(true), "a link");
  assert.equal(launches, 0);
});

test("with the marker a stopped app is launched once, awaited and used after the normal challenge", async (t) => {
  const directory = await home(t);
  await fs.writeFile(path.join(directory, "enabled"), `${keys.room}\n`, { mode: 0o600 });
  let launches = 0;
  let started: ReturnType<typeof app> | undefined;
  const driver = socketDriver({ keys, directory, launch: () => {
    launches++;
    setTimeout(() => { started = app(t, directory); }, 250);
  } });
  assert.deepEqual(await Promise.all([driver.probe(true), driver.probe(false)]), [{ locked: false, thumbnail }, { locked: false }]);
  assert.equal(launches, 1);
  assert.equal((await started!).seen.auths, 1);
  assert.deepEqual(await driver.probe(false), { locked: false });
  assert.equal(launches, 1, "a listening app is not launched again");
});

test("an app that refuses is not relaunched, and one that never listens ends as host_unavailable", async (t) => {
  let launches = 0;
  const launch = () => void launches++;
  const refusing = await home(t);
  await fs.writeFile(path.join(refusing, "enabled"), keys.room, { mode: 0o600 });
  await app(t, refusing, { refuse: true });
  await assert.rejects(socketDriver({ keys, directory: refusing, launch, wakeMs: 100 }).probe(true));
  assert.equal(launches, 0);

  const dead = await home(t);
  await fs.writeFile(path.join(dead, "enabled"), keys.room, { mode: 0o600 });
  const driver = socketDriver({ keys, directory: dead, launch, wakeMs: 100 });
  assert.equal(await tap(driver), "host_unavailable");
  assert.equal(launches, 1);
});

test("the launcher only asks LaunchServices for the hidden app", () => {
  const calls: unknown[][] = [];
  launchApp(((...args: unknown[]) => {
    calls.push(args);
    return { on: () => {}, unref: () => {} };
  }) as unknown as typeof spawn);
  assert.deepEqual(calls.map(([command, args]) => [command, args]),
    [["/usr/bin/open", ["-g", "-j", "-b", "to.yumi.yorozu", "--args", "--remote-host-background"]]]);
});
