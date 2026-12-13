import assert from "node:assert/strict";
import { createHash, createPrivateKey, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Event, HistoryItem, Message } from "../../../../plugins/openclaw-yorozu/src/envelope.ts";
import type { Link } from "../../../../plugins/openclaw-yorozu/src/hub.ts";
import type { RunRecord, RunState, Store, TurnStatus } from "../../../../plugins/openclaw-yorozu/src/ledger.ts";
import { probe } from "./fake-host.ts";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL) {
      const ts = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(ts)) return next(ts.href, context);
    }
    return next(specifier, context);
  },
});

const { Hub } = await import("../../../../plugins/openclaw-yorozu/src/hub.ts");
const { createLedger } = await import("../../../../plugins/openclaw-yorozu/src/ledger.ts");
const { pairer, PendingPairings, pairingQuery } = await import("../../../../plugins/openclaw-yorozu/src/pairing.ts");
const { b64u, decodeFrame, ed25519Keypair, roomId, signFrame, x25519Keypair } = await import("../../../../plugins/openclaw-yorozu/src/wire.ts");
const { startRelay } = await import("../../../relay/src/index.ts");
const { connectMac, mintToken } = await import("../../../relay/src/testing.ts");

const DEFAULT_CAPS = ["devices", "invite", "unversioned-wire", "failure-reasons", "session-report"];
const OLD_HOST_CAPS = ["devices", "invite", "unversioned-wire"];

function resendId(originalId: string): string {
  const bytes = createHash("sha256").update("resend:" + originalId).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function until(ok: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!ok()) {
    assert.ok(Date.now() < deadline, what);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function snapshot(p: ReturnType<typeof probe>, ok: (s: any) => boolean): Promise<any> {
  const deadline = Date.now() + 8000;
  let last: any;
  while (Date.now() < deadline) {
    const from = p.events.length;
    p.send({ cmd: "snapshot" });
    last = await p.wait(e => e.ev === "snapshot", from);
    if (ok(last)) return last;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.fail(`snapshot never matched; last=${JSON.stringify(last)}`);
}

type TurnMode = "echo" | "hold-running" | "hold-never-started" | "fail-handed-and-prepare";

type BootOptions = {
  bootId?: string;
  capabilities?: string[];
  mode?: TurnMode;
  dropOutboundBox?: boolean;
  omitTypingStop?: boolean;
  turnStatusOverride?: TurnStatus;
  seenOverride?: "found" | "missing" | "unreadable";
};

async function livenessHost(initial: BootOptions = {}) {
  const relay = await startRelay(0);
  const signing = ed25519Keypair();
  const identity = {
    pub: b64u(signing.publicKey),
    priv: createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), signing.privateKey]),
      format: "der",
      type: "pkcs8",
    }),
  };
  const keys = { static: x25519Keypair(), room: roomId(signing.publicKey) };
  const pending = new PendingPairings();
  const devices = new Map<string, string>();
  const runsMap = new Map<string, RunRecord>();
  const retryQueue: Message[] = [];
  const transcript = new Map<string, HistoryItem[]>();
  const received: Message[] = [];
  const runCounts = new Map<string, number>();
  const clientCapabilities: string[][] = [];
  const logs: string[] = [];

  let failState: RunState | undefined;
  let mode: TurnMode = initial.mode ?? "echo";
  let dropOutboundBox = initial.dropOutboundBox ?? false;
  const omitTypingStop = initial.omitTypingStop ?? false;
  let capabilities = initial.capabilities ?? DEFAULT_CAPS;
  let turnStatusOverride: TurnStatus | undefined = initial.turnStatusOverride;
  let seenOverride: "found" | "missing" | "unreadable" | undefined = initial.seenOverride;
  let mac: Awaited<ReturnType<typeof connectMac>>;
  let hub: InstanceType<typeof Hub>;
  let ledger: ReturnType<typeof createLedger>;
  let lastDeviceKey: string | undefined;

  const runsStore: Store<RunRecord> = {
    async register(key, value) {
      if (failState && value.state === failState) {
        throw new Error(`simulated ${failState} write failure`);
      }
      runsMap.set(key, structuredClone(value));
    },
    async lookup(key) {
      const value = runsMap.get(key);
      return value ? structuredClone(value) : undefined;
    },
    async delete(key) {
      runsMap.delete(key);
    },
    async entries() {
      return [...runsMap.entries()].map(([key, value]) => ({ key, value: structuredClone(value) }));
    },
  };

  const announce = () => mac.send({ type: "devices", devices: [...devices.keys()] });
  const pair = pairer({
    pending,
    put: async d => {
      devices.set(d.signingPub, d.staticPub);
      announce();
      return [];
    },
    forget: () => {},
    allowlist: async () => [...devices.keys()],
    relaySend: () => null,
  });

  function inTranscript(convId: string, messageId: string): "found" | "missing" | "unreadable" {
    if (seenOverride) return seenOverride;
    const items = transcript.get(convId) ?? [];
    return items.some(item => item.kind === "user" && item.id === messageId) ? "found" : "missing";
  }

  function turnStatus(convId: string, messageId: string): TurnStatus {
    if (turnStatusOverride) return turnStatusOverride;
    const items = transcript.get(convId) ?? [];
    const idx = items.findIndex(item => item.kind === "user" && item.id === messageId);
    if (idx >= 0 && items.slice(idx + 1).some(item => item.kind === "agent")) return "replied";
    return "open";
  }

  function appendUser(message: Message) {
    const items = transcript.get(message.convId) ?? [];
    if (!items.some(item => item.kind === "user" && item.id === message.messageId)) {
      const seq = (items.at(-1)?.seq ?? 0) + 1;
      items.push({
        kind: "user",
        id: message.messageId,
        seq,
        ts: Date.now(),
        text: message.text,
        ...(message.attachments ? { attachments: message.attachments } : {}),
        ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      });
      transcript.set(message.convId, items);
    }
  }

  function appendAgent(convId: string, text: string) {
    const items = transcript.get(convId) ?? [];
    const seq = (items.at(-1)?.seq ?? 0) + 1;
    const reply = { convId, messageId: randomUUID(), text, ts: Date.now() };
    items.push({ kind: "agent", id: reply.messageId, seq, ts: reply.ts, text: reply.text });
    transcript.set(convId, items);
    return reply;
  }

  async function runTurn(message: Message) {
    received.push(message);
    if (mode === "hold-never-started") {
      await ledger.idle();
      return;
    }
    if (mode === "fail-handed-and-prepare") {
      failState = "handed";
      await ledger.handing(message.messageId, message.convId);
      await ledger.idle();
      failState = undefined;
      appendUser(message);
      runCounts.set(message.messageId, (runCounts.get(message.messageId) ?? 0) + 1);
      return;
    }
    await ledger.handing(message.messageId, message.convId);
    appendUser(message);
    runCounts.set(message.messageId, (runCounts.get(message.messageId) ?? 0) + 1);
    ledger.runStarted(message.messageId, 0, false);
    await ledger.idle();
    hub.broadcast([{ kind: "run_started", data: { convId: message.convId, messageId: message.messageId } }]);
    if (mode === "hold-running") {
      return;
    }
    const reply = appendAgent(message.convId, "echo: " + message.text);
    ledger.turnEnded(message.messageId, message.convId, { parked: false, queued: false });
    await ledger.idle();
    const stop: Event = { kind: "typing", data: { convId: message.convId, active: false } };
    hub.broadcast([{ kind: "reply", data: reply }, ...(omitTypingStop ? [] : [stop])]);
  }

  async function boot(opts: BootOptions, sweep: boolean) {
    const bootId = opts.bootId ?? "A";
    if (opts.capabilities !== undefined) capabilities = opts.capabilities;
    if (opts.mode !== undefined) mode = opts.mode;
    if (opts.dropOutboundBox !== undefined) dropOutboundBox = opts.dropOutboundBox;
    if (opts.turnStatusOverride !== undefined) turnStatusOverride = opts.turnStatusOverride;
    if (opts.seenOverride !== undefined) seenOverride = opts.seenOverride;

    ledger = createLedger({
      runs: () => runsStore,
      now: Date.now,
      bootId,
      log: { info: line => logs.push(line), warn: line => logs.push(line) },
      inTranscript,
      turnStatus,
    });
    await ledger.load();
    if (sweep) {
      await ledger.sweep(async msg => {
        retryQueue.push(msg);
      });
      await ledger.idle();
    }

    const useSessionReport = capabilities.includes("session-report");
    hub = new Hub({
      keys,
      peerInfo: () => ({ app: "conformance", protocolMin: 3, protocolMax: 3, capabilities }),
      staticKeyOf: async key => devices.get(key),
      pair,
      refused: pubkey => mac.send({ type: "revoke", pubkey }),
      onPeer: async request => {
        lastDeviceKey = request.deviceKey;
        if (request.event.kind === "peer_info") {
          clientCapabilities.push([...request.event.data.capabilities]);
        }
      },
      claim: ledger.claim,
      ...(useSessionReport ? { report: ledger.report, reported: ledger.reported } : {}),
      onMessage: message => {
        void runTurn(message);
      },
      dispatch: async request => {
        const { event, reply } = request;
        if (event.kind === "conv_list") {
          const conversations = [...transcript.entries()].map(([convId, items]) => ({
            convId,
            updatedAt: items.at(-1)?.ts ?? Date.now(),
            rev: items.length,
          }));
          reply([{ kind: "conv_list", data: { conversations } }]);
          return true;
        }
        if (event.kind === "history") {
          const items = transcript.get(event.data.convId) ?? [];
          reply([{ kind: "history", data: { convId: event.data.convId, items, more: false, rev: items.length } }]);
          return true;
        }
        if (event.kind === "device_list") {
          reply([{ kind: "device_list", data: { devices: [] } }]);
          return true;
        }
        if (event.kind === "cron_list") {
          reply([{ kind: "cron_list", data: { jobs: [] } }]);
          return true;
        }
        if (event.kind === "read_cursor") {
          reply([event]);
          return true;
        }
        return false;
      },
    });

    mac = await connectMac(relay.port, identity);
    announce();
    const thisMac = mac;
    const thisLink: Link = {
      path: "relay",
      send(payloads) {
        const filtered = dropOutboundBox
          ? payloads.filter(payload => decodeFrame(payload)?.type !== "box")
          : payloads;
        for (let i = 0; i < filtered.length; i += 16) {
          const frames = filtered.slice(i, i + 16).map(payload => ({ payload, sig: signFrame(signing.privateKey, payload) }));
          thisMac.send(frames.length === 1 ? { type: "frame", ...frames[0] } : { type: "frame", frames });
        }
      },
    };
    let chain = Promise.resolve();
    thisMac.ws.on("message", raw => {
      const value = JSON.parse(raw.toString());
      if (value.type !== "frame") return;
      chain = chain.then(async () => {
        const frame = decodeFrame(value.payload);
        if (frame?.type === "init") await hub.handshake(value.payload, value.sig, thisLink);
        else if (frame?.type === "box") {
          const opened = hub.open(frame, thisLink);
          if (opened) await hub.handle(opened);
        }
        if (typeof value.seq === "number") thisMac.send({ type: "ack", seq: value.seq });
      });
    });
    thisMac.ws.on("close", () => hub.detach(thisLink));
  }

  async function inviteQuery() {
    const token = await mintToken({
      ...mac,
      next: async () => {
        while (true) {
          const value = await mac.next();
          if (value.type === "token") return value;
        }
      },
    });
    return pairingQuery({
      relayUrl: `ws://127.0.0.1:${relay.port}`,
      hostStatic: keys.static.publicKey,
      token,
      room: keys.room,
      secret: pending.add(Date.now() + 600_000),
    });
  }

  await boot(initial, false);

  return {
    relay,
    runsMap,
    retryQueue,
    transcript,
    received,
    runCounts,
    clientCapabilities,
    logs,
    get deviceKey() {
      return lastDeviceKey;
    },
    setMode(next: TurnMode) {
      mode = next;
    },
    setDropOutboundBox(drop: boolean) {
      dropOutboundBox = drop;
    },
    broadcast(events: Event[]) {
      return hub.broadcast(events);
    },
    seedHistory(convId: string, items: HistoryItem[]) {
      transcript.set(convId, items);
    },
    async runRequeued() {
      const items = retryQueue.splice(0);
      for (const msg of items) {
        await runTurn(msg);
      }
    },
    async closeMac() {
      const closed = mac.closed;
      mac.ws.close();
      await closed;
    },
    async restart(opts: BootOptions) {
      if (mac.ws.readyState === mac.ws.OPEN || mac.ws.readyState === mac.ws.CONNECTING) {
        const closed = mac.closed;
        mac.ws.close();
        await closed;
      }
      await boot(opts, true);
    },
    async link() {
      return "yorozu://pair?" + (await inviteQuery());
    },
    async stop() {
      await relay.close();
    },
  };
}

const coveredWireScenarios = new Set<string>();

test("host restart while turn is running sends Interrupted and Resend sends fresh derived id keeping text and attachments", async t => {
  coveredWireScenarios.add("host-restart-running-interrupted-and-resend");
  coveredWireScenarios.add("f2-started-or-found-owed-interrupted-recovery");
  const host = await livenessHost({ bootId: "A", mode: "hold-running" });
  t.after(() => host.stop());
  const dir = await mkdtemp(join(tmpdir(), "yorozu-live-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = probe(dir);
  t.after(() => p.quit());

  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "conn" && e.state === "Open");
  await until(() => host.clientCapabilities.length >= 1, "host never received client peer_info");
  assert.ok(host.clientCapabilities[0].includes("failure-reasons"));
  assert.ok(host.clientCapabilities[0].includes("session-report"));

  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");
  p.send({ cmd: "send", convId, text: "Summarise the file" });
  const { messageId } = await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "queued");
  await p.wait(e => e.ev === "mark" && e.messageId === messageId && e.mark === "read");

  const running = await snapshot(p, s => s.open?.convId === convId && s.open.typing === true);
  assert.equal(running.open.awaiting, true);

  const beforeRestart = p.events.length;
  await host.restart({ bootId: "B", mode: "echo" });
  await p.wait(e => e.ev === "conn" && e.state === "Open", beforeRestart);

  const interrupted = await snapshot(
    p,
    s => s.open?.items.some((item: any) => item.id === `error:${messageId}` && item.failure?.reason === "interrupted"),
  );
  assert.equal(interrupted.open.typing, false);
  assert.equal(interrupted.open.awaiting, undefined);
  assert.equal(interrupted.list.find((c: any) => c.convId === convId)?.needsAttention, true);
  const row = interrupted.open.items.find((item: any) => item.id === `error:${messageId}`);
  assert.equal(row.text, "The host restarted during this reply.");
  assert.equal(row.failure.rawMessage, "interrupted by a host restart");
  assert.equal(row.failure.command, undefined);
  assert.equal(row.failure.offersResend, true);
  assert.equal(row.failure.canResend, true);

  const derived = resendId(messageId);
  const beforeResend = p.events.length;
  p.send({ cmd: "resend", convId, originalMessageId: messageId, itemId: `error:${messageId}` });
  await p.wait(e => e.ev === "reply" && e.convId === convId, beforeResend);

  const resentMsg = host.received.find(m => m.messageId === derived);
  assert.ok(resentMsg, "host never received derived resend message");
  assert.equal(resentMsg.text, "Summarise the file");
  assert.notEqual(resentMsg.messageId, messageId);

  const collapsed = await snapshot(
    p,
    s => s.open?.items.some((item: any) => item.id === `error:${messageId}` && item.failure?.resent === true),
  );
  assert.equal(collapsed.list.find((c: any) => c.convId === convId)?.needsAttention, undefined);

  const attConv = randomUUID();
  const attMsg = randomUUID();
  const att = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "a.png", mime: "image/png", size: 3 };
  host.seedHistory(attConv, [{ kind: "user", id: attMsg, seq: 1, ts: Date.now(), text: "Check image", attachments: [att] }]);
  host.runsMap.set(attMsg, {
    convId: attConv,
    at: Date.now(),
    boot: "B",
    state: "started",
    deviceKey: host.deviceKey,
  });

  const beforeAttRestart = p.events.length;
  await host.restart({ bootId: "C", mode: "echo" });
  await p.wait(e => e.ev === "conn" && e.state === "Open", beforeAttRestart);

  p.send({ cmd: "open", convId: attConv });
  await snapshot(
    p,
    s => s.open?.convId === attConv && s.open.items.some((i: any) => i.id === `error:${attMsg}` && i.failure?.canResend === true),
  );
  const attDerived = resendId(attMsg);
  const beforeAttResend = p.events.length;
  p.send({ cmd: "resend", convId: attConv, originalMessageId: attMsg, itemId: `error:${attMsg}` });
  await p.wait(e => e.ev === "reply" && e.convId === attConv, beforeAttResend);
  const resentWithAtt = host.received.find(m => m.messageId === attDerived);
  assert.ok(resentWithAtt, "host never received resend with attachment");
  assert.equal(resentWithAtt.text, "Check image");
  assert.deepEqual(resentWithAtt.attachments, [att]);
});

test("app restart during awaiting window restores awaiting from history and handles Interrupted before history", async t => {
  coveredWireScenarios.add("app-restart-during-awaiting-window-restores-from-history");
  coveredWireScenarios.add("app-restart-during-awaiting-window-then-interrupted-before-history");
  const host = await livenessHost({ bootId: "A", mode: "hold-never-started" });
  t.after(() => host.stop());
  const dir = await mkdtemp(join(tmpdir(), "yorozu-live-app-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const p1 = probe(dir);
  t.after(() => p1.quit());
  p1.send({ cmd: "pair", link: await host.link() });
  await p1.wait(e => e.ev === "conn" && e.state === "Open");
  p1.send({ cmd: "new" });
  const { convId } = await p1.wait(e => e.ev === "conv");
  p1.send({ cmd: "send", convId, text: "Awaiting across relaunch" });
  const { messageId } = await p1.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "queued");
  await p1.wait(e => e.ev === "mark" && e.messageId === messageId && e.mark === "delivered");
  host.seedHistory(convId, [{ kind: "user", id: messageId, seq: 1, ts: Date.now(), text: "Awaiting across relaunch" }]);
  await p1.quit();

  const p2 = probe(dir);
  t.after(() => p2.quit());
  await p2.wait(e => e.ev === "conn" && e.state === "Open");
  p2.send({ cmd: "open", convId });
  const restored = await snapshot(p2, s => s.open?.convId === convId && s.open.items.some((i: any) => i.id === messageId));
  assert.equal(restored.open.awaiting, true);

  const conv2 = randomUUID();
  const msg2 = randomUUID();
  const att = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "report.png", mime: "image/png", size: 9 };
  host.seedHistory(conv2, [{ kind: "user", id: msg2, seq: 1, ts: Date.now(), text: "Hydrate from history", attachments: [att] }]);
  host.runsMap.set(msg2, { convId: conv2, at: Date.now(), boot: "A", state: "started", deviceKey: host.deviceKey });
  await p2.quit();

  await host.restart({ bootId: "B", mode: "echo" });

  const p3 = probe(dir);
  t.after(() => p3.quit());
  await p3.wait(e => e.ev === "conn" && e.state === "Open");
  await snapshot(p3, s => s.list.some((c: any) => c.convId === conv2 && c.needsAttention === true));

  p3.send({ cmd: "open", convId: conv2 });
  const hydrated = await snapshot(
    p3,
    s => s.open?.convId === conv2 && s.open.items.some((i: any) => i.id === `error:${msg2}` && i.failure?.canResend === true),
  );
  assert.equal(hydrated.open.awaiting, undefined);

  const derived2 = resendId(msg2);
  const from = p3.events.length;
  p3.send({ cmd: "resend", convId: conv2, originalMessageId: msg2, itemId: `error:${msg2}` });
  await p3.wait(e => e.ev === "reply" && e.convId === conv2, from);
  const resent2 = host.received.find(m => m.messageId === derived2);
  assert.ok(resent2);
  assert.equal(resent2.text, "Hydrate from history");
  assert.deepEqual(resent2.attachments, [att]);
  await p3.quit();

  const p4 = probe(dir);
  t.after(() => p4.quit());
  await p4.wait(e => e.ev === "conn" && e.state === "Open");
  p4.send({ cmd: "open", convId: conv2 });
  const persisted = await snapshot(
    p4,
    s => s.open?.convId === conv2 && s.open.items.some((i: any) => i.id === `error:${msg2}` && i.failure?.resent === true),
  );
  assert.equal(persisted.list.find((c: any) => c.convId === conv2)?.needsAttention, undefined);
});

test("old host without session-report or failure-reasons leaves UI as today", async t => {
  coveredWireScenarios.add("old-host-without-session-report-leaves-ui-as-today");
  const host = await livenessHost({ bootId: "A", capabilities: OLD_HOST_CAPS, mode: "hold-running" });
  t.after(() => host.stop());
  const dir = await mkdtemp(join(tmpdir(), "yorozu-live-old-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = probe(dir);
  t.after(() => p.quit());

  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "conn" && e.state === "Open");
  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");
  p.send({ cmd: "send", convId, text: "Old host turn" });
  const { messageId } = await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "queued");
  await p.wait(e => e.ev === "mark" && e.messageId === messageId && e.mark === "read");

  const peersBefore = host.clientCapabilities.length;
  const beforeRestart = p.events.length;
  await host.restart({ bootId: "B", capabilities: OLD_HOST_CAPS, mode: "hold-running" });
  await p.wait(e => e.ev === "conn" && e.state === "Open", beforeRestart);
  await until(() => host.clientCapabilities.length > peersBefore, "old host never received reconnected client peer_info");
  await new Promise(resolve => setTimeout(resolve, 200));

  const afterRestart = await snapshot(p, s => s.open?.convId === convId);
  assert.equal(afterRestart.open.items.filter((i: any) => i.kind === "error").length, 0);
  assert.equal(afterRestart.list.find((c: any) => c.convId === convId)?.needsAttention, undefined);

  host.broadcast([{ kind: "error", data: { code: "run_failed", message: "boom", convId, messageId } }]);
  const plainFailed = await snapshot(
    p,
    s => s.open?.items.some((i: any) => i.id === `error:${messageId}`),
  );
  const row = plainFailed.open.items.find((i: any) => i.id === `error:${messageId}`);
  assert.equal(row.text, "The agent run failed: boom");
  assert.equal(row.failure.reason, undefined);
  assert.equal(row.failure.rawMessage, undefined);
  assert.equal(row.failure.command, undefined);
  assert.equal(row.failure.offersResend, true);
  assert.equal(row.failure.canResend, true);
});

test("F1 over the wire: lost handed write + unacked replay runs once and late delivered never revives awaiting", async t => {
  coveredWireScenarios.add("f1-lost-handed-interrupted-then-late-delivered");
  coveredWireScenarios.add("duplicate-late-sent-and-delivered-after-interrupted");
  const host = await livenessHost({ bootId: "A", mode: "fail-handed-and-prepare" });
  t.after(() => host.stop());
  const dir = await mkdtemp(join(tmpdir(), "yorozu-live-f1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = probe(dir);
  t.after(() => p.quit());

  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "conn" && e.state === "Open");
  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");

  host.setDropOutboundBox(true);
  p.send({ cmd: "send", convId, text: "F1 run at most once" });
  const { messageId } = await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "queued");
  await until(() => (host.runCounts.get(messageId) ?? 0) === 1, "boot A never ran the turn once");
  assert.equal(host.runsMap.get(messageId)?.state, "accepted");

  const beforeRestart = p.events.length;
  await host.restart({ bootId: "B", mode: "echo", dropOutboundBox: false });
  assert.deepEqual(host.retryQueue, []);
  await p.wait(e => e.ev === "conn" && e.state === "Open", beforeRestart);
  await p.wait(e => e.ev === "mark" && e.messageId === messageId && e.mark === "delivered", beforeRestart);

  const settled = await snapshot(
    p,
    s => s.open?.items.some((i: any) => i.id === `error:${messageId}` && i.failure?.reason === "interrupted"),
  );
  assert.equal(settled.open.awaiting, undefined);
  assert.equal(settled.open.typing, false);
  assert.equal(host.runCounts.get(messageId), 1);

  const beforeDrop = p.events.length;
  p.send({ cmd: "drop" });
  await p.wait(e => e.ev === "conn" && e.state === "Open", beforeDrop);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(host.runCounts.get(messageId), 1);
});

test("F2 over the wire: never-held message requeued by host sweep runs once without client resend or Interrupted row", async t => {
  coveredWireScenarios.add("f2-never-held-requeued-runs-after-restart");
  const host = await livenessHost({ bootId: "A", mode: "hold-never-started" });
  t.after(() => host.stop());
  const dir = await mkdtemp(join(tmpdir(), "yorozu-live-f2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = probe(dir);
  t.after(() => p.quit());

  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "conn" && e.state === "Open");
  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");
  p.send({ cmd: "send", convId, text: "Requeue me on boot B" });
  const { messageId } = await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "queued");
  await p.wait(e => e.ev === "mark" && e.messageId === messageId && e.mark === "delivered");
  assert.equal(host.runCounts.get(messageId) ?? 0, 0);

  const peersBefore = host.clientCapabilities.length;
  const beforeRestart = p.events.length;
  await host.restart({ bootId: "B", mode: "echo" });
  assert.equal(host.retryQueue.length, 1);
  assert.equal(host.retryQueue[0].messageId, messageId);
  await p.wait(e => e.ev === "conn" && e.state === "Open", beforeRestart);
  await until(() => host.clientCapabilities.length > peersBefore, "host never received reconnected client peer_info");

  await host.runRequeued();
  await p.wait(e => e.ev === "reply" && e.convId === convId, beforeRestart);
  assert.equal(host.runCounts.get(messageId), 1);
  assert.equal(host.received.filter(m => m.messageId === messageId).length, 2);

  const done = await snapshot(
    p,
    s => s.open?.convId === convId && s.open.typing === false && s.open.items.some((i: any) => i.kind === "agent"),
  );
  assert.equal(done.open.typing, false);
  assert.equal(done.open.awaiting, undefined);
  assert.equal(done.open.items.filter((i: any) => i.kind === "error").length, 0);
});

test("a visible agent reply ends typing when the host never sends typing false", async t => {
  const host = await livenessHost({ bootId: "A", mode: "echo", omitTypingStop: true });
  t.after(() => host.stop());
  const dir = await mkdtemp(join(tmpdir(), "yorozu-live-nostop-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = probe(dir);
  t.after(() => p.quit());

  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "conn" && e.state === "Open");
  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");
  p.send({ cmd: "send", convId, text: "No stop follows this reply" });
  await p.wait(e => e.ev === "reply" && e.convId === convId);

  const shown = await snapshot(
    p,
    s => s.open?.convId === convId && s.open.items.some((i: any) => i.kind === "agent"),
  );
  assert.equal(shown.open.typing, false);
  assert.equal(shown.open.awaiting, undefined);
  assert.equal(shown.open.stalled, undefined);
});

test("F1b3 and F2b3 over the wire: 3-boot crash loop reports Interrupted once and owed Interrupted survives a second restart", async t => {
  coveredWireScenarios.add("f1b3-requeue-once-second-restart-interrupted");
  coveredWireScenarios.add("f2b3-owed-interrupted-survives-second-host-restart");
  const host = await livenessHost({ bootId: "A", mode: "hold-never-started" });
  t.after(() => host.stop());
  const dir = await mkdtemp(join(tmpdir(), "yorozu-live-b3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = probe(dir);
  t.after(() => p.quit());

  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "conn" && e.state === "Open");
  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");
  p.send({ cmd: "send", convId, text: "Crash loop F1b3" });
  const { messageId: loopMsg } = await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "queued");
  await p.wait(e => e.ev === "mark" && e.messageId === loopMsg && e.mark === "delivered");

  await host.restart({ bootId: "B", mode: "hold-never-started" });
  assert.equal(host.retryQueue.length, 1);
  host.retryQueue.splice(0);

  const beforeBootC = p.events.length;
  await host.restart({ bootId: "C", mode: "echo" });
  assert.deepEqual(host.retryQueue, []);
  await p.wait(e => e.ev === "conn" && e.state === "Open", beforeBootC);

  const loopSnap = await snapshot(
    p,
    s => s.open?.items.some((i: any) => i.id === `error:${loopMsg}` && i.failure?.reason === "interrupted"),
  );
  assert.equal(loopSnap.open.awaiting, undefined);
  assert.equal(loopSnap.open.items.find((i: any) => i.id === `error:${loopMsg}`).failure.canResend, true);

  const convSurvive = randomUUID();
  const msgSurvive = randomUUID();
  host.seedHistory(convSurvive, [{ kind: "user", id: msgSurvive, seq: 1, ts: Date.now(), text: "Survive boot D to E" }]);
  host.runsMap.set(msgSurvive, { convId: convSurvive, at: Date.now(), boot: "C", state: "started", deviceKey: host.deviceKey });
  await p.quit();

  await host.restart({ bootId: "D", mode: "echo" });
  assert.equal(host.runsMap.get(msgSurvive)?.state, "interrupted");
  await host.restart({ bootId: "E", mode: "echo" });
  assert.equal(host.runsMap.get(msgSurvive)?.state, "interrupted");

  const p2 = probe(dir);
  t.after(() => p2.quit());
  await p2.wait(e => e.ev === "conn" && e.state === "Open");
  p2.send({ cmd: "open", convId: convSurvive });
  await snapshot(
    p2,
    s => s.open?.convId === convSurvive && s.open.items.some((i: any) => i.id === `error:${msgSurvive}` && i.failure?.reason === "interrupted"),
  );
  assert.equal(host.runsMap.get(msgSurvive)?.state, "settled");

  const beforeReconnect = p2.events.length;
  p2.send({ cmd: "drop" });
  await p2.wait(e => e.ev === "conn" && e.state === "Open", beforeReconnect);
  await new Promise(resolve => setTimeout(resolve, 200));
  const afterReconnect = await snapshot(p2, s => s.open?.convId === convSurvive);
  assert.equal(afterReconnect.open.items.filter((i: any) => i.id === `error:${msgSurvive}`).length, 1);
});

test("duplicate Interrupted error arriving after Resend spares the running resent turn", async t => {
  coveredWireScenarios.add("duplicate-interrupted-error-after-resend-spares-active-turn");
  const host = await livenessHost({ bootId: "A", mode: "hold-running" });
  t.after(() => host.stop());
  const dir = await mkdtemp(join(tmpdir(), "yorozu-live-dup-err-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = probe(dir);
  t.after(() => p.quit());

  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "conn" && e.state === "Open");
  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");
  p.send({ cmd: "send", convId, text: "Resend then duplicate error" });
  const { messageId } = await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "queued");
  await p.wait(e => e.ev === "mark" && e.messageId === messageId && e.mark === "read");

  const beforeRestart = p.events.length;
  await host.restart({ bootId: "B", mode: "hold-running" });
  await p.wait(e => e.ev === "conn" && e.state === "Open", beforeRestart);
  await snapshot(
    p,
    s => s.open?.items.some((i: any) => i.id === `error:${messageId}` && i.failure?.canResend === true),
  );

  const derived = resendId(messageId);
  const beforeResend = p.events.length;
  p.send({ cmd: "resend", convId, originalMessageId: messageId, itemId: `error:${messageId}` });
  await p.wait(e => e.ev === "mark" && e.messageId === derived && e.mark === "read", beforeResend);
  await snapshot(p, s => s.open?.typing === true && s.open.awaiting === true);

  // A cursor for an unrelated conversation is observable without altering the
  // active turn. It follows the duplicate error in the same ordered relay batch.
  const markerConvId = randomUUID();
  const markerTs = Date.now();
  const beforeDuplicate = p.events.length;
  host.broadcast([{
    kind: "error",
    data: {
      code: "run_failed",
      message: "interrupted by a host restart",
      convId,
      messageId,
      reason: "interrupted",
    },
  }, {
    kind: "read_cursor",
    data: { convId: markerConvId, messageId: randomUUID(), ts: markerTs, unread: false },
  }]);
  await p.wait(e => e.ev === "read" && e.convId === markerConvId && e.readUpTo === markerTs, beforeDuplicate);

  const afterDup = await snapshot(p, s => s.open?.convId === convId);
  assert.equal(afterDup.open.typing, true);
  assert.equal(afterDup.open.awaiting, true);
  const errorRows = afterDup.open.items.filter((i: any) => i.kind === "error");
  assert.equal(errorRows.length, 1);
  assert.equal(errorRows[0].id, `error:${messageId}`);
  assert.equal(errorRows[0].failure.resent, true);
});

test("overTheWire fixture IDs match the host-test scenario IDs", async () => {
  const fixtureFiles = [
    "../../core/tests/fixtures/liveness/restart-scenarios.json",
    "../../core/tests/fixtures/liveness/formal-f1-f2.json",
  ];
  const expected = new Set<string>();
  for (const rel of fixtureFiles) {
    const raw = await readFile(new URL(rel, import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { scenarios: { id: string; overTheWire: boolean }[] };
    for (const scenario of parsed.scenarios) {
      if (scenario.overTheWire) expected.add(scenario.id);
    }
  }
  assert.deepEqual([...coveredWireScenarios].sort(), [...expected].sort());
});
