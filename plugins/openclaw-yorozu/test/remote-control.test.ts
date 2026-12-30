import assert from "node:assert/strict";
import { test } from "node:test";
import type { Event, PeerInfo, RemoteSession } from "../src/envelope.ts";
import type { HostMessage, Probe, RemoteControl as Control, RemoteHostDriver } from "../src/remote-control.ts";
import { convId, hello, host, newDevice, peer } from "./hub-host.ts";
import { keyedQueue } from "../src/keyed-queue.ts";

const { encodeEvent, parseEvent, REMOTE_CONTROL } = await import("../src/envelope.ts");
const { CONNECT_MS, dispatchRemote, LIVE_MS, parseHostLine, parseProbe, RemoteControl, stateFor, TOKEN_MS } =
  await import("../src/remote-control.ts");

const otherConv = "33333333-3333-4333-8333-333333333333";
const sessionId = "44444444-4444-4444-8444-444444444444";
const token = "A".repeat(43);
const thumbnail: Probe = { locked: false, thumbnail: { jpeg: "/9j/4AAQSkZJRgABAQ==", width: 854, height: 480 } };
const remotePeer: PeerInfo = { ...peer, capabilities: [REMOTE_CONTROL] };
const parse = (event: unknown) => parseEvent(Buffer.from(JSON.stringify(event)));
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function deferred() {
  let resolve!: (probe: Probe) => void;
  const promise = new Promise<Probe>((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeDriver(probes: (Probe | Error | Promise<Probe>)[]) {
  const calls = { probes: [] as boolean[], opened: 0, closed: 0, toHost: [] as HostMessage[] };
  let listener: ((message: HostMessage) => void) | undefined;
  const driver: RemoteHostDriver = {
    probe: async (withThumbnail) => {
      calls.probes.push(withThumbnail);
      const next = probes.shift() ?? (withThumbnail ? thumbnail : { locked: false });
      if (next instanceof Error) throw next;
      return next;
    },
    open: (onMessage) => {
      calls.opened++;
      listener = onMessage;
      return { send: (message) => void calls.toHost.push(message), close: () => void calls.closed++ };
    },
  };
  return { driver, calls, fromHost: (message: HostMessage) => listener!(message) };
}

function clock() {
  let now = 1_000;
  let next = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    now: () => now,
    setTimer: (callback: () => void, ms: number) => {
      timers.set(++next, { at: now + ms, callback });
      return next as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer: ReturnType<typeof setTimeout>) => void timers.delete(timer as unknown as number),
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now || !timers.has(id)) continue;
        timers.delete(id);
        timer.callback();
      }
    },
    skew(ms: number) {
      now += ms;
    },
    get pending() { return timers.size; },
  };
}

function setup(probes: (Probe | Error | Promise<Probe>)[] = [thumbnail], peers = ["phone", "tablet"], macs: string[] = []) {
  const fake = fakeDriver(probes);
  const time = clock();
  const broadcasts: RemoteSession[] = [];
  const signals: { deviceKey: string; event: Event }[] = [];
  const tokens = new Map<string, string>();
  const reachable = { value: true };
  const statuses: (string | undefined)[] = [undefined];
  const control: InstanceType<typeof RemoteControl> = new RemoteControl({
    driver: fake.driver,
    broadcast: (events) => {
      for (const event of events) {
        assert.equal(event.kind, "remote_session");
        broadcasts.push(event.data as RemoteSession);
      }
    },
    sendTo: (deviceKey, events) => {
      for (const event of events) {
        if (event.kind === "remote_session") tokens.set(`${event.data.sessionId} ${deviceKey}`, event.data.token!);
        else signals.push({ deviceKey, event });
      }
      return reachable.value;
    },
    peers: () => peers,
    hostStatePeers: () => macs,
    changed: () => {
      if (statuses.at(-1) !== control.status) statuses.push(control.status);
    },
    ...time,
  });
  const answers: Event[] = [];
  const request = (deviceKey: string, data: RemoteSession) => control.request(deviceKey, data, (events) => void answers.push(...events));
  const tokenOf = (sessionId: string, deviceKey: string) => tokens.get(`${sessionId} ${deviceKey}`);
  return { fake, time, control, statuses, broadcasts, signals, tokens, tokenOf, reachable, answers, request, peers };
}

async function offered(t = setup()) {
  const offer = await t.control.stall(convId);
  assert.equal(offer.state, "pending");
  return { ...t, offer, start: (deviceKey = "phone", data: Partial<RemoteSession> = {}) =>
    t.request(deviceKey, { convId, sessionId: offer.sessionId, action: "start", token: t.tokenOf(offer.sessionId, deviceKey), ...data }) };
}

test("remote_session and remote_signal parse in both directions and refuse malformed data", () => {
  const pending = { kind: "remote_session", data: { convId, sessionId, state: "pending", token, expiresAt: 5, thumbnail: "AAAA", width: 854, height: 480 } };
  const start = { kind: "remote_session", data: { convId, sessionId, action: "start", token } };
  const end = { kind: "remote_session", data: { convId, sessionId, action: "end", future: 1 } };
  const offer = { kind: "remote_signal", data: { sessionId, type: "offer", sdp: "v=0" } };
  const ice = { kind: "remote_signal", data: { sessionId, type: "ice", candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 } };
  for (const event of [pending, start, end, offer, ice]) assert.equal(parse(event)?.kind, event.kind);
  assert.equal(parse({ kind: "remote_session", data: { convId, sessionId, state: "locked", reason: "locked" } })?.kind, "remote_session");

  for (const data of [
    { convId, sessionId, state: "pending", action: "start" },
    { convId, sessionId },
    { convId, sessionId, state: "paused" },
    { convId, sessionId, action: "start", token: "short" },
    { convId: "nope", sessionId, action: "end" },
    { convId, sessionId, state: "pending", thumbnail: "A".repeat(512 * 1024 + 1) },
  ]) assert.equal(parse({ kind: "remote_session", data })?.kind, "invalid", JSON.stringify(data).slice(0, 80));
  for (const data of [
    { sessionId, type: "offer" },
    { sessionId, type: "ice" },
    { sessionId, type: "bye", sdp: "v=0" },
    { sessionId: "x", type: "answer", sdp: "v=0" },
    { sessionId, type: "answer", sdp: "x".repeat(64 * 1024 + 1) },
  ]) assert.equal(parse({ kind: "remote_signal", data })?.kind, "invalid", JSON.stringify(data).slice(0, 80));
});

test("a stall on an unlocked Mac posts a 480p thumbnail and a single-use token per capable device, with no media connection", async () => {
  const t = await offered();
  assert.deepEqual(t.fake.calls.probes, [true], "one probe with a thumbnail");
  assert.equal(t.fake.calls.opened, 0, "no host session, so no WebRTC peer, before the tap");
  assert.equal(t.broadcasts.length, 0, "the pending bubble is sent per device, never broadcast");
  assert.deepEqual(t.offer, {
    convId, sessionId: t.offer.sessionId, state: "pending", expiresAt: 1_000 + TOKEN_MS,
    thumbnail: "/9j/4AAQSkZJRgABAQ==", width: 854, height: 480,
  });
  const phone = t.tokenOf(t.offer.sessionId, "phone");
  const tablet = t.tokenOf(t.offer.sessionId, "tablet");
  assert.match(phone!, /^[A-Za-z0-9_-]{43}$/);
  assert.match(tablet!, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(phone, tablet, "each device gets a token of its own");
  assert.equal(t.tokens.size, 2);
  assert.equal(parse({ kind: "remote_session", data: { ...t.offer, token: phone } })?.kind, "remote_session", "what the host posts passes its own check");
  assert.equal(t.control.pending, 1);
  assert.equal(t.signals.length, 0);
});

test("a token is bound to its device and capability, and one redemption spends every sibling", async () => {
  const t = await offered(setup([thumbnail], ["phone", "tablet"]));
  const phone = t.tokenOf(t.offer.sessionId, "phone");
  await t.start("legacy", { token: phone });
  assert.deepEqual(t.answers, [], "a device without remote-control gets no answer");
  await t.start("tablet", { token: phone });
  assert.deepEqual(t.answers.map((event) => (event.data as RemoteSession).reason), ["token_invalid"]);
  assert.equal(t.control.pending, 1, "a forwarded token spends nothing");
  assert.equal(t.fake.calls.opened, 0);

  await t.start("phone");
  assert.equal(t.fake.calls.opened, 1);
  assert.equal(t.control.active?.deviceKey, "phone");
  await t.start("tablet");
  assert.equal((t.answers.at(-1)!.data as RemoteSession).reason, "token_replayed", "the sibling token died with the redemption");
  assert.equal(t.fake.calls.opened, 1);

  await t.request("legacy", { convId, sessionId: t.offer.sessionId, action: "end" });
  assert.equal(t.fake.calls.closed, 0, "a device without remote-control cannot end it");
});

test("the session slot is held while the lock is checked, so an end or a stop cancels the start", async () => {
  const ended = deferred();
  const t = await offered(setup([thumbnail, ended.promise]));
  const starting = t.start("phone");
  assert.deepEqual(t.control.active, { sessionId: t.offer.sessionId, deviceKey: "phone", live: false });
  const second = await t.control.stall(convId);
  await t.request("tablet", { convId, sessionId: second.sessionId, action: "start", token: t.tokenOf(second.sessionId, "tablet") });
  assert.deepEqual(t.broadcasts.at(-1), { convId, sessionId: second.sessionId, state: "failed", reason: "busy" });
  await t.request("tablet", { convId, sessionId: t.offer.sessionId, action: "end" });
  assert.equal(t.control.active?.deviceKey, "phone", "only the device that started it can end it");
  await t.request("phone", { convId, sessionId: t.offer.sessionId, action: "end" });
  assert.deepEqual(t.broadcasts.at(-1), { convId, sessionId: t.offer.sessionId, state: "ended", reason: "user" });
  ended.resolve({ locked: false });
  await starting;
  assert.equal(t.fake.calls.opened, 0, "the helper never opens");
  assert.equal(t.control.active, undefined);
  assert.equal(t.time.pending, 0, "no timer survives");

  const stopped = deferred();
  const s = await offered(setup([thumbnail, stopped.promise]));
  const pending = s.start("phone");
  s.control.stop();
  stopped.resolve({ locked: false });
  await pending;
  assert.equal(s.fake.calls.opened, 0, "no helper after the channel stops");
  assert.equal(s.control.active, undefined);
  assert.equal(s.time.pending, 0);
  await assert.rejects(s.control.stall(convId), /stopped/);
});

test("revoking, replacing or losing the controlling device ends its session and cancels its starts and tokens", async () => {
  const live = await offered();
  await live.start("phone");
  live.fake.fromHost({ type: "state", state: "live" });
  live.control.gone("tablet");
  assert.equal(live.fake.calls.closed, 0, "another device leaving changes nothing");
  live.control.gone("phone");
  assert.equal(live.fake.calls.closed, 1);
  assert.equal(live.control.active, undefined);
  assert.deepEqual(live.broadcasts.at(-1), { convId, sessionId: live.offer.sessionId, state: "ended", reason: "disconnected" });
  assert.equal(live.time.pending, 0);

  const probing = deferred();
  const starting = await offered(setup([thumbnail, probing.promise]));
  const start = starting.start("phone");
  starting.control.gone("phone");
  probing.resolve({ locked: false });
  await start;
  assert.equal(starting.fake.calls.opened, 0, "a start awaiting its lock check is cancelled");
  assert.deepEqual(starting.broadcasts.at(-1), { convId, sessionId: starting.offer.sessionId, state: "failed", reason: "disconnected" });

  const offer = await offered();
  offer.control.gone("tablet");
  await offer.start("tablet");
  assert.equal((offer.answers.at(-1)!.data as RemoteSession).reason, "token_invalid", "a gone device's token is void");
  await offer.start("phone");
  assert.equal(offer.fake.calls.opened, 1);
});

test("a stall on a locked Mac shows Mac locked with no thumbnail, token or media", async () => {
  const t = setup([{ locked: true }]);
  const locked = await t.control.stall(convId);
  assert.deepEqual(locked, { convId, sessionId: locked.sessionId, state: "locked", reason: "locked" });
  assert.equal(t.broadcasts[0]!.token, undefined);
  assert.equal(t.broadcasts[0]!.thumbnail, undefined);
  assert.equal(t.control.pending, 0);
  assert.equal(t.fake.calls.opened, 0);
  assert.equal(t.time.pending, 0);
});

test("the tap authorizes a live session and relays SDP and ICE only to the device that tapped", async () => {
  const t = await offered();
  await t.start("phone");
  assert.equal(t.fake.calls.opened, 1, "the tap opens the host session");
  assert.deepEqual(t.fake.calls.probes, [true, false], "the lock is checked again, without a thumbnail");
  assert.deepEqual(t.answers, []);
  assert.deepEqual(t.control.active, { sessionId: t.offer.sessionId, deviceKey: "phone", live: false });

  t.fake.fromHost({ type: "offer", sdp: "v=0 offer" });
  t.fake.fromHost({ type: "ice", candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 });
  assert.deepEqual(t.signals, [
    { deviceKey: "phone", event: { kind: "remote_signal", data: { sessionId: t.offer.sessionId, type: "offer", sdp: "v=0 offer" } } },
    { deviceKey: "phone", event: { kind: "remote_signal", data: { sessionId: t.offer.sessionId, type: "ice", candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 } } },
  ]);

  assert.equal(t.control.signal("tablet", { sessionId: t.offer.sessionId, type: "answer", sdp: "v=0 answer" }), false, "another device cannot steer it");
  assert.equal(t.control.signal("phone", { sessionId: otherConv, type: "answer", sdp: "v=0 answer" }), false);
  assert.equal(t.control.signal("phone", { sessionId: t.offer.sessionId, type: "offer", sdp: "v=0" }), false, "only the host offers");
  assert.equal(t.control.signal("phone", { sessionId: t.offer.sessionId, type: "answer", sdp: "v=0 answer" }), true);
  assert.equal(t.control.signal("phone", { sessionId: t.offer.sessionId, type: "ice", candidate: "candidate:2", sdpMid: "0" }), true);
  assert.deepEqual(t.fake.calls.toHost, [{ type: "answer", sdp: "v=0 answer" }, { type: "ice", candidate: "candidate:2", sdpMid: "0" }]);

  t.fake.fromHost({ type: "state", state: "live" });
  t.fake.fromHost({ type: "state", state: "live" });
  assert.deepEqual(t.broadcasts, [{ convId, sessionId: t.offer.sessionId, state: "live" }], "live once");
  assert.equal(t.control.active?.live, true);
});

test("the token is spent by the first tap: a replay fails and the live session stays", async () => {
  const t = await offered();
  await t.start("phone");
  await t.start("phone");
  await t.start("tablet");
  assert.deepEqual(t.answers, [
    { kind: "remote_session", data: { convId, sessionId: t.offer.sessionId, state: "failed", reason: "token_replayed" } },
    { kind: "remote_session", data: { convId, sessionId: t.offer.sessionId, state: "failed", reason: "token_replayed" } },
  ]);
  assert.equal(t.fake.calls.opened, 1);
  assert.equal(t.fake.calls.closed, 0);
  assert.equal(t.control.active?.deviceKey, "phone");
});

test("a wrong token or conversation is refused and leaves the offer usable", async () => {
  const t = await offered();
  await t.start("phone", { token: "B".repeat(43) });
  await t.start("phone", { token: undefined });
  await t.start("phone", { convId: otherConv });
  await t.request("phone", { convId, sessionId: otherConv, action: "start", token });
  assert.deepEqual(t.answers.map((event) => (event.data as RemoteSession).reason), ["token_invalid", "token_invalid", "token_invalid", "token_invalid"]);
  assert.equal(t.fake.calls.opened, 0);
  await t.start("phone");
  assert.equal(t.fake.calls.opened, 1);
});

test("an untapped token expires after 120 s, the bubble ends and a late tap fails", async () => {
  const t = await offered();
  t.time.advance(TOKEN_MS - 1);
  assert.equal(t.control.pending, 1);
  t.time.advance(1);
  assert.equal(t.control.pending, 0);
  assert.deepEqual(t.broadcasts.at(-1), { convId, sessionId: t.offer.sessionId, state: "ended", reason: "expired" });
  await t.start("phone");
  assert.deepEqual(t.answers, [{ kind: "remote_session", data: { convId, sessionId: t.offer.sessionId, state: "failed", reason: "token_expired" } }]);
  assert.equal(t.fake.calls.opened, 0);
});

test("a tap on a token past its expiry is refused even before its timer runs", async () => {
  const t = await offered();
  t.time.skew(TOKEN_MS);
  await t.start("phone");
  assert.equal((t.answers[0]!.data as RemoteSession).reason, "token_expired");
  assert.deepEqual(t.broadcasts.at(-1), { convId, sessionId: t.offer.sessionId, state: "ended", reason: "expired" });
  assert.equal(t.fake.calls.opened, 0);
  assert.equal(t.time.pending, 0);
});

test("a Mac locked at tap time shows Mac locked and opens nothing", async () => {
  const t = await offered(setup([thumbnail, { locked: true }]));
  await t.start("phone");
  assert.equal(t.fake.calls.opened, 0);
  assert.deepEqual(t.broadcasts.at(-1), { convId, sessionId: t.offer.sessionId, state: "locked", reason: "locked" });
  await t.start("phone");
  assert.equal((t.answers.at(-1)!.data as RemoteSession).reason, "token_replayed");
});

test("locking the Mac mid-session tears everything down and shows Mac locked", async () => {
  const t = await offered();
  await t.start("phone");
  t.fake.fromHost({ type: "state", state: "live" });
  t.fake.fromHost({ type: "end", reason: "locked" });
  assert.equal(t.fake.calls.closed, 1);
  assert.equal(t.control.active, undefined);
  assert.equal(t.time.pending, 0, "no timer survives");
  assert.deepEqual(t.broadcasts.at(-1), { convId, sessionId: t.offer.sessionId, state: "locked", reason: "locked" });
  assert.equal(t.control.signal("phone", { sessionId: t.offer.sessionId, type: "answer", sdp: "v=0" }), false);
});

test("the user's end, a lost peer, timeouts and a stop each tear down the host session", async () => {
  const user = await offered();
  await user.start("phone");
  user.fake.fromHost({ type: "state", state: "live" });
  await user.request("tablet", { convId, sessionId: user.offer.sessionId, action: "end" });
  assert.equal(user.fake.calls.closed, 0, "a device that lost the race cannot end the winner's session");
  await user.request("phone", { convId, sessionId: user.offer.sessionId, action: "end" });
  assert.equal(user.fake.calls.closed, 1);
  assert.deepEqual(user.broadcasts.at(-1), { convId, sessionId: user.offer.sessionId, state: "ended", reason: "user" });

  const connect = await offered();
  await connect.start("phone");
  connect.time.advance(CONNECT_MS);
  assert.equal(connect.fake.calls.closed, 1);
  assert.deepEqual(connect.broadcasts.at(-1), { convId, sessionId: connect.offer.sessionId, state: "failed", reason: "connect_timeout" });

  const long = await offered();
  await long.start("phone");
  long.fake.fromHost({ type: "state", state: "live" });
  long.time.advance(LIVE_MS);
  assert.deepEqual(long.broadcasts.at(-1), { convId, sessionId: long.offer.sessionId, state: "ended", reason: "timeout" });

  const lost = await offered();
  await lost.start("phone");
  lost.reachable.value = false;
  lost.fake.fromHost({ type: "offer", sdp: "v=0" });
  assert.deepEqual(lost.broadcasts.at(-1), { convId, sessionId: lost.offer.sessionId, state: "failed", reason: "disconnected" });

  const stopped = await offered();
  await stopped.control.stall(convId);
  await stopped.start("phone");
  stopped.control.stop();
  assert.equal(stopped.fake.calls.closed, 1);
  assert.equal(stopped.control.pending, 0);
  assert.equal(stopped.time.pending, 0);

  for (const t of [user, connect, long, lost, stopped]) assert.equal(t.control.active, undefined);
});

test("dismissing a pending bubble spends its token; a second session waits for the first", async () => {
  const t = await offered();
  await t.request("phone", { convId, sessionId: t.offer.sessionId, action: "end" });
  assert.deepEqual(t.broadcasts.at(-1), { convId, sessionId: t.offer.sessionId, state: "ended", reason: "dismissed" });
  await t.start("phone");
  assert.equal((t.answers.at(-1)!.data as RemoteSession).reason, "token_expired");

  const busy = await offered();
  await busy.start("phone");
  const second = await busy.control.stall(convId);
  await busy.request("phone", { convId, sessionId: second.sessionId, action: "start", token: busy.tokenOf(second.sessionId, "phone") });
  assert.deepEqual(busy.broadcasts.at(-1), { convId, sessionId: second.sessionId, state: "failed", reason: "busy" }, "every device's bubble learns it");
  assert.deepEqual(busy.answers, []);
  assert.equal(busy.fake.calls.opened, 1);
  assert.equal(busy.control.pending, 0);
  await busy.request("tablet", { convId, sessionId: second.sessionId, action: "start", token: busy.tokenOf(second.sessionId, "tablet") });
  assert.equal((busy.answers.at(-1)!.data as RemoteSession).reason, "token_replayed", "the sibling token died with the busy tap");
});

test("the status follows a session from offer to end, an untapped offer expires, and every change is reported", async () => {
  const t = await offered();
  assert.equal(t.control.status, "pending");
  await t.start("phone");
  assert.equal(t.control.status, "connecting");
  t.fake.fromHost({ type: "state", state: "live" });
  assert.equal(t.control.status, "live");
  await t.request("phone", { convId, sessionId: t.offer.sessionId, action: "end" });
  assert.equal(t.control.status, undefined);
  assert.deepEqual(t.statuses, [undefined, "pending", "connecting", "live", undefined]);

  const untapped = await offered();
  untapped.time.advance(TOKEN_MS);
  assert.deepEqual(untapped.statuses, [undefined, "pending", undefined], "nothing stays reported after the offer ends");
});

test("a stall whose screen capture failed offers no token and no tappable bubble", async () => {
  const t = setup([{ locked: false }]);
  const failed = await t.control.stall(convId);
  assert.deepEqual(failed, { convId, sessionId: failed.sessionId, state: "failed", reason: "capture_failed" });
  assert.deepEqual(t.broadcasts, [failed]);
  assert.equal(t.tokens.size, 0, "no device gets a token");
  assert.equal(t.control.pending, 0);
  assert.equal(t.time.pending, 0);
  await t.request("phone", { convId, sessionId: failed.sessionId, action: "start", token });
  assert.equal((t.answers.at(-1)!.data as RemoteSession).reason, "token_invalid");
  assert.equal(t.fake.calls.opened, 0);
});

test("a helper that ends on its own voids the session's tokens", async () => {
  const t = await offered();
  await t.start("phone");
  t.fake.fromHost({ type: "end", reason: "disconnected" });
  assert.deepEqual(t.broadcasts.at(-1), { convId, sessionId: t.offer.sessionId, state: "failed", reason: "disconnected" });
  assert.equal(t.fake.calls.closed, 1);
  await t.start("tablet");
  await t.start("phone", { token: t.tokenOf(t.offer.sessionId, "phone") });
  assert.deepEqual(t.answers.map((event) => (event.data as RemoteSession).reason), ["token_replayed", "token_replayed"]);
  assert.equal(t.fake.calls.opened, 1, "no token reopens the helper");
  assert.equal(t.control.pending, 0);
  assert.equal(t.control.active, undefined);
  assert.equal(t.time.pending, 0);
});

test("a host that cannot probe fails the tap and the stall", async () => {
  const t = await offered(setup([thumbnail, new Error("not installed")]));
  await t.start("phone");
  assert.deepEqual(t.broadcasts.at(-1), { convId, sessionId: t.offer.sessionId, state: "failed", reason: "host_unavailable" });
  const none = setup([new Error("not installed")]);
  await assert.rejects(none.control.stall(convId));
  assert.equal(none.broadcasts.length, 0);
});

test("end reasons map to bubble states", () => {
  assert.equal(stateFor("locked", true), "locked");
  assert.equal(stateFor("locked", false), "locked");
  assert.equal(stateFor("user", false), "ended");
  assert.equal(stateFor("disconnected", true), "ended");
  assert.equal(stateFor("disconnected", false), "failed");
  assert.equal(stateFor("error", true), "failed");
  assert.equal(stateFor("host_unavailable", false), "failed");
});

test("host lines and probes are validated before they reach a device", () => {
  assert.deepEqual(parseHostLine('{"type":"offer","sdp":"v=0"}'), { type: "offer", sdp: "v=0" });
  assert.deepEqual(parseHostLine('{"type":"ice","candidate":"c","sdpMid":"0","sdpMLineIndex":1}'), { type: "ice", candidate: "c", sdpMid: "0", sdpMLineIndex: 1 });
  assert.deepEqual(parseHostLine('{"type":"state","state":"live"}'), { type: "state", state: "live" });
  assert.deepEqual(parseHostLine('{"type":"end","reason":"locked"}'), { type: "end", reason: "locked" });
  assert.deepEqual(parseHostLine('{"type":"end"}'), { type: "end" });
  for (const line of ["", "nope", "[]", '{"type":"offer"}', '{"type":"ice","candidate":""}', '{"type":"state","state":"idle"}', '{"type":"x"}']) {
    assert.equal(parseHostLine(line), undefined, line);
  }
  assert.deepEqual(parseProbe('{"locked":true,"thumbnail":"AAAA"}'), { locked: true });
  assert.deepEqual(parseProbe('{"locked":false}'), { locked: false });
  assert.deepEqual(parseProbe('{"locked":false,"thumbnail":"AAAA","width":854,"height":480}'), { locked: false, thumbnail: { jpeg: "AAAA", width: 854, height: 480 } });
  for (const text of ["", "{}", '{"locked":"no"}', '{"locked":false,"thumbnail":"AAAA"}', '{"locked":false,"thumbnail":"<>","width":1,"height":1}', '{"locked":false,"thumbnail":"AAAA","width":0,"height":480}']) {
    assert.equal(parseProbe(text), undefined, text);
  }
});

test("over the paired channel: the stall reaches capable devices, the tap goes live and signaling stays with the tapping device", async () => {
  let control!: Control;
  const fake = fakeDriver([thumbnail]);
  const { phone, tablet, legacy } = await paired(fake, (made) => { control = made; });

  const offer = await control.stall(convId);
  const [posted] = phone.wire() as { kind: string; data: RemoteSession }[];
  assert.equal(posted!.kind, "remote_session");
  assert.equal(posted!.data.state, "pending");
  const [tabletPosted] = tablet.wire() as { kind: string; data: RemoteSession }[];
  assert.notEqual(tabletPosted!.data.token, posted!.data.token, "each device gets its own token");
  assert.deepEqual(legacy.sent, [], "a device without remote-control gets no bubble");
  assert.equal(fake.calls.opened, 0, "nothing connects before the tap");

  await legacy.send({ kind: "remote_session", data: { convId, sessionId: offer.sessionId, action: "start", token: posted!.data.token! } });
  assert.deepEqual(legacy.wire(), [], "a forwarded token is refused without a reply to a device lacking the capability");
  assert.equal(control.pending, 1);

  await phone.send({ kind: "remote_session", data: { convId, sessionId: offer.sessionId, action: "start", token: posted!.data.token! } });
  await settle();
  assert.equal(fake.calls.opened, 1);
  fake.fromHost({ type: "offer", sdp: "v=0 offer" });
  assert.deepEqual(phone.wire(), [{ kind: "remote_signal", data: { sessionId: offer.sessionId, type: "offer", sdp: "v=0 offer" } }]);
  assert.deepEqual(tablet.sent, [], "signaling goes only to the tapping device");

  await phone.send({ kind: "remote_signal", data: { sessionId: offer.sessionId, type: "answer", sdp: "v=0 answer" } });
  await tablet.send({ kind: "remote_signal", data: { sessionId: offer.sessionId, type: "ice", candidate: "candidate:x" } });
  assert.deepEqual(fake.calls.toHost, [{ type: "answer", sdp: "v=0 answer" }]);

  await tablet.send({ kind: "remote_session", data: { convId, sessionId: offer.sessionId, action: "start", token: tabletPosted!.data.token! } });
  assert.deepEqual(tablet.wire(), [{ kind: "remote_session", data: { convId, sessionId: offer.sessionId, state: "failed", reason: "token_replayed" } }]);

  fake.fromHost({ type: "state", state: "live" });
  assert.deepEqual(phone.wire(), [{ kind: "remote_session", data: { convId, sessionId: offer.sessionId, state: "live" } }]);
  assert.equal(tablet.wire().length, 1);

  await tablet.send({ kind: "remote_session", data: { convId, sessionId: offer.sessionId, state: "live" } });
  const [refused] = tablet.wire() as { kind: string; data: { code: string } }[];
  assert.equal(refused!.kind, "error");
  assert.equal(refused!.data.code, "unsupported", "a device cannot post a state");

  await phone.send({ kind: "remote_session", data: { convId, sessionId: offer.sessionId, action: "end" } });
  assert.equal(fake.calls.closed, 1);
  assert.deepEqual(phone.wire(), [{ kind: "remote_session", data: { convId, sessionId: offer.sessionId, state: "ended", reason: "user" } }]);
  assert.equal(JSON.parse(encodeEvent({ kind: "remote_session", data: { convId, sessionId, state: "ended" } }).toString()).kind, "remote_session");
});

async function paired(fake: ReturnType<typeof fakeDriver>, made: (control: Control) => void) {
  let control!: Control;
  const h = host({
    peerInfo: () => remotePeer,
    dispatch: (request) => dispatchRemote(control, request),
    gone: (deviceKey) => control.gone(deviceKey),
  });
  control = new RemoteControl({
    driver: fake.driver, broadcast: (events) => void h.hub.broadcast(events), sendTo: (key, events) => h.hub.sendTo(key, events),
    peers: () => h.hub.peers(REMOTE_CONTROL),
  });
  made(control);
  const phoneKeys = newDevice();
  const phone = await h.connect(phoneKeys);
  const tablet = await h.connect(newDevice());
  const legacy = await h.connect(newDevice());
  await phone.send({ kind: "peer_info", data: remotePeer });
  await tablet.send({ kind: "peer_info", data: remotePeer });
  await legacy.send(hello);
  for (const device of [phone, tablet, legacy]) device.wire();
  return { h, control, phone, phoneKeys, tablet, legacy };
}

async function tapped() {
  const fake = fakeDriver([thumbnail]);
  const t = await paired(fake, () => {});
  const offer = await t.control.stall(convId);
  const [posted] = t.phone.wire() as { data: RemoteSession }[];
  t.tablet.wire();
  await t.phone.send({ kind: "remote_session", data: { convId, sessionId: offer.sessionId, action: "start", token: posted!.data.token! } });
  await settle();
  fake.fromHost({ type: "state", state: "live" });
  t.phone.wire();
  t.tablet.wire();
  assert.equal(t.control.active?.live, true);
  return { ...t, fake, offer };
}

test("over the paired channel: an end queued behind a start cancels it before the lock check returns, so the helper never opens", async () => {
  const probing = deferred();
  const fake = fakeDriver([thumbnail, probing.promise]);
  const t = await paired(fake, () => {});
  const offer = await t.control.stall(convId);
  const [posted] = t.phone.wire() as { data: RemoteSession }[];
  t.tablet.wire();
  const queue = keyedQueue((error) => assert.fail(String(error)));
  const start = t.phone.open({ kind: "remote_session", data: { convId, sessionId: offer.sessionId, action: "start", token: posted!.data.token! } });
  const end = t.phone.open({ kind: "remote_session", data: { convId, sessionId: offer.sessionId, action: "end" } });
  void queue(t.phone.deviceKey, () => t.h.hub.handle(start));
  const ended = queue(t.phone.deviceKey, () => t.h.hub.handle(end));
  assert.equal(await Promise.race([ended.then(() => "ended"), settle().then(() => "blocked")]), "ended", "the end does not wait for the probe");
  assert.equal(t.control.active, undefined);
  assert.deepEqual(t.phone.wire(), [{ kind: "remote_session", data: { convId, sessionId: offer.sessionId, state: "ended", reason: "user" } }]);
  probing.resolve({ locked: false });
  await settle();
  assert.deepEqual(fake.calls.probes, [true, false]);
  assert.equal(fake.calls.opened, 0, "the helper never opens");
  assert.deepEqual(t.phone.wire(), []);
});

test("over the paired channel: a busy tap ends the offer on every device, not only the one that tapped", async () => {
  const t = await tapped();
  const second = await t.control.stall(convId);
  const [tabletPosted] = t.tablet.wire() as { data: RemoteSession }[];
  assert.equal(t.phone.wire().length, 1, "the phone has its own pending bubble");
  await t.tablet.send({ kind: "remote_session", data: { convId, sessionId: second.sessionId, action: "start", token: tabletPosted!.data.token! } });
  const busy = { kind: "remote_session", data: { convId, sessionId: second.sessionId, state: "failed", reason: "busy" } };
  assert.deepEqual(t.tablet.wire(), [busy]);
  assert.deepEqual(t.phone.wire(), [busy], "the sibling bubble does not stay pending");
  assert.deepEqual(t.legacy.wire(), []);
  assert.equal(t.control.pending, 0);
  assert.equal(t.control.active?.sessionId, t.offer.sessionId, "the running session stays");
  assert.equal(t.fake.calls.opened, 1);
});

test("over the paired channel: revoking, replacing or disconnecting the controlling device ends its live session", async () => {
  const revoked = await tapped();
  revoked.h.hub.revoke(revoked.phone.deviceKey);
  assert.equal(revoked.fake.calls.closed, 1);
  assert.equal(revoked.control.active, undefined);
  assert.deepEqual(revoked.tablet.wire(), [{ kind: "remote_session", data: { convId, sessionId: revoked.offer.sessionId, state: "ended", reason: "disconnected" } }]);

  const replaced = await tapped();
  await replaced.h.connect(replaced.phoneKeys);
  assert.equal(replaced.fake.calls.closed, 1, "a new handshake from the same device replaces it");
  assert.equal(replaced.control.active, undefined);

  const dropped = await tapped();
  dropped.h.hub.detach(dropped.phone.link);
  assert.equal(dropped.fake.calls.closed, 1);
  assert.equal(dropped.control.active, undefined);

  const other = await tapped();
  other.h.hub.revoke(other.tablet.deviceKey);
  assert.equal(other.fake.calls.closed, 0, "another device leaving changes nothing");
  assert.equal(other.control.active?.deviceKey, other.phone.deviceKey);
});

test("without a remote host the plugin refuses remote kinds", async () => {
  const h = host({ dispatch: (request) => dispatchRemote(undefined, request) });
  const phone = await h.connect();
  await phone.send(hello);
  phone.wire();
  await phone.send({ kind: "remote_signal", data: { sessionId, type: "answer", sdp: "v=0" } });
  const [refused] = phone.wire() as { kind: string; data: { code: string } }[];
  assert.equal(refused!.kind, "error");
  assert.equal(refused!.data.code, "unsupported");
  assert.equal(h.hub.sendTo("unknown", []), false);
});

test("concurrent and repeated stalls share a pending offer until dismissal or expiry", async () => {
  const probe = deferred();
  const t = setup([probe.promise]);
  const first = t.control.stall(convId);
  const racing = t.control.stall(convId);
  probe.resolve(thumbnail);
  const { sessionId } = await first;
  assert.equal((await racing).sessionId, sessionId);
  const before = new Map(t.tokens);
  t.time.advance(TOKEN_MS - 1);
  assert.equal((await t.control.stall(convId)).sessionId, sessionId);
  assert.deepEqual(t.tokens, before);
  assert.deepEqual(t.fake.calls.probes, [true]);
  assert.notEqual((await t.control.stall(otherConv)).sessionId, sessionId);
  t.time.skew(1);
  const next = await t.control.stall(convId);
  assert.notEqual(next.sessionId, sessionId);
  await t.request("phone", { convId, sessionId: next.sessionId, action: "end" });
  assert.notEqual((await t.control.stall(convId)).sessionId, next.sessionId);
});

test("a reconnect cannot reuse an offer whose last token was revoked", async () => {
  const t = setup([thumbnail, thumbnail], ["phone", "mac"], ["mac"]);
  const first = await t.control.stall(convId);
  t.control.gone("phone");
  const next = await t.control.stall(convId);
  assert.notEqual(next.sessionId, first.sessionId);
  assert.equal(t.control.pending, 1);
  assert.ok(t.tokens.has(`${next.sessionId} phone`));
});

test("no capable peer leaves no pending offer to block a later retry", async () => {
  const t = setup([thumbnail, thumbnail], []);
  await assert.rejects(t.control.stall(convId), /no connected device/);
  assert.equal(t.control.pending, 0);
  t.peers.push("phone");
  assert.equal((await t.control.stall(convId)).state, "pending");
  assert.equal(t.tokens.size, 1);
});

test("a joining phone cannot refresh a valid iPad offer", async () => {
  const t = setup([thumbnail], ["tablet"]);
  const first = await t.control.stall(convId);
  t.peers.push("phone");
  assert.equal((await t.control.stall(convId)).sessionId, first.sessionId);
  assert.equal(t.tokens.size, 1);
});

for (const closed of [false, true]) for (const mac of [false, true]) {
  test(`first offer after ${closed ? "relay close" : "zero phones"} with Mac=${mac} waits for authenticated traffic`, async () => {
    const h = host({ peerInfo: () => remotePeer });
    const phone = await h.connect();
    phone.link.path = "relay";
    await phone.send({ kind: "peer_info", data: remotePeer });
    if (mac) {
      const desktop = await h.connect(newDevice());
      await desktop.send({ kind: "peer_info", data: { ...remotePeer, capabilities: [REMOTE_CONTROL, "host-state"] } });
    }
    const control = new RemoteControl({
      driver: fakeDriver([thumbnail, thumbnail]).driver,
      peers: (reachable) => h.hub.peers(REMOTE_CONTROL, reachable),
      hostStatePeers: () => h.hub.peers("host-state"),
      broadcast: () => {}, sendTo: (key, events) => h.hub.sendTo(key, events),
    });
    h.hub.relayGone(closed ? phone.link : undefined);
    assert.ok(h.hub.peers(REMOTE_CONTROL).includes(phone.deviceKey));
    await assert.rejects(control.stall(convId), /no connected device/);
    assert.equal(control.pending, 0);
    await phone.send({ kind: "peer_info", data: remotePeer });
    assert.equal((await control.stall(convId)).state, "pending");
    control.stop();
  });
}
